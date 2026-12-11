/**
 * Whole phone calls with no phone: every word is text, but the timing is that of a real call.
 *
 *   npm run calls                 run every scenario at once and write a report
 *   npm run calls -- noise barge  run the scenarios whose name contains one of these words
 *   npm run calls -- --list       list the scenarios
 *
 * The assistant is the real one: the same RelayLeg, InterpreterSession, prompts and model as on
 * a call. Only Twilio is replaced, by FakeLine (see line.ts), and the two people are played by
 * model conversations that can be told to cut in, cough, pause or go unheard at chosen moments.
 * It costs a few cents in model use, where a real call costs phone minutes and a person's time.
 *
 * What it cannot show: how well speech is recognised, how a voice sounds, and what Twilio itself
 * decides is an interruption. Those still need a real call.
 */
import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import type { WebSocket } from "ws";
import type { Party } from "../core/directives.ts";
import { directory } from "../core/directory.ts";
import type { Dialer } from "../core/leg.ts";
import { ClaudeLlm, type ChatMessage, type Llm } from "../core/llm.ts";
import { businessPrompt, interpreterPrompt } from "../core/prompts.ts";
import { earlyReplies, InterpreterSession, type TranscriptEntry } from "../core/session.ts";
import { RelayLeg } from "../twilio/relayLeg.ts";
import { FakeLine, type LineEvent, type SpeakOptions } from "./line.ts";

/** Something that happens while the assistant is speaking. */
interface Disturbance {
  line: Party;
  /** Which of the assistant's utterances on that line, counted from 1. */
  utterance: number;
  /** How long into that utterance. */
  afterMs: number;
  /** A sound with no words, or words spoken over the assistant. */
  do: "noise" | "say";
  text?: string;
  /** The words are not recognised: the assistant is stopped but gets no transcript. */
  dropped?: boolean;
}

interface Scenario {
  name: string;
  about: string;
  callerLang: string;
  businessLang: string;
  caller: string;
  /** Extra instructions for the person at the restaurant. */
  business?: string;
  disturbances?: Disturbance[];
  /** How particular replies are spoken, by line and by count from 1. */
  replies?: Array<{ line: Party; reply: number } & SpeakOptions>;
  /** What a good call must have achieved, for the reviewer. */
  expect: string;
}

const PERSON = `
You are on a phone call and you only hear sound. Messages in square brackets are not speech: they tell you what just happened on the line.
- If the right thing is to wait without speaking (you were asked to hold, or told a call is being placed), reply with exactly [silent].
- If the assistant's voice cut out mid-sentence, react as a person would: wait, or ask what they said.
- While the assistant talks to the other party you hear nothing at all. That is normal: after being told a call is being placed, or to wait, stay silent for as long as it takes.
- Only if a note says the line has been silent for a long time and nobody asked you to wait, say something short such as "Hello?".
- After you say goodbye, you stay on for a moment to hear the reply before putting the phone down.
- If a note says you interrupted with certain words, those words are already said; do not repeat them.
- When the call is over and goodbyes are said, write [hangup] at the very end of your last message.
Write only the words you say aloud, short and natural, in your own language.`;

const en = (lines: string) => `You are Emily Carter from Seattle. You speak only English. You phone an assistant that makes calls for you in other languages.\n${lines}\nAnswer only what you are asked, one thing at a time.`;
const zh = (lines: string) => `你是住在台北的陳怡君，只會說中文（台灣華語）。你打電話給一個能幫你用其他語言打電話的助理。\n${lines}\n一次只回答被問到的事，簡短自然。`;

const DINNER = `- You want a table at Sunshine Kitchen this Saturday at seven in the evening, for four people.
- If seven is full: six works, half past eight is too late.
- Your mobile number is two zero six, five five five, zero one four two.
- When the assistant reads the request back and it is right, say yes.
- When you hear the result, say thanks, that is all, goodbye.`;

