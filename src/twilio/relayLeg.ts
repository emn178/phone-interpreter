import type { WebSocket } from "ws";
import type { Party } from "../core/directives.ts";
import type { CallLeg, LegHandlers } from "../core/leg.ts";

/** Messages Twilio ConversationRelay sends us. Only the fields we use. */
export type RelayInbound =
  | { type: "setup"; sessionId: string; callSid: string; from: string; to: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description: string }
  | { type: "info"; name: string };

/** Rough time to say a piece of text aloud: Chinese is counted per character, other text per letter. */
export function speakingMs(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  return cjk * 240 + (text.length - cjk) * 65;
}

/** A phone call carried by a ConversationRelay WebSocket. */
export class RelayLeg implements CallLeg {
  private handlers?: LegHandlers;
  /** The last piece of the current utterance is held back so it can be marked `last`. */
  private held?: { token: string; lang?: string };
  private first = true;
  /** The sentence being spoken, as recognised so far. */
  private partial = "";
  /** How much of `partial` has already been handed to the session. */
  private delivered = 0;
  private lang?: string;
  private pauseTimer?: NodeJS.Timeout;
  /** A pause this long ends the person's turn. */
  pauseMs = Number(process.env.TURN_PAUSE_MS ?? 900);
  private closed = false;

  private seenLangs = new Set<string>();
  /** When the words already sent will have finished playing, by estimate. */
  private playingUntil = 0;

  /**
   * @param languages the language codes this line was set up with. Twilio rejects any
   *   other code, and automatic detection reports short ones ("en"), so codes are
   *   matched to this list in both directions.
   */
  constructor(
    readonly party: Party,
    private readonly ws: WebSocket,
    private readonly languages: string[] = [],
  ) {
    ws.on("close", () => this.close("call ended"));
    ws.on("error", () => this.close("connection error"));
  }

  attach(h: LegHandlers) {
    this.handlers = h;
  }

  /** Feed a message from Twilio. `setup` is handled by the server before the leg exists. */
  receive(msg: RelayInbound) {
    if (process.env.RELAY_DEBUG === "true") console.log(`RAW ${Date.now()} ${this.party} ${JSON.stringify(msg)}`);
    switch (msg.type) {
      case "prompt": {
        // While someone talks, Twilio sends what it has recognised so far, growing each time
        // (last: false). It sends the finished sentence (last: true) a fixed two seconds
        // after the final word. Waiting for that is most of the reply delay, and it never
        // arrives if they hang up first, so we end the turn ourselves after a short pause.
        if (msg.lang) this.lang = msg.lang;
        if (msg.lang && !this.seenLangs.has(msg.lang)) {
          this.seenLangs.add(msg.lang);
          console.log(`[relay ${this.party}] heard language "${msg.lang}" -> ${this.match(msg.lang) ?? "(not configured)"}`);
        }
        clearTimeout(this.pauseTimer);
        this.partial = msg.voicePrompt;
        if (msg.last !== false) {
          this.deliver();
          this.delivered = 0;
          this.partial = "";
        } else {
          this.pauseTimer = setTimeout(() => this.deliver(), this.pauseMs);
        }
        return;
      }
      case "interrupt":
        this.playingUntil = 0;
        this.held = undefined;
        this.first = true;
        this.handlers?.onInterrupt(msg.utteranceUntilInterrupt);
        return;
      case "dtmf":
        this.handlers?.onDigit(msg.digit);
        return;
      case "error":
        console.error(`[relay ${this.party}] ${msg.description}`);
        return;
      default:
        return;
    }
  }

  /** The configured code for a language, by exact match and then by language alone ("en" -> "en-US"). */
  private match(lang?: string): string | undefined {
    if (!lang) return undefined;
    const want = lang.toLowerCase();
    const primary = want.split("-")[0];
    return (
      this.languages.find((l) => l.toLowerCase() === want) ??
      this.languages.find((l) => l.toLowerCase().split("-")[0] === primary)
    );
  }

  /** Hand over whatever part of the current sentence has not been handed over yet. */
  private deliver() {
    clearTimeout(this.pauseTimer);
    // If the recogniser rewrote what was already handed over, only the growth is new.
    const text = this.partial.slice(this.delivered).replace(/^[\s,，。.!?！？]+/, "").trim();
    this.delivered = this.partial.length;
    if (text) this.handlers?.onPrompt(text, this.match(this.lang) ?? this.lang);
  }

  say(text: string, lang?: string) {
    this.flushHeld(false);
    // With no configured list (tests), pass the code through; otherwise never send one Twilio would reject.
    const code = this.languages.length ? this.match(lang) : lang;
    this.held = { token: text, lang: this.first ? code : undefined };
    this.first = false;
  }

  endUtterance() {
    this.flushHeld(true);
    this.first = true;
  }

  private flushHeld(last: boolean) {
    if (!this.held) return;
    const { token, lang } = this.held;
    this.held = undefined;
    this.playingUntil = Math.max(this.playingUntil, Date.now()) + speakingMs(token);
    this.send({ type: "text", token, last, ...(lang ? { lang } : {}) });
  }

  sendDigits(digits: string) {
    this.send({ type: "sendDigits", digits });
  }

  pendingMs(): number {
    return Math.max(0, this.playingUntil - Date.now());
  }

  hangup() {
    if (this.closed) return;
    this.closed = true;
    // Ending the session cuts speech off mid-word, so wait until the last words have played.
    const wait = Math.max(0, this.playingUntil - Date.now());
    if (!wait) return this.send({ type: "end" });
    setTimeout(() => this.send({ type: "end" }), wait + 600);
  }

  private send(msg: object) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private close(reason: string) {
    // Words recognised just before the line dropped still count: a "done, goodbye" and a hang-up.
    this.deliver();
    if (this.closed) return;
    this.closed = true;
    this.handlers?.onClosed(reason);
  }
}
