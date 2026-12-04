import { DirectiveParser, type Directive, type Party } from "./directives.ts";
import type { CallLeg, Dialer, DirectoryEntry } from "./leg.ts";
import type { ChatMessage, Llm } from "./llm.ts";

export interface TranscriptEntry {
  at: number;
  who: "caller" | "business" | "agent->caller" | "agent->business" | "system";
  text: string;
}

export interface SessionOptions {
  id: string;
  llm: Llm;
  system: string;
  directory: DirectoryEntry[];
  dialer: Dialer;
  onTranscript?: (entry: TranscriptEntry) => void;
  onEnded?: (reason: string) => void;
  /** How long to wait for more input before answering, so events that arrive together are answered together. */
  settleMs?: number;
}

/**
 * One interpreting job: the caller's line, the business line once dialed, and
 * the single model conversation that hears both and decides what to say to whom.
 */
export class InterpreterSession {
  readonly id: string;
  private legs: Partial<Record<Party, CallLeg>> = {};
  private history: ChatMessage[] = [];
  private pending: string[] = [];
  private running = false;
  private abort?: AbortController;
  private timer?: NodeJS.Timeout;
  private ended = false;
  private callerLang = "en-US";
  private dialing = false;
  /** The business being phoned; its language is what the agent speaks on that line. */
  private business?: DirectoryEntry;
  /** Set when something has happened that the agent should answer. */
  private wake = false;
  /** Resolves when the session has nothing left to do; used by the simulator and tests. */
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly opts: SessionOptions) {
    this.id = opts.id;
  }

  private get businessLang(): string {
    return this.business?.language ?? "en-US";
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** The caller's call connected. The agent opens the conversation. */
  start(caller: CallLeg): void {
    this.attach(caller);
    this.event("[system] The caller's call has connected. Greet them.");
  }

  /** The outbound call to the business was answered. */
  businessConnected(leg: CallLeg): void {
    this.dialing = false;
    this.attach(leg);
    const name = this.business ? ` to ${this.business.name}` : "";
    this.event(`[system] The line${name} is connected. Wait for them to speak first if they have not yet.`, false);
  }

  businessFailed(reason: string): void {
    this.dialing = false;
    this.event(`[system] The call to the business did not connect (${reason}).`);
  }

  private attach(leg: CallLeg): void {
    const who = leg.party;
    this.legs[who] = leg;
    leg.attach({
      onPrompt: (text, lang) => {
        if (who === "caller" && lang) this.callerLang = lang;
        const code = who === "caller" ? this.callerLang : (lang ?? this.businessLang);
        this.log(who, text);
        this.event(`[${who}, ${code}] ${text}`);
      },
      onInterrupt: (heard) => {
        this.event(`[system] The ${who} started talking over you. They heard only: "${heard}"`, false);
      },
      onDigit: (digit) => this.event(`[system] The ${who} pressed ${digit}.`),
      onClosed: (reason) => {
        delete this.legs[who];
        if (this.ended) return;
        if (who === "caller") {
          this.log("system", `caller left (${reason})`);
          // Nothing more can be agreed without the caller: wind down.
          if (this.legs.business) {
            this.event("[system] The caller has hung up. Close the business call politely without agreeing to anything new.");
          } else {
            this.finish("caller hung up");
          }
        } else {
          this.log("system", `business left (${reason})`);
          this.event("[system] The business has hung up.");
        }
      },
    });
  }

  /** Queue something the agent should know. `reply` false means: tell it, but wait for speech before answering. */
  private event(line: string, reply = true): void {
    if (this.ended) return;
    this.pending.push(line);
    if (!reply) return;
    // Someone spoke while the agent was mid-reply: stop and listen.
    this.wake = true;
    this.abort?.abort();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.opts.settleMs ?? 0);
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.wake && !this.ended) {
        this.wake = false;
        const input = this.pending.splice(0).join("\n");
        const last = this.history[this.history.length - 1];
        if (last?.role === "user") last.content += "\n" + input;
        else this.history.push({ role: "user", content: input });
        await this.turn();
      }
    } finally {
      this.running = false;
      if (!this.timer) this.idleWaiters.splice(0).forEach((w) => w());
    }
  }

  private async turn(): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    let raw = "";
    const actions: Array<{ name: string; arg: string }> = [];
    const spoken: Partial<Record<Party, string>> = {};
    const parser = new DirectiveParser((d) => this.route(d, spoken, actions));
    try {
      for await (const chunk of this.opts.llm.stream(this.opts.system, this.history, abort.signal)) {
        if (abort.signal.aborted) break;
        raw += chunk;
        parser.push(chunk);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        this.log("system", `model error: ${(err as Error).message}`);
        this.fallbackApology();
      }
    }
    parser.end();
    if (raw.trim()) {
      this.history.push({ role: "assistant", content: raw.trim() });
      if (abort.signal.aborted) this.pending.unshift("[system] Your last reply was cut off because someone spoke.");
    }
    // Actions run after the words, so "calling now" is said before the line rings.
    if (!abort.signal.aborted) for (const a of actions) await this.act(a.name, a.arg);
  }

  private route(d: Directive, spoken: Partial<Record<Party, string>>, actions: Array<{ name: string; arg: string }>): void {
    if (d.type === "action") {
      actions.push(d);
      return;
    }
    const leg = this.legs[d.to];
    if (!leg) return; // nobody on that line; the words are dropped
    if (d.type === "say") {
      spoken[d.to] = (spoken[d.to] ?? "") + d.text;
      leg.say(d.text, d.to === "caller" ? this.callerLang : this.businessLang);
    } else {
      leg.endUtterance();
      this.log(d.to === "caller" ? "agent->caller" : "agent->business", (spoken[d.to] ?? "").trim());
      spoken[d.to] = "";
    }
  }

  private async act(name: string, arg: string): Promise<void> {
    this.log("system", `action: ${name}${arg ? " " + arg : ""}`);
    switch (name) {
      case "dial": {
        const entry = this.opts.directory.find((e) => e.id === arg.trim());
        if (!entry) return this.event(`[system] There is no directory entry called "${arg}".`);
        if (this.legs.business || this.dialing) return this.event("[system] A business call is already in progress.", false);
        this.dialing = true;
        this.business = entry;
        try {
          await this.opts.dialer.dial(entry, this.id);
        } catch (err) {
          this.businessFailed((err as Error).message);
        }
        return;
      }
      case "digits":
        if (/^[0-9*#w]+$/.test(arg)) this.legs.business?.sendDigits(arg);
        return;
      case "hangup_business":
        this.legs.business?.hangup();
        delete this.legs.business;
        return;
      case "end":
        return this.finish("agent ended the call");
      default:
        return;
    }
  }

  private fallbackApology(): void {
    const leg = this.legs.caller;
    if (!leg) return;
    leg.say("Sorry, I had a problem for a moment. Could you say that again?", "en-US");
    leg.endUtterance();
  }

  /** Stop everything and hang up both lines. */
  finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.abort?.abort();
    this.legs.business?.hangup();
    this.legs.caller?.hangup();
    this.legs = {};
    this.log("system", `session ended: ${reason}`);
    this.opts.onEnded?.(reason);
    this.idleWaiters.splice(0).forEach((w) => w());
  }

  /** Resolves once the agent has answered everything it has heard so far. */
  idle(): Promise<void> {
    if (!this.running && !this.timer) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private log(who: TranscriptEntry["who"], text: string): void {
    if (text) this.opts.onTranscript?.({ at: Date.now(), who, text });
  }
}