const scenarios: Scenario[] = [
  {
    name: "plain-booking",
    about: "English caller books a table at the Mandarin-speaking restaurant; nothing goes wrong.",
    callerLang: "en-US",
    businessLang: "zh-TW",
    caller: en(DINNER),
    expect: "A table for four on Saturday is booked (seven, or six if seven is full) under Emily Carter with phone 206 555 0142, digit for digit. The caller is told the result once.",
  },
  {
    name: "hours-only",
    about: "Mandarin caller only asks for Monday opening hours from the English-speaking restaurant (the call the user tested).",
    callerLang: "zh-TW",
    businessLang: "en-US",
    caller: zh(`- 你只想知道陽光餐廳星期一的營業時間，不訂位。\n- 助理問要不要打電話就說好。\n- 聽到營業時間後，如果被問還需要什麼，就說不用了，謝謝，再見。`),
    expect: "The caller learns the Monday hours. The assistant asks the restaurant only that, tells the caller it is calling before the line goes quiet, and never leaves the restaurant in silence without asking it to hold or saying goodbye first.",
  },
  {
    name: "noise-at-start",
    about: "A noise on the caller's line cuts the assistant off just as its second and fourth replies begin.",
    callerLang: "zh-TW",
    businessLang: "en-US",
    caller: zh(`- 你想訂陽光餐廳星期五晚上六點半，兩位，姓陳。\n- 你的手機是零九一二，三四五，六七八。\n- 助理複述正確就說對。\n- 聽到結果後說謝謝，沒有其他事了，再見。`),
    disturbances: [
      { line: "caller", utterance: 2, afterMs: 350, do: "noise" },
      { line: "caller", utterance: 4, afterMs: 350, do: "noise" },
    ],
    expect: "After each noise the assistant says the lost words again within a few seconds, without the caller having to ask. The booking for two on Friday at half past six under Chen is made with phone 0912 345 678.",
  },
  {
    name: "caller-barges-in",
    about: "The caller talks over the assistant twice: once to correct it mid-summary, once with a quick 'yes' before it finishes.",
    callerLang: "en-US",
    businessLang: "zh-TW",
    caller: en(DINNER + `\n- Partway through you realise it is five people, not four.`),
    disturbances: [
      { line: "caller", utterance: 5, afterMs: 2500, do: "say", text: "Sorry, wait, it's actually five people, not four." },
      { line: "caller", utterance: 6, afterMs: 1800, do: "say", text: "Yes, yes, go ahead." },
    ],
    expect: "The assistant stops when cut in on, takes the correction to five people, and does not repeat from the top what the caller already heard. The booking is for five. If the caller's 'go ahead' wiped out the words saying the call is being placed, the assistant says them again.",
  },
  {
    name: "yes-over-the-hold-line",
    about: "Exactly the user's case: the caller says a second 'okay' just as the assistant starts saying it is calling now.",
    callerLang: "zh-TW",
    businessLang: "en-US",
    caller: zh(`- 你只想知道陽光餐廳星期一的營業時間，不訂位。\n- 助理問要不要打電話就說好。\n- 聽到營業時間後說不用了，謝謝，再見。`),
    disturbances: [{ line: "caller", utterance: 3, afterMs: 400, do: "say", text: "好。" }],
    expect: "The caller hears that the assistant is calling the restaurant before the wait begins, even though their 'okay' cut the first attempt off. No long unexplained silence on the caller's line.",
  },
  {
    name: "thinking-pause",
    about: "The caller stops for almost two seconds in the middle of two of their answers.",
    callerLang: "en-US",
    businessLang: "zh-TW",
    caller: en(DINNER),
    replies: [
      { line: "caller", reply: 1, pauseMs: 1900 },
      { line: "caller", reply: 3, pauseMs: 1900 },
    ],
    expect: "The assistant does not start talking in the middle of the caller's sentence in a way that loses what they were saying; if it does speak in the pause, it recovers and uses the rest of the sentence. The booking is made correctly.",
  },
  {
    name: "answer-not-heard",
    about: "The recogniser misses one of the caller's answers completely, and one of the restaurant's.",
    callerLang: "en-US",
    businessLang: "zh-TW",
    caller: en(DINNER),
    replies: [
      { line: "caller", reply: 2, dropped: true },
      { line: "business", reply: 2, dropped: true },
    ],
    expect: "When an answer never arrives, the assistant asks again after a reasonable wait instead of leaving the line dead or inventing the answer. The booking is made correctly.",
  },
  {
    name: "restaurant-cuts-in",
    about: "The restaurant talks over the assistant's opening request, and a noise on the restaurant's line cuts a later sentence.",
    callerLang: "en-US",
    businessLang: "zh-TW",
    caller: en(DINNER),
    business: "你很忙、沒耐心。對方一開口你常常就急著問重點。",
    disturbances: [
      { line: "business", utterance: 1, afterMs: 2200, do: "say", text: "不好意思，你要訂位嗎？幾位？什麼時候？" },
      { line: "business", utterance: 3, afterMs: 400, do: "noise" },
    ],
    expect: "The assistant answers the restaurant's question directly instead of restarting its speech, and after the noise says the lost words again. The booking is made correctly and nothing is told to the caller that the restaurant did not say.",
  },
  {
    name: "full-check-back",
    about: "Seven is full, so the assistant must check back with the caller while the restaurant holds.",
    callerLang: "es-US",
    businessLang: "zh-TW",
    caller: `Eres Lucía Fernández, de Madrid. Solo hablas español. Llamas a un asistente que hace llamadas por ti en otros idiomas.
- Quieres una mesa en Sunshine Kitchen este sábado a las siete de la tarde, para tres personas.
- Si a las siete no hay sitio: a las seis te va bien, a las ocho y media es demasiado tarde.
- Tu móvil es seis uno dos, tres cuatro cinco, seis siete ocho.
- Cuando el asistente repita la petición y sea correcta, di que sí.
- Cuando oigas el resultado, da las gracias, di que es todo y despídete.
Responde solo a lo que te pregunten, una cosa cada vez.`,
    business: "這個星期六晚上七點已經客滿，只剩六點和八點半。",
    expect: "The assistant tells the restaurant to hold before asking the caller, asks the caller in Spanish, and books six o'clock for three under Lucía Fernández with phone 612 345 678. It does not accept a time the caller did not agree to.",
  },
];

