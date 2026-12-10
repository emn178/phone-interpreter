import { DirectiveParser, type Directive, type Party } from "./directives.ts";
import type { CallLeg, Dialer, DirectoryEntry } from "./leg.ts";
import type { ChatMessage, Llm } from "./llm.ts";

export interface TranscriptEntry {
  at: number;
  who: "caller" | "business" | "agent->caller" | "agent->business" | "system";
  text: string;
  /** The language the words were spoken in, for speech entries. */
  lang?: string;
  /** For the agent's words: how long until they start playing, when earlier words are still being spoken. */
  delayMs?: number;
}

/** Where the job stands, for anything that shows the call as it happens. */
export interface SessionStatus {
  state: "dialing" | "connected" | "business_failed" | "business_ended" | "ended";
  business?: { id: string; name: string };
}

export interface SessionOptions {
  id: string;
  llm: Llm;
  system: string;
  directory: DirectoryEntry[];
  dialer: Dialer;
  onTranscript?: (entry: TranscriptEntry) => void;
  onStatus?: (status: SessionStatus) => void;
  /** Someone talked over the agent. `heard` is how much of its words reached them; the rest was never played. */
  onInterrupted?: (party: Party, heard: string) => void;
  onEnded?: (reason: string) => void;
  /** How long to wait for more input before answering, so events that arrive together are answered together. */
  settleMs?: number;
  /** Set when the caller picked a language before the call; otherwise it is detected from their speech. */
  callerLanguage?: string;
  /** While a business call is up, tell the agent when nobody has spoken for this long. Off when unset. */
  silenceMs?: number;
  /** With only the caller on the line: how long after the agent's words have played before asking again. */
  callerSilenceMs?: number;
  /** How long to wait for words after someone cuts in before asking them to repeat. */
  interruptGraceMs?: number;
  /** How long to wait after a very short business utterance, in case it is only the start of one. */
  openerWaitMs?: number;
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
  private silenceTimer?: NodeJS.Timeout;
  private interruptTimer?: NodeJS.Timeout;
  /** Silence notices sent since someone last spoke. */
  private nudges = 0;
  /** For the utterance being written to each line: how long until it starts playing. */
  private startsIn: Partial<Record<Party, number>> = {};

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
    const lang = this.opts.callerLanguage;
    if (lang) this.callerLang = lang;
    this.event(
      lang
        ? `[system] The caller's call has connected. They chose to speak ${lang}. Greet them in that language only.`
        : "[system] The caller's call has connected. Greet them.",
    );
  }

  /** The outbound call to the business was answered. */
  businessConnected(leg: CallLeg): void {
    this.dialing = false;
    this.attach(leg);
    this.status("connected");
    const name = this.business ? ` to ${this.business.name}` : "";
    this.event(`[system] The line${name} is connected. Wait for them to speak first if they have not yet.`, false);
  }

  businessFailed(reason: string): void {
    this.dialing = false;
    this.status("business_failed");
    this.event(`[system] The call to the business did not connect (${reason}).`);
  }

  private attach(leg: CallLeg): void {
    const who = leg.party;
    this.legs[who] = leg;
    leg.attach({
      onPrompt: (text, lang) => {
        // A line can stay open for a moment after the job is over; what is said then belongs to nobody.
        if (this.ended) return;
        this.nudges = 0;
        clearTimeout(this.interruptTimer);
        if (who === "caller" && lang) this.callerLang = lang;
        const code = who === "caller" ? this.callerLang : (lang ?? this.businessLang);
        this.log(who, text, code);
        // A bare "okay" from the business is usually the start of a longer sentence that
        // the recogniser split at a pause. Give the rest a moment to arrive before answering.
        const opener = who === "business" && /^(好的?|嗯+|喔|是的?|對|可以|ok(ay)?|yes|yeah|sure|right|sí|vale)$/i.test(text.replace(/[\s，。,.!?！？]/g, ""));
        this.event(`[${who}, ${code}] ${text}`, true, opener ? this.opts.openerWaitMs ?? 5000 : undefined);
      },
      onInterrupt: (heard) => {
        this.log("system", `${who} interrupted`);
        this.opts.onInterrupted?.(who, heard);
        // Stop producing words nobody will hear. What they said arrives next as speech.
        this.abort?.abort();
        this.event(`[system] The ${who} started talking over you. They heard only: "${heard}"`, false);
        // If no words follow (a cough, a clipped syllable), do not leave the line dead. The wait has
        // to outlast a long sentence, or the agent asks "say again?" while the person is still talking.
        clearTimeout(this.interruptTimer);
        this.interruptTimer = setTimeout(() => {
          this.event(`[system] The ${who} cut in but nothing they said was caught. Ask them, in a few words, to say it again.`, true, undefined, false);
        }, this.opts.interruptGraceMs ?? 15_000);
      },
      onDigit: (digit) => {
        this.nudges = 0;
        this.log("system", `${who} pressed ${digit}`);
        this.event(`[system] The ${who} pressed ${digit}.`);
      },
      onClosed: (reason) => {
        const held = this.legs[who] !== undefined;
        delete this.legs[who];
        if (who === "business" && held) this.status("business_ended");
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
          // Not worth cutting the agent off mid-sentence: it is usually telling the caller the result.
          this.event("[system] The business has hung up.", true, undefined, false);
        }
      },
    });
  }

  /**
   * Queue something the agent should know. `reply` false means: tell it, but wait for speech before answering.
   * `urgent` false means: answer it, but after the reply being written now, not instead of it.
   */
  private event(line: string, reply = true, waitMs?: number, urgent = true): void {
    if (this.ended) return;
    this.pending.push(line);
    if (!reply) return;
    if (!urgent && this.running) {
      this.wake = true;
      return;
    }
    // Someone spoke while the agent was mid-reply: stop and listen.
    this.wake = true;
    this.abort?.abort();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, waitMs ?? this.opts.settleMs ?? 0);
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
      this.watchSilence();
      if (!this.timer) this.idleWaiters.splice(0).forEach((w) => w());
    }
  }

  /**
   * A phone line that stays silent is a failure nobody reports. Once the agent has
   * finished speaking, wait for its words to play out plus `silenceMs`, then say so.
   */
  private watchSilence(spokenChars = this.lastSpokenChars): void {
    clearTimeout(this.silenceTimer);
    const ms = this.opts.silenceMs;
    if (!ms || this.ended) return;
    const onBusiness = Boolean(this.legs.business || this.dialing);
    // With only the caller on the line, speak up only if the agent's last words went unanswered:
    // a short "yes" is the answer speech recognition most often misses.
    if (onBusiness ? this.nudges >= 3 : this.nudges >= 2 || !spokenChars) return;
    // What the caller still has to listen to, counting earlier replies that are queued up behind each other.
    const playback = onBusiness ? Math.min(25_000, spokenChars * 240) : (this.legs.caller?.pendingMs?.() ?? 0);
    this.silenceTimer = setTimeout(() => {
      if (this.running || this.ended) return;
      this.nudges++;
      this.event(
        onBusiness
          ? `[system] ${this.dialing ? "The business has not picked up yet" : "Nobody has spoken"} for a while (notice ${this.nudges} of 3).`
          : `[system] The caller has not answered what you last said (notice ${this.nudges} of 2). They may have answered and not been heard.`,
        true,
        undefined,
        false,
      );
    }, (onBusiness ? ms : this.opts.callerSilenceMs ?? 5000) + playback);
  }
  private lastSpokenChars = 0;

  private async turn(): Promise<void> {
    this.lastSpokenChars = 0;
    clearTimeout(this.silenceTimer);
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
      if (abort.signal.aborted) {
        this.pending.unshift(
          "[system] Your last reply was cut short by new input. The words you had already written were still spoken to whoever they were for, " +
            "unless a message says that person talked over you. Do not say them again: carry on from where you stopped, and only if it still needs saying.",
        );
      }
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
      if (!spoken[d.to]) this.startsIn[d.to] = leg.pendingMs?.() ?? 0;
      spoken[d.to] = (spoken[d.to] ?? "") + d.text;
      this.lastSpokenChars += d.text.length;
      leg.say(d.text, d.to === "caller" ? this.callerLang : this.businessLang);
    } else {
      leg.endUtterance();
      this.log(
        d.to === "caller" ? "agent->caller" : "agent->business",
        (spoken[d.to] ?? "").trim(),
        d.to === "caller" ? this.callerLang : this.businessLang,
        this.startsIn[d.to],
      );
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
        this.status("dialing");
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
        if (this.legs.business) {
          this.legs.business.hangup();
          delete this.legs.business;
          this.status("business_ended");
        }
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
    clearTimeout(this.silenceTimer);
    clearTimeout(this.interruptTimer);
    this.abort?.abort();
    if (this.legs.business) this.status("business_ended");
    this.legs.business?.hangup();
    this.legs.caller?.hangup();
    this.legs = {};
    this.log("system", `session ended: ${reason}`);
    this.status("ended");
    this.opts.onEnded?.(reason);
    this.idleWaiters.splice(0).forEach((w) => w());
  }

  /** Resolves once the agent has answered everything it has heard so far. */
  idle(): Promise<void> {
    if (!this.running && !this.timer) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private log(who: TranscriptEntry["who"], text: string, lang?: string, delayMs = 0): void {
    if (text) this.opts.onTranscript?.({ at: Date.now(), who, text, ...(lang ? { lang } : {}), ...(delayMs > 0 ? { delayMs: Math.round(delayMs) } : {}) });
  }

  private status(state: SessionStatus["state"]): void {
    const b = this.business;
    this.opts.onStatus?.({ state, ...(b ? { business: { id: b.id, name: b.name } } : {}) });
  }
}
