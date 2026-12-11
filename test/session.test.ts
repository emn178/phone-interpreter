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
  assert.match(shown, /They did not hear: "sentence that"/);
  // The record itself stops where the caller stopped hearing.
  assert.equal(t.llm.seen[1]!.filter((m) => m.role === "assistant").at(-1)!.content, "@caller This is a long");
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
    "@caller 現在幫您撥打。\n@do dial clinic\n",
    "@business Hello, a booking please.\n",
    "@do hangup_business\n@caller 已經訂好了。\n@do end\n",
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
    "@caller Hi.\n",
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
  // Let the greeting finish playing, so the cut lands on the reply.
  await new Promise((r) => setTimeout(r, 1000));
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
  assert.match(llm.seen[2]!.at(-1)!.content, /before any of your words were heard.*They have not heard: "Sure, I can call them. What name"/);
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

test("tells the model which queued lines an interruption wiped out before they played", async () => {
  const llm = new ScriptedLlm(["@caller Hello.\n", "@caller Calling now, please stay on the line.\n@do dial clinic\n", "@do wait\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s6", llm, system: "sys", directory, dialer: { async dial() {} }, interruptGraceMs: 10_000 });
  session.start(caller);
  await session.idle();
  // Earlier words are still playing, so the next line is queued five seconds behind them.
  caller.pending = 5000;
  caller.handlers.onPrompt("yes", "en-US");
  await session.idle();
  caller.handlers.onInterrupt("Hello. Calling");
  caller.handlers.onPrompt("wait, what?", "en-US");
  await session.idle();
  assert.match(llm.seen[2]!.at(-1)!.content, /did not hear: "Calling now, please stay on the line\."/);
  // The line is gone from the record; the call it announced was placed, and stays.
  assert.equal(llm.seen[2]!.filter((m) => m.role === "assistant").at(-1)!.content, "@do dial clinic");
  session.finish("test over");
});

test("an interruption tells the model what part of the playing line was not heard", async () => {
  const llm = new ScriptedLlm(["@caller Hello.\n", "@caller Okay, calling the clinic now, please stay on the line.\n", "@do wait\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s7", llm, system: "sys", directory, dialer: { async dial() {} }, interruptGraceMs: 10_000 });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("yes", "en-US");
  await session.idle();
  caller.handlers.onInterrupt("Okay,");
  caller.handlers.onPrompt("okay", "en-US");
  await session.idle();
  assert.match(llm.seen[2]!.at(-1)!.content, /did not hear: "calling the clinic now, please stay on the line\."/);
  assert.equal(llm.seen[2]!.filter((m) => m.role === "assistant").at(-1)!.content, "@caller Okay");
  session.finish("test over");
});

test("returns the caller's goodbye when the model ends the call without one", async () => {
  const llm = new ScriptedLlm(["@caller Hello.\n", "@do end\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s8", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "en-US" });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("thanks, bye", "en-US");
  await session.idle();
  assert.equal(caller.heard.at(-1), "Thank you, goodbye.");
});

test("a sentence to one line is finished before the other line's words are taken", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const llm = new ScriptedLlm([
    "@caller Hello.\n",
    async function* () {
      yield "@caller The restaurant says seven is ";
      await gate;
      yield "full.\n@caller Would six do?\n";
    },
    "@do wait\n",
  ]);
  const caller = new FakeLeg("caller");
  const business = new FakeLeg("business");
  const session = new InterpreterSession({ id: "s9", llm, system: "sys", directory, dialer: { async dial() {} } });
  session.start(caller);
  await session.idle();
  session.businessConnected(business);
  business.handlers.onPrompt("Seven is full.", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  // The business speaks again while the agent is mid-sentence to the caller.
  business.handlers.onPrompt("Six is free.", "en-US");
  release();
  await session.idle();
  assert.equal(caller.heard.at(-1), "The restaurant says seven is full.");
  assert.match(llm.seen[2]!.at(-1)!.content, /stopped after its last complete line[\s\S]*Six is free/);
  session.finish("test over");
});

