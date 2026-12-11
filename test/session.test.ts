import { test } from "node:test";
import assert from "node:assert/strict";
import { InterpreterSession, type TranscriptEntry } from "../src/core/session.ts";
import type { CallLeg, Dialer, DirectoryEntry, LegHandlers } from "../src/core/leg.ts";
import type { ChatMessage, Llm } from "../src/core/llm.ts";
import type { Party } from "../src/core/directives.ts";

class FakeLeg implements CallLeg {
  handlers!: LegHandlers;
  heard: string[] = [];
  langs: string[] = [];
  digits = "";
  hungUp = false;
  /** Set to pretend earlier words are still playing. */
  pending = 0;
  pendingMs() {
    return this.pending;
  }
  private cur = "";
  constructor(readonly party: Party) {}
  attach(h: LegHandlers) {
    this.handlers = h;
  }
  say(text: string, lang?: string) {
    this.cur += text;
    if (lang) this.langs.push(lang);
  }
  endUtterance() {
    this.heard.push(this.cur);
    this.cur = "";
  }
  sendDigits(d: string) {
    this.digits += d;
  }
  hangup() {
    this.hungUp = true;
  }
}

/** Replies with the next scripted answer and records what it was shown. */
class ScriptedLlm implements Llm {
  seen: ChatMessage[][] = [];
  constructor(private replies: Array<string | ((signal?: AbortSignal) => AsyncIterable<string>)>) {}
  async *stream(_system: string, messages: ChatMessage[], signal?: AbortSignal) {
    this.seen.push(messages.map((m) => ({ ...m })));
    const next = this.replies.shift() ?? "";
    if (typeof next === "string") yield next;
    else yield* next(signal);
  }
}

const directory: DirectoryEntry[] = [{ id: "clinic", name: "Clinic", description: "", language: "en-US", collect: [], number: "+15550000001" }];

function setup(replies: ConstructorParameters<typeof ScriptedLlm>[0]) {
  const llm = new ScriptedLlm(replies);
  const caller = new FakeLeg("caller");
  const business = new FakeLeg("business");
  const transcript: TranscriptEntry[] = [];
  const dialed: string[] = [];
  const states: string[] = [];
  let session!: InterpreterSession;
  const dialer: Dialer = {
    async dial(entry) {
      dialed.push(entry.id);
      session.businessConnected(business);
    },
  };
  let ended = "";
  session = new InterpreterSession({
    id: "s1",
    llm,
    system: "sys",
    directory,
    dialer,
    onTranscript: (e) => transcript.push(e),
    onStatus: (st) => states.push(st.business ? `${st.state}:${st.business.id}` : st.state),
    onEnded: (r) => (ended = r),
  });
  return { llm, caller, business, transcript, dialed, states, session, ended: () => ended };
}