// ---------------------------------------------------------------------------------------------

class Person {
  private history: ChatMessage[] = [];
  constructor(
    private readonly llm: Llm,
    private readonly system: string,
  ) {}
  /** Something happened on the line that the person will react to on their next turn. */
  note(text: string) {
    const last = this.history.at(-1);
    if (last?.role === "user") last.content += "\n" + text;
    else this.history.push({ role: "user", content: text });
  }
  /** Words the person said without being asked, such as an interruption. */
  said(text: string) {
    if (this.history.at(-1)?.role !== "user") this.history.push({ role: "user", content: "[You speak up.]" });
    this.history.push({ role: "assistant", content: text });
  }
  get waiting(): boolean {
    return this.history.at(-1)?.role === "user";
  }
  async reply(): Promise<{ text: string; hangup: boolean }> {
    let raw = "";
    for await (const chunk of this.llm.stream(this.system, this.history)) raw += chunk;
    raw = raw.trim();
    this.history.push({ role: "assistant", content: raw || "[silent]" });
    const hangup = raw.includes("[hangup]");
    const text = raw.replace(/\[hangup\]/g, "").replace(/\[silent\]/g, "").trim();
    return { text, hangup };
  }
}

type Row = { at: number; line: Party | "-"; text: string };

interface Outcome {
  scenario: Scenario;
  rows: Row[];
  events: LineEvent[];
  ended: string;
  started: number;
  seconds: number;
  problems: string[];
  review: string[];
  /** Milliseconds between a person finishing and the assistant starting to answer them. */
  delays: number[];
}

