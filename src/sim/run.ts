/**
 * Runs a whole interpreting job as text, with no phone lines:
 *
 *   npm run sim                         simulated Mandarin-speaking caller
 *   npm run sim -- scenarios/checkup-es.md
 *   npm run sim -- scenarios/dinner-en.md   English speaker booking a Mandarin-speaking restaurant
 *   npm run sim -- --interactive        you type the caller's side
 *
 * The caller and the business are each played by their own model conversation;
 * the interpreter in the middle is the real InterpreterSession.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { Party } from "../core/directives.ts";
import { directory } from "../core/directory.ts";
import type { CallLeg, Dialer, LegHandlers } from "../core/leg.ts";
import { ClaudeLlm } from "../core/llm.ts";
import { businessPrompt, interpreterPrompt } from "../core/prompts.ts";
import { InterpreterSession } from "../core/session.ts";
import { SoloAgent } from "../core/solo.ts";

const args = process.argv.slice(2);
const interactive = args.includes("--interactive");
const scenarioPath = args.find((a) => !a.startsWith("--")) ?? "scenarios/dental-zh.md";
const langOf = (path: string) => (path.includes("-es") ? "es-US" : path.includes("-zh") ? "zh-TW" : "en-US");

const llm = new ClaudeLlm();
const SILENT = "If the right thing to do is wait without speaking (for example you were asked to hold), reply with exactly [silent].";
let personaTurns = 0;
const MAX_PERSONA_TURNS = 60;

type Responder = (heard: string) => Promise<{ text: string; hangup: boolean }>;

/** A phone line in the simulator: what the agent says goes to a responder, whose answer comes back as speech. */
class SimLeg implements CallLeg {
  private handlers?: LegHandlers;
  private current = "";
  private inbox: string[] = [];
  private flushing = false;
  private closed = false;

  constructor(
    readonly party: Party,
    private readonly lang: string,
    private readonly respond: Responder,
    private readonly session: () => InterpreterSession,
  ) {}

  attach(h: LegHandlers) {
    this.handlers = h;
  }
  say(text: string) {
    this.current += text;
  }
  endUtterance() {
    this.inbox.push(this.current.trim());
    this.current = "";
    void this.flush();
  }
  sendDigits() {}
  hangup() {
    this.closed = true;
  }

  /** Speak first, as a business does when it picks up. */
  async speak(text: string) {
    this.handlers?.onPrompt(text, this.lang);
  }

  private async flush() {
    if (this.flushing) return;
    this.flushing = true;
    // Let the agent finish everything it wants to say before anyone answers.
    await this.session().idle();
    const heard = this.inbox.splice(0).join(" ");
    this.flushing = false;
    if (!heard || this.closed || this.session().isEnded) return;
    if (++personaTurns > MAX_PERSONA_TURNS) return this.session().finish("simulation turn limit reached");
    const { text, hangup } = await this.respond(heard);
    if (this.closed || this.session().isEnded) return;
    if (text) this.handlers?.onPrompt(text, this.lang);
    if (hangup) {
      this.closed = true;
      this.handlers?.onClosed("hung up");
    }
    if (this.inbox.length) void this.flush();
  }
}

function personaResponder(system: string): Responder {
  const agent = new SoloAgent(llm, `${system}\n\n${SILENT}`);
  return async (heard) => {
    const raw = await agent.replyText(heard);
    const hangup = raw.includes("[hangup]");
    const text = raw.replace("[hangup]", "").trim();
    return { text: text === "[silent]" ? "" : text, hangup };
  };
}

const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
const callerRespond: Responder = rl
  ? async () => ({ text: (await rl.question("  you> ")).trim(), hangup: false })
  : personaResponder(readFileSync(scenarioPath, "utf8"));

const colors: Record<string, string> = {
  caller: "\x1b[36m",
  business: "\x1b[33m",
  "agent->caller": "\x1b[32m",
  "agent->business": "\x1b[35m",
  system: "\x1b[90m",
};

let session!: InterpreterSession;
const dir = directory({ restaurant: "+15550000001", clinic: "+15550000002" });
const dialer: Dialer = {
  async dial(entry) {
    const clinic = personaResponder(businessPrompt(entry.id));
    const leg = new SimLeg("business", entry.language, clinic, () => session);
    session.businessConnected(leg);
    const { text } = await clinic("[The phone rings and you pick up.]");
    await leg.speak(text);
  },
};

const started = Date.now();
session = new InterpreterSession({
  id: "sim",
  llm,
  system: interpreterPrompt(dir),
  directory: dir,
  dialer,
  onTranscript: (e) => {
    const t = ((e.at - started) / 1000).toFixed(1).padStart(5);
    console.log(`${colors[e.who] ?? ""}${t}s ${e.who.padEnd(15)} ${e.text}\x1b[0m`);
  },
  onEnded: () => {
    rl?.close();
    setTimeout(() => process.exit(0), 100);
  },
});

session.start(new SimLeg("caller", interactive ? "en-US" : langOf(scenarioPath), callerRespond, () => session));