test("greets the caller when their call connects", async () => {
  const t = setup(["@caller Hello. Hola. 你好。\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  assert.deepEqual(t.caller.heard, ["Hello. Hola. 你好。"]);
});

test("answers the caller in the language they last spoke", async () => {
  const t = setup(["@caller Hello.\n", "@caller 好的，請問您的大名？\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onPrompt("我想預約洗牙", "zh-TW");
  await t.session.idle();
  assert.equal(t.caller.langs.at(-1), "zh-TW");
  assert.match(t.llm.seen[1]!.at(-1)!.content, /\[caller, zh-TW\] 我想預約洗牙/);
});

test("says it is calling, then dials, and the business hears the agent in English", async () => {
  const t = setup([
    "@caller Hi.\n",
    "@caller 我現在打過去，請不要掛斷。\n@do dial clinic\n",
    "@business Hello, I'm an AI assistant calling for Mei Lin.\n",
  ]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onPrompt("對，請幫我打", "zh-TW");
  await t.session.idle();
  assert.deepEqual(t.dialed, ["clinic"]);
  t.business.handlers.onPrompt("Paper Crane Clinic, how can I help?", "en-US");
  await t.session.idle();
  assert.deepEqual(t.business.heard, ["Hello, I'm an AI assistant calling for Mei Lin."]);
  assert.equal(t.business.langs.at(-1), "en-US");
});

test("refuses to dial a place that is not in the directory", async () => {
  const t = setup(["@do dial somewhere_else\n", "@caller Sorry, I can't call that place.\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  assert.deepEqual(t.dialed, []);
  assert.match(t.llm.seen[1]!.at(-1)!.content, /no directory entry/);
});

test("can speak to both lines in one reply", async () => {
  const t = setup(["@do dial clinic\n", "@business One moment please.\n@caller 只有星期五，可以嗎？\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.business.handlers.onPrompt("We only have Friday.", "en-US");
  await t.session.idle();
  assert.deepEqual(t.business.heard, ["One moment please."]);
  assert.deepEqual(t.caller.heard, ["只有星期五，可以嗎？"]);
});

test("stops talking when someone speaks, and tells the model it was cut off", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup([
    async function* (signal) {
      yield "@caller This is a long sentence that ";
      await gate;
      if (!signal?.aborted) yield "should never be finished.\n";
    },
    "@caller Of course.\n",
  ]);
  t.session.start(t.caller);
  await new Promise((r) => setTimeout(r, 5));
  t.caller.handlers.onInterrupt("This is a long");
  t.caller.handlers.onPrompt("Wait, stop.", "en-US");
  release();
  await t.session.idle();
  assert.deepEqual(t.caller.heard.at(-1), "Of course.");
  const shown = t.llm.seen[1]!.at(-1)!.content;
  assert.match(shown, /cut short/);
  assert.match(shown, /Do not say them again/);
  assert.match(shown, /heard only: "This is a long"/);
  assert.match(shown, /Wait, stop\./);
});

test("presses keys for a phone menu and hangs up both lines at the end", async () => {
  const t = setup(["@do dial clinic\n", "@do digits 2\n", "@do hangup_business\n@caller Goodbye.\n@do end\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.business.handlers.onPrompt("Press 2 for appointments.", "en-US");
  await t.session.idle();
  assert.equal(t.business.digits, "2");
  t.business.handlers.onPrompt("You are booked.", "en-US");
  await t.session.idle();
  assert.equal(t.business.hungUp, true);
  assert.equal(t.caller.hungUp, true);
  assert.equal(t.session.isEnded, true);
  assert.equal(t.ended(), "agent ended the call");
});

test("winds down the business call if the caller hangs up mid-way", async () => {
  const t = setup(["@do dial clinic\n", "@business Sorry, I have to go. Goodbye.\n@do hangup_business\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onClosed("hangup");
  await t.session.idle();
  assert.match(t.llm.seen[1]!.at(-1)!.content, /caller has hung up/);
  assert.equal(t.business.hungUp, true);
});

test("ends at once if the caller hangs up before any business call", async () => {
  const t = setup(["@caller Hello.\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onClosed("hangup");
  assert.equal(t.session.isEnded, true);
});

test("reports each stage of the business call once, with the language of every line", async () => {
  const t = setup([
    "@caller Hi.\n",
    "@caller Calling now.\n@do dial clinic\n",
    "@business Hello, a booking please.\n",
    "@do hangup_business\n@caller All booked.\n@do end\n",
  ]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onPrompt("請幫我打", "zh-TW");
  await t.session.idle();
  t.business.handlers.onPrompt("Clinic, hello.", "en-US");
  await t.session.idle();
  t.business.handlers.onPrompt("You're booked. Goodbye.", "en-US");
  await t.session.idle();
  assert.deepEqual(t.states, ["dialing:clinic", "connected:clinic", "business_ended:clinic", "ended:clinic"]);
  const spoken = t.transcript.filter((e) => e.who !== "system").map((e) => `${e.who} ${e.lang}`);
  assert.deepEqual(spoken.slice(1, 5), ["caller zh-TW", "agent->caller zh-TW", "business en-US", "agent->business en-US"]);
});

test("the business hanging up does not cut off what the agent is telling the caller", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup([
    "@caller Hi.\n",
    "@caller Calling.\n@do dial clinic\n",
    async function* (signal) {
      yield "@caller You are booked ";
      await gate;
      if (!signal?.aborted) yield "for Friday at nine.\n";
    },
    "@do wait\n",
  ]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onPrompt("Please call", "en-US");
  await t.session.idle();
  t.business.handlers.onPrompt("You're booked. Goodbye.", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  t.business.handlers.onClosed("hung up");
  release();
  await t.session.idle();
  assert.equal(t.caller.heard.at(-1), "You are booked for Friday at nine.");
  assert.match(t.llm.seen.at(-1)!.at(-1)!.content, /business has hung up/);
});

test("words queued behind earlier speech are marked with when they will start, and interruptions are reported", async () => {
  const t = setup(["@caller Hello there.\n", "@caller Second thing.\n"]);
  t.caller.pending = 0;
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.pending = 4200;
  t.caller.handlers.onPrompt("Go on", "en-US");
  await t.session.idle();
  const said = t.transcript.filter((e) => e.who === "agent->caller");
  assert.equal(said[0]!.delayMs, undefined);
  assert.equal(said[1]!.delayMs, 4200);
});

test("does not ask a caller who is in the middle of speaking whether they are still there", async () => {
  const llm = new ScriptedLlm(["@caller Hello, how can I help?\n", "@caller Sure.\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({
    id: "s2",
    llm,
    system: "sys",
    directory,
    dialer: { async dial() {} },
    silenceMs: 1000,
    callerSilenceMs: 40,
  });
  session.start(caller);
  await session.idle();
  // They start talking before the wait is up and keep going past it.
  await new Promise((r) => setTimeout(r, 20));
  caller.handlers.onSpeaking?.();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(llm.seen.length, 1);
  caller.handlers.onPrompt("I'd like a table", "en-US");
  await session.idle();
  assert.doesNotMatch(llm.seen[1]!.at(-1)!.content, /has not answered/);
  session.finish("test over");
});

test("ends when the business hangs up after the caller has already gone", async () => {
  const t = setup(["@do dial clinic\n", "@business Sorry, I have to go.\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onClosed("hangup");
  await t.session.idle();
  t.business.handlers.onClosed("hangup");
  assert.equal(t.session.isEnded, true);
  assert.equal(t.ended(), "both lines closed");
});

test("tells the model when a reply that was cut short never ran its action", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup([
    async function* () {
      yield "@caller Calling now.\n@do dial clinic\n";
      await gate;
    },
    "@caller Sure.\n",
  ]);
  t.session.start(t.caller);
  await new Promise((r) => setTimeout(r, 10));
  t.caller.handlers.onPrompt("wait", "en-US");
  release();
  await t.session.idle();
  assert.deepEqual(t.dialed, []);
  assert.match(t.llm.seen[1]!.at(-1)!.content, /NOT carried out: @do dial clinic/);
});

test("a noise on the business line does not drop the reply owed to the caller", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup([
    "@do dial clinic\n",
    async function* () {
      yield "@caller Yes, ";
      await gate;
      yield "I will ask.\n";
    },
  ]);
  t.session.start(t.caller);
  await t.session.idle();
  t.caller.handlers.onPrompt("can you ask about parking", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  t.business.handlers.onInterrupt("");
  release();
  await t.session.idle();
  assert.deepEqual(t.caller.heard, ["Yes, I will ask."]);
  t.session.finish("test over");
});

test("stops a call that is still ringing when the caller hangs up", async () => {
  const llm = new ScriptedLlm(["@do dial clinic\n"]);
  const caller = new FakeLeg("caller");
  const cancelled: string[] = [];
  const session = new InterpreterSession({
    id: "s3", llm, system: "sys", directory,
    dialer: { async dial() {}, cancel: (id) => cancelled.push(id) },
  });
  session.start(caller);
  await session.idle();
  caller.handlers.onClosed("hangup");
  assert.equal(session.isEnded, true);
  assert.deepEqual(cancelled, ["s3"]);
});

test("a cut that lands on a line still being written is recorded with that line, not the one before", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const cuts: string[] = [];
  const llm = new ScriptedLlm([
    "@caller Hello, how can I help?\n",
    async function* (signal) {
      yield "@caller Sure, I can call them. What name ";
      await gate;
      if (!signal?.aborted) yield "should I give?\n";
    },
    "@caller Sure, I can call them. What name should I give?\n",
  ]);
  const caller = new FakeLeg("caller");
  const transcript: TranscriptEntry[] = [];
  const session = new InterpreterSession({
    id: "s4", llm, system: "sys", directory, dialer: { async dial() {} },
    interruptGraceMs: 30,
    onTranscript: (e) => transcript.push(e),
    onInterrupted: (party, heard) => cuts.push(`${party}:${heard}`),
  });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("ask about Monday", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  // A noise: nothing of the reply was heard, and no words follow.
  caller.handlers.onInterrupt("");
  release();
  await new Promise((r) => setTimeout(r, 80));
  await session.idle();
  const said = transcript.filter((e) => e.who === "agent->caller");
  assert.equal(said[0]!.cut, undefined);
  assert.equal(said[1]!.cut, "");
  assert.deepEqual(cuts, []);
  // It does not wait long, and it says the lost words again.
  assert.match(llm.seen[2]!.at(-1)!.content, /cut your last words off before any of them were heard/);
  assert.equal(caller.heard.at(-1), "Sure, I can call them. What name should I give?");
  session.finish("test over");
});

test("while the person who cut in is still talking, the follow-up waits", async () => {
  const llm = new ScriptedLlm(["@caller Hello, how can I help?\n", "@caller Of course.\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s5", llm, system: "sys", directory, dialer: { async dial() {} }, interruptGraceMs: 40 });
  session.start(caller);
  await session.idle();
  caller.handlers.onInterrupt("Hello,");
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 20));
    caller.handlers.onSpeaking?.();
  }
  assert.equal(llm.seen.length, 1);
  caller.handlers.onPrompt("I need a table", "en-US");
  await session.idle();
  assert.equal(llm.seen.length, 2);
  assert.doesNotMatch(llm.seen[1]!.at(-1)!.content, /noise/);
  session.finish("test over");
});