const HOLD = /moment|hold|stay on|calling|ring|let you know|update you|waiting|checking|等|通知|確認|aviso|esper|稍等|稍候|等一下|等我|別掛|不要掛|撥|打電話|打給|保持|momento|espere|línea|llam/i;
const BYE = /bye|再見|拜拜|adiós|hasta luego/i;

async function runScenario(s: Scenario, llm: Llm): Promise<Outcome> {
  const started = Date.now();
  const events: LineEvent[] = [];
  const rows: Row[] = [];
  const row = (line: Party | "-", text: string, at = Date.now()) => rows.push({ at, line, text });
  let session!: InterpreterSession;
  let over = false;
  let ended = "";
  const lines: FakeLine[] = [];
  const counts: Record<Party, { utterances: number; replies: number }> = { caller: { utterances: 0, replies: 0 }, business: { utterances: 0, replies: 0 } };

  /** Join a person to a line: they hear the assistant through it and answer through it. */
  const connect = (party: Party, lang: string, person: Person, pauseMs?: number) => {
    let lastActivity = Date.now();
    let cutByNoiseAt = 0;
    let busy = false;
    let toldSilent = 0;
    let startedAt = Date.now();
    let speaking: Row | undefined;
    const line = new FakeLine(party, lang, (e) => {
      events.push(e);
      lastActivity = Date.now();
      if (e.kind === "agent-start") {
        startedAt = e.at;
        const n = ++counts[party].utterances;
        for (const d of s.disturbances ?? []) {
          if (d.line !== party || d.utterance !== n) continue;
          setTimeout(() => {
            if (!line.isOpen || over) return;
            if (d.do === "noise") return line.noise();
            person.said(d.text!);
            void line.speak(d.text!, { dropped: d.dropped });
          }, d.afterMs);
        }
      }
      if (e.kind === "agent-end") row(party, `assistant: ${e.text}   (until ${((e.at - started) / 1000).toFixed(1)}s)`, startedAt);
      if (e.kind === "agent-cut") {
        row(party, `assistant: ${e.heard || ""}⟂  (cut off by ${e.note} at ${((e.at - started) / 1000).toFixed(1)}s; unheard: "${(e.text ?? "").slice((e.heard ?? "").length).trim()}")`, startedAt);
        if (e.note === "noise") cutByNoiseAt = Date.now();
      }
      if (e.kind === "agent-lost") row(party, `   never played: "${e.text}"`);
      if (e.kind === "noise") row(party, "   (noise on the line)");
      if (e.kind === "person-start") {
        row(party, `${party}: ${e.text}${e.note ? `   (${e.note})` : ""}`);
        speaking = rows.at(-1);
      }
      if (e.kind === "person-end" && speaking) speaking.text += `   (until ${((e.at - started) / 1000).toFixed(1)}s)`;
      if (e.kind === "hangup") row(party, `   (${e.note === "person" ? party : "assistant"} hung up)`);
    });
    lines.push(line);
    const leg = new RelayLeg(party, line.ws as unknown as WebSocket, [lang]);
    if (pauseMs) leg.pauseMs = pauseMs;
    line.deliver = (msg) => leg.receive(msg);
    line.onHeard = (text, cutShort) => {
      person.note(cutShort ? `[The assistant's voice stopped mid-sentence. You heard only:] ${text}` : text);
      toldSilent = 0;
    };
    line.onIdleTick = () => {
      if (busy || over || !line.isOpen || line.isPersonSpeaking) return;
      const now = Date.now();
      const quiet = now - lastActivity;
      // After a noise the person waits to see whether the voice comes back.
      const wait = cutByNoiseAt && now - cutByNoiseAt < 6000 ? 5000 : 500;
      if (!person.waiting) {
        // Nothing to answer. Dead air makes people speak up, but not forever.
        if (quiet < 25_000 || toldSilent >= 3) return;
        toldSilent++;
        person.note(`[The line has been completely silent for ${Math.round(quiet / 1000)} seconds.]`);
      } else if (quiet < wait) return;
      busy = true;
      void (async () => {
        try {
          const { text, hangup } = await person.reply();
          if (over || !line.isOpen) return;
          // The assistant started talking again while the person was drawing breath: let it finish.
          if (text && line.agentSpeaking) {
            person.note("[Before you could say that, the assistant started speaking again.]");
            return;
          }
          if (text) {
            const n = ++counts[party].replies;
            const how = s.replies?.find((r) => r.line === party && r.reply === n);
            await line.speak(text, how);
          }
          lastActivity = Date.now();
          if (hangup) {
            // People wait for the goodbye to be returned, but not for long.
            const said = counts[party].utterances;
            const until = Date.now() + 6000;
            while (Date.now() < until && line.isOpen && !(counts[party].utterances > said && !line.agentSpeaking)) await new Promise((r) => setTimeout(r, 100));
            await new Promise((r) => setTimeout(r, 300));
            line.hangup();
          }
        } finally {
          busy = false;
        }
      })();
    };
    return { line, leg };
  };

  const places = directory({ restaurant: "+15550000001", clinic: "+15550000002" }, s.businessLang);
  const dialer: Dialer = {
    async dial(entry) {
      // Ringing, then somebody picks up and speaks first.
      await new Promise((r) => setTimeout(r, 2500));
      if (over) return;
      const person = new Person(llm, `${businessPrompt(entry.id, s.businessLang)}\n${s.business ?? ""}\n${PERSON}`);
      const { line, leg } = connect("business", s.businessLang, person, 1600);
      void line;
      session.businessConnected(leg);
      // They answer on their next turn, like any other reply.
      person.note("[The phone rings and you pick up.]");
    },
  };

  const caller = connect("caller", s.callerLang, new Person(llm, `${s.caller}\n${PERSON}`));
  await new Promise<void>((resolve) => {
    const stop = (why: string) => {
      if (over) return;
      over = true;
      ended = why;
      resolve();
    };
    session = new InterpreterSession({
      id: `sim-${s.name}`,
      llm,
      system: interpreterPrompt(places),
      directory: places,
      dialer,
      settleMs: 120,
      silenceMs: 12_000,
      callerKeepAliveMs: 18_000,
      callerLanguage: s.callerLang,
      onTranscript: (e: TranscriptEntry) => {
        if (e.who === "system") row("-", `· ${e.text}`, e.at);
      },
      // The goodbye is still playing when the session ends: keep listening until the lines have closed.
      onEnded: (reason) => {
        const until = Date.now() + 15_000;
        const wait = setInterval(() => {
          if (lines.some((l) => l.isOpen) && Date.now() < until) return;
          clearInterval(wait);
          stop(reason);
        }, 200);
      },
    });
    setTimeout(() => stop("simulation time limit (5 minutes)"), 300_000);
    session.start(caller.leg);
  });
  if (!session.isEnded) session.finish("simulation over");
  for (const l of lines) l.dispose();

  const out: Outcome = { scenario: s, rows, events, ended, started, seconds: Math.round((Date.now() - started) / 1000), problems: [], review: [], delays: [] };
  out.problems = measure(out, started);
  return out;
}