test("finds phone numbers whether they are numerals or spoken words", async () => {
  const { numbersIn } = await import("../src/core/session.ts");
  assert.deepEqual(numbersIn("It's two zero six, five five five, zero one four two."), ["2065550142"]);
  assert.deepEqual(numbersIn("電話是零九一二，三四五，六七八，對嗎？"), ["0912345678"]);
  assert.deepEqual(numbersIn("Mi móvil es seis uno dos, tres cuatro cinco, seis siete ocho."), ["612345678"]);
  assert.deepEqual(numbersIn("0206-555-0142"), ["02065550142"]);
  assert.deepEqual(numbersIn("Saturday at seven for four people, table one"), []);
});

test("a wrong read-back of the caller's number is pointed out, and each line is told to wait when the agent turns away", async () => {
  const llm = new ScriptedLlm(["@caller Hello.\n", "@do wait\n", "@caller They read your number back.\n", "@business That is not right.\n"]);
  const caller = new FakeLeg("caller");
  const business = new FakeLeg("business");
  const session = new InterpreterSession({ id: "s10", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "en-US" });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("My number is two zero six, five five five, zero one four two.", "en-US");
  await session.idle();
  session.businessConnected(business);
  business.handlers.onPrompt("So that is 0206 555 0142?", "en-US");
  await session.idle();
  assert.match(llm.seen[2]!.at(-1)!.content, /Number check: the business just said 02065550142\. The caller's number is 2065550142/);
  // The agent spoke to the caller about it, so the business was asked to hold first.
  assert.equal(business.heard.at(-1), "One moment, please.");
  caller.handlers.onPrompt("No, that is wrong.", "en-US");
  await session.idle();
  assert.deepEqual(caller.heard.slice(-1), ["Okay, one moment please."]);
  session.finish("test over");
});

test("a stray okay over the first word of a finished line gets the line said again, without the model", async () => {
  const llm = new ScriptedLlm(["@caller Hello.\n", "@caller Calling now, please stay on the line.\n@do dial clinic\n"]);
  const caller = new FakeLeg("caller");
  let dialed = 0;
  const session = new InterpreterSession({ id: "s11", llm, system: "sys", directory, dialer: { async dial() { dialed++; } } });
  session.start(caller);
  await session.idle();
  await new Promise((r) => setTimeout(r, 1000));
  caller.handlers.onPrompt("yes", "en-US");
  await session.idle();
  caller.handlers.onInterrupt("Ca");
  caller.handlers.onPrompt("Okay.", "en-US");
  await session.idle();
  assert.equal(caller.heard.at(-1), "Calling now, please stay on the line.");
  assert.equal(caller.heard.filter((h) => h.startsWith("Calling now")).length, 2);
  assert.equal(llm.seen.length, 2);
  assert.equal(dialed, 1);
  session.finish("test over");
});

test("a noise over the first word of a finished line gets the line said again after a short wait", async () => {
  const llm = new ScriptedLlm(["@caller Hi.\n", "@caller What name should I give?\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s12", llm, system: "sys", directory, dialer: { async dial() {} }, interruptGraceMs: 30 });
  session.start(caller);
  await session.idle();
  await new Promise((r) => setTimeout(r, 750));
  caller.handlers.onPrompt("book a table", "en-US");
  await session.idle();
  caller.handlers.onInterrupt("");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(caller.heard.filter((h) => h === "What name should I give?").length, 2);
  assert.equal(llm.seen.length, 2);
  session.finish("test over");
});

test("a line in the wrong language for its listener is not spoken, and the model is told", async () => {
  const llm = new ScriptedLlm(["@caller 您好。\n", "@caller Sure, I can call them for you now.\n", "@caller 好的，我現在幫您打電話。\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s13", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "zh-TW" });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("幫我打電話", "zh-TW");
  await session.idle();
  assert.deepEqual(caller.heard, ["您好。", "好的，我現在幫您打電話。"]);
  assert.match(llm.seen[2]!.at(-1)!.content, /was NOT spoken: it was in the wrong language/);
  session.finish("test over");
});

test("a reply prepared during the pause is used when the words turn out the same, and thrown away when they do not", async () => {
  const llm = new ScriptedLlm(["@caller Hi.\n", "@caller Friday it is.\n", "@caller For Friday, wrong guess.\n", "@caller Saturday it is.\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s14", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "en-US" });
  session.start(caller);
  await session.idle();
  // The words are the same after the pause: one model call, made early.
  caller.handlers.onPreview?.("Friday please", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(llm.seen.length, 2);
  assert.deepEqual(caller.heard, ["Hi."]);
  caller.handlers.onPrompt("Friday please", "en-US");
  await session.idle();
  assert.equal(llm.seen.length, 2);
  assert.equal(caller.heard.at(-1), "Friday it is.");
  // They carry on talking: the early reply is never spoken and a new one is made for the full sentence.
  caller.handlers.onPreview?.("actually", "en-US");
  await new Promise((r) => setTimeout(r, 10));
  caller.handlers.onSpeaking?.();
  caller.handlers.onPrompt("actually Saturday", "en-US");
  await session.idle();
  assert.equal(llm.seen.length, 4);
  assert.equal(caller.heard.at(-1), "Saturday it is.");
  assert.ok(!caller.heard.includes("For Friday, wrong guess."));
  assert.match(llm.seen[3]!.at(-1)!.content, /actually Saturday/);
  session.finish("test over");
});

test("a reply nobody heard leaves the record, and the two halves of what they said become one sentence", async () => {
  const llm = new ScriptedLlm(["@caller Hi.\n", "@caller For how many people?\n", "@caller Friday for four, got it.\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s15", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "en-US", interruptGraceMs: 10_000 });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("A table on Friday", "en-US");
  await session.idle();
  // They were only drawing breath: the question never reached them.
  caller.handlers.onInterrupt("");
  caller.handlers.onPrompt("and it's for four", "en-US");
  await session.idle();
  const seen = llm.seen[2]!;
  assert.ok(!seen.some((m) => m.role === "assistant" && /how many/.test(m.content)));
  assert.match(seen.at(-1)!.content, /\[caller, en-US\] A table on Friday and it's for four/);
  assert.equal(seen.at(-1)!.content.match(/A table on Friday/g)!.length, 1);
  assert.match(seen.at(-1)!.content, /heard none of what you just said/);
  assert.equal(caller.heard.at(-1), "Friday for four, got it.");
  session.finish("test over");
});

test("when only a noise cut the reply, it is said again and the record shows it was said", async () => {
  const llm = new ScriptedLlm(["@caller Hi.\n", "@caller For how many people?\n", "@do wait\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({ id: "s16", llm, system: "sys", directory, dialer: { async dial() {} }, callerLanguage: "en-US", interruptGraceMs: 20 });
  session.start(caller);
  await session.idle();
  caller.handlers.onPrompt("A table on Friday", "en-US");
  await session.idle();
  caller.handlers.onInterrupt("");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(caller.heard.filter((h) => h === "For how many people?").length, 2);
  caller.handlers.onPrompt("Four", "en-US");
  await session.idle();
  const shown = llm.seen[2]!.at(-1)!.content;
  assert.match(shown, /said again in full for you: "For how many people\?"/);
  assert.match(shown, /\[caller, en-US\] A table on Friday/);
  assert.match(shown, /\[caller, en-US\] Four/);
  session.finish("test over");
});

test("the wait for an answer starts when the question has finished playing, not when it was sent", async () => {
  const llm = new ScriptedLlm(["@caller Shall I call them now?\n", "@caller Are you there?\n"]);
  const caller = new FakeLeg("caller");
  const session = new InterpreterSession({
    id: "spoken", llm, system: "sys", directory, dialer: { async dial() {} },
    silenceMs: 1000, callerSilenceMs: 60,
  });
  // The line is still playing the question for longer than was guessed.
  caller.pending = 30;
  session.start(caller);
  await session.idle();
  caller.pending = 1000;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(llm.seen.length, 1, "asked again while the question was still playing");
  caller.pending = 0;
  caller.handlers.onSpoken?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(llm.seen.length, 1, "asked again 30 ms after the question ended");
  await new Promise((r) => setTimeout(r, 60));
  await session.idle();
  assert.equal(llm.seen.length, 2);
  session.finish("test over");
});

test("a voicemail that answers is hung up on, and the assistant is told nobody was there", async () => {
  const t = setup(["@do dial clinic\n", "@caller They did not pick up.\n"]);
  t.session.start(t.caller);
  await t.session.idle();
  assert.equal(t.business.hungUp, false);
  t.session.businessVoicemail();
  await t.session.idle();
  assert.equal(t.business.hungUp, true);
  assert.match(t.llm.seen[1]!.at(-1)!.content, /voicemail machine, not a person/);
  assert.equal(t.caller.heard.at(-1), "They did not pick up.");
  // Nothing more goes to the dead line.
  assert.deepEqual(t.business.heard, []);
  t.session.finish("test over");
});