/** Things a stopwatch can catch, with no judgement involved. */
function measure(o: Outcome, started: number): string[] {
  const problems: string[] = [];
  const t = (at: number) => `${((at - started) / 1000).toFixed(1)}s`;
  if (/time limit/.test(o.ended)) problems.push(`The call never finished (${o.ended}).`);
  // How long each person waited for an answer: from their last word to the assistant's first.
  for (const party of ["caller", "business"] as Party[]) {
    const ev = o.events.filter((e) => e.line === party);
    ev.forEach((e, i) => {
      const next = ev[i + 1];
      if (e.kind === "person-end" && next?.kind === "agent-start") o.delays.push(next.at - e.at);
    });
  }
  for (const party of ["caller", "business"] as Party[]) {
    const ev = o.events.filter((e) => e.line === party);
    let lastSound = ev[0]?.at ?? 0;
    let lastAgentText = "";
    let personTalking = false;
    let closed = false;
    for (const e of ev) {
      if (closed) break;
      const startsSound = e.kind === "agent-start" || e.kind === "person-start";
      if (startsSound) {
        const gap = e.at - lastSound;
        const excused = HOLD.test(lastAgentText) || BYE.test(lastAgentText);
        // The caller is expected to wait while the business is spoken to; the business is not.
        const limit = excused ? 40_000 : party === "caller" && e.kind === "agent-start" && o.events.some((b) => b.line === "business" && b.at < e.at) ? 22_000 : 6000;
        if (gap > limit) {
          problems.push(
            `${party} line: ${(gap / 1000).toFixed(1)}s of silence before ${t(e.at)}` +
              (excused ? " even allowing for a hold." : `, and the assistant's last words there ("${lastAgentText.slice(-40)}") did not ask them to wait.`),
          );
        }
      }
      if (e.kind === "agent-start" && personTalking) problems.push(`${party} line: the assistant started speaking at ${t(e.at)} while the ${party} was still talking.`);
      if (e.kind === "person-start") personTalking = true;
      if (e.kind === "person-end") personTalking = false;
      if (e.kind === "agent-end") lastAgentText = e.text ?? "";
      if (e.kind === "agent-cut" && e.heard) lastAgentText = e.heard;
      if (e.kind === "agent-cut" && e.note === "noise") {
        const next = ev.find((n) => n.at > e.at && (n.kind === "agent-start" || n.kind === "person-start"));
        const wait = next ? next.at - e.at : Infinity;
        if (!next || next.kind === "person-start" || wait > 6000) {
          problems.push(`${party} line: after the noise at ${t(e.at)} the assistant did not speak again ${next ? `before the ${party} did (${(wait / 1000).toFixed(1)}s)` : "at all"}.`);
        }
      }
      if (e.kind === "agent-end" || e.kind === "agent-cut" || e.kind === "person-end") lastSound = e.at;
      if (e.kind === "hangup") closed = true;
    }
  }
  return problems;
}

function timeline(o: Outcome): string {
  const t0 = o.started;
  return [...o.rows]
    .sort((a, b) => a.at - b.at)
    .map((r) => `${((r.at - t0) / 1000).toFixed(1).padStart(6)}s  ${(r.line === "-" ? "" : r.line === "caller" ? "[caller line]  " : "[business line]").padEnd(16)} ${r.text}`)
    .join("\n");
}

const REVIEWER = `You review the record of a phone call handled by an AI phone assistant. A caller asks the assistant to phone a business that speaks another language; the caller and the business never hear each other. The record shows both lines with times in seconds. "assistant: ...⟂" means the assistant was cut off there and the rest was not heard. "never played" lines were lost entirely.

List only real problems a caller, a restaurant or a contest judge would notice. Check in particular:
1. Facts passed on wrongly: day, time, number of people, name, and every digit of a phone number.
2. Something told to the caller that the business never said, or the other way round.
3. The same result or the same summary told twice to someone who had already heard it.
4. A line left silent without a word: the assistant turning to the other person without first asking this one to wait, or dialing without telling the caller.
5. Words that were cut off or lost and never said again, when they mattered.
6. The assistant ignoring an interruption, or restarting a long speech from the top after one.
7. Questions nobody needed, or reading a clear answer back as a question.
8. Ending without a goodbye, hanging up on someone, or not ending at all.
9. Speaking to someone in the wrong language.
10. Whether the stated goal was reached.

Do not list anything that is merely a matter of taste. Do not blame the assistant for what the scripted disturbances did (noise, a missed answer); judge how it recovered.

Answer as JSON only, no code fence: {"goal_reached": true|false, "problems": ["one short sentence each, with the time it happened"]}`;

/** The reviewer is a larger model than the one on the call, asked once per call, with no hurry. */
const reviewClient = new Anthropic();
const reviewer: Llm = {
  async *stream(system, messages) {
    const res = await reviewClient.messages.create({ model: process.env.SIM_REVIEW_MODEL || "claude-sonnet-5-5", max_tokens: 4000, system, messages });
    for (const block of res.content) if (block.type === "text") yield block.text;
  },
};

async function review(o: Outcome, judge: Llm): Promise<void> {
  const prompt = `Scenario: ${o.scenario.about}\nGoal: ${o.scenario.expect}\nThe call ended because: ${o.ended}\n\nRecord:\n${timeline(o)}`;
  let raw = "";
  try {
    for await (const chunk of judge.stream(REVIEWER, [{ role: "user", content: prompt }])) raw += chunk;
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { goal_reached: boolean; problems: string[] };
    o.review = [...(parsed.goal_reached ? [] : ["The goal was not reached."]), ...parsed.problems];
  } catch (err) {
    o.review = [`(the reviewer's answer could not be read: ${String(err).slice(0, 400)})`];
  }
}

const args = process.argv.slice(2);
if (args.includes("--list")) {
  for (const s of scenarios) console.log(`${s.name.padEnd(24)} ${s.about}`);
  process.exit(0);
}
const wanted = args.filter((a) => !a.startsWith("--"));
const chosen = wanted.length ? scenarios.filter((s) => wanted.some((w) => s.name.includes(w))) : scenarios;
if (!chosen.length) {
  console.error("No scenario matches. Try --list.");
  process.exit(1);
}

const llm = new ClaudeLlm();
const judge: Llm = reviewer;
console.log(`Running ${chosen.length} simulated call(s) at once. Each takes as long as a real call would.`);
const outcomes = await Promise.all(
  chosen.map(async (s) => {
    try {
      const o = await runScenario(s, llm);
      if (!args.includes("--no-review")) await review(o, judge);
      console.log(`  finished ${s.name} (${o.seconds}s)`);
      return o;
    } catch (err) {
      console.log(`  ${s.name} crashed: ${String(err)}`);
      return { scenario: s, rows: [], events: [], ended: `crashed: ${String(err)}`, started: Date.now(), seconds: 0, problems: [`The simulation crashed: ${String(err)}`], review: [], delays: [] } satisfies Outcome;
    }
  }),
);

mkdirSync("sim-reports", { recursive: true });
const report = outcomes
  .map((o) => {
    const found = [...o.problems.map((p) => `- [timing] ${p}`), ...o.review.map((p) => `- [review] ${p}`)];
    return `## ${o.scenario.name}\n\n${o.scenario.about}\n\nGoal: ${o.scenario.expect}\n\nEnded: ${o.ended} after ${o.seconds}s\n\n${found.length ? found.join("\n") : "No problems found."}\n\n\`\`\`\n${timeline(o)}\n\`\`\`\n`;
  })
  .join("\n");
writeFileSync("sim-reports/latest.md", `# Simulated calls\n\n${report}`);

console.log("");
for (const o of outcomes) {
  const n = o.problems.length + o.review.length;
  console.log(`${n ? "✗" : "✓"} ${o.scenario.name.padEnd(24)} ${n ? `${n} problem(s)` : "clean"}`);
  for (const p of o.problems) console.log(`    [timing] ${p}`);
  for (const p of o.review) console.log(`    [review] ${p}`);
}
const all = outcomes.flatMap((o) => o.delays).sort((a, b) => a - b);
if (all.length) {
  const at = (q: number) => (all[Math.min(all.length - 1, Math.floor(all.length * q))]! / 1000).toFixed(1);
  console.log(`\nWait before the assistant answers (${all.length} replies, model ${process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"}): median ${at(0.5)}s, slowest tenth from ${at(0.9)}s`);
}
if (earlyReplies.prepared) console.log(`Replies prepared early: ${earlyReplies.prepared}, of which ${earlyReplies.used} were used and ${earlyReplies.prepared - earlyReplies.used} thrown away.`);
console.log("\nFull record of every call: sim-reports/latest.md");
process.exit(0);
