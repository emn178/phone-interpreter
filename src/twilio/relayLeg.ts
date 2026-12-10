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
const SEPARATOR = /[\s\p{P}]/u;
const LATIN = /[A-Za-z0-9\u00C0-\u024F]/;

export class RelayLeg implements CallLeg {
  private handlers?: LegHandlers;
  /** The last piece of the current utterance is held back so it can be marked `last`. */
  private held?: { token: string; lang?: string };
  private first = true;
  /** The sentence being spoken, as recognised so far. */
  private partial = "";
  /** Sentences the recogniser has finished that are waiting for the speaker to pause. */
  private finished = "";
  /** How much of `partial` has already been handed to the session, counted in letters (see `rest`). */
  private delivered = 0;
  private lang?: string;
  private pauseTimer?: NodeJS.Timeout;
  /**
   * A pause this long ends the person's turn. At 900 the assistant often cut in while a caller
   * was drawing breath mid-request; every 100 added here is 100 more before each reply.
   */
  pauseMs = Number(process.env.TURN_PAUSE_MS ?? 1200);
  private closed = false;
  /** The utterance being spoken, or the last one spoken. */
  private utterance = "";
  private endTimer?: NodeJS.Timeout;
  private goodbyeRepeated = false;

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
        // (last: false), then the finished sentence (last: true). In Mandarin that arrives a fixed
        // two seconds after the final word: waiting for it is most of the reply delay, and it never
        // arrives if they hang up first. In English it arrives at once after every sentence, so
        // answering on it means answering while the person is still on their second sentence.
        // Either way a sentence ending is not a turn ending: the turn ends after a pause.
        // We have hung up; the goodbye is still playing. What they say now is for nobody.
        if (this.closed) return;
        if (msg.lang) this.lang = msg.lang;
        if (msg.lang && !this.seenLangs.has(msg.lang)) {
          this.seenLangs.add(msg.lang);
          console.log(`[relay ${this.party}] heard language "${msg.lang}" -> ${this.match(msg.lang) ?? "(not configured)"}`);
        }
        clearTimeout(this.pauseTimer);
        if (msg.voicePrompt.trim()) this.handlers?.onSpeaking?.();
        this.partial = msg.voicePrompt;
        if (msg.last !== false) {
          // Keep what has not been handed over yet, and start on a fresh sentence.
          this.finished += this.rest() + " ";
          this.delivered = 0;
          this.partial = "";
        }
        this.pauseTimer = setTimeout(() => this.deliver(), this.pauseMs);
        return;
      }
      case "interrupt":
        // We are hanging up and the goodbye was cut short by a cough or a "bye" from the other end.
        // Nobody is going to answer it, so say the rest once more, this time so it cannot be cut.
        if (this.closed) return this.finishGoodbye(msg.utteranceUntilInterrupt);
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

  /** The part of the sentence in progress that has not been handed over. */
  private rest(): string {
    // The recogniser keeps revising: "yes i want" comes back as "Yes, I want". Punctuation and spaces
    // added inside what was already handed over must not shift the cut, so the cut is counted in letters.
    const p = this.partial;
    let seen = 0;
    let i = 0;
    while (i < p.length && seen < this.delivered) if (!SEPARATOR.test(p[i++]!)) seen++;
    if (seen < this.delivered) return "";
    let tail = p.slice(i);
    // A cut inside a word means the word itself was revised ("for" to "four"): its ending is not new speech.
    if (i > 0 && LATIN.test(p[i - 1]!) && LATIN.test(tail[0] ?? "")) tail = tail.replace(/^[A-Za-z0-9\u00C0-\u024F']+/, "");
    return tail.replace(/^[\s\p{P}]+/u, "").trim();
  }

  /** Hand over everything said since the last hand-over: finished sentences and the one in progress. */
  private deliver() {
    clearTimeout(this.pauseTimer);
    const text = (this.finished + this.rest()).trim();
    this.finished = "";
    this.delivered = this.partial.replace(/[\s\p{P}]/gu, "").length;
    if (text) this.handlers?.onPrompt(text, this.match(this.lang) ?? this.lang);
  }

  say(text: string, lang?: string) {
    this.flushHeld(false);
    // With no configured list (tests), pass the code through; otherwise never send one Twilio would reject.
    const code = this.languages.length ? this.match(lang) : lang;
    if (this.first) this.utterance = "";
    this.utterance += text;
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
    // Nothing heard from here on is handed over: the session has let go of this line.
    clearTimeout(this.pauseTimer);
    // Ending the session cuts speech off mid-word, so wait until the last words have played.
    const wait = Math.max(0, this.playingUntil - Date.now());
    if (!wait) return this.send({ type: "end" });
    this.endTimer = setTimeout(() => this.send({ type: "end" }), wait + 600);
  }

  private finishGoodbye(heard: string) {
    if (this.goodbyeRepeated || !this.endTimer) return;
    this.goodbyeRepeated = true;
    const rest = (this.utterance.startsWith(heard) ? this.utterance.slice(heard.length) : this.utterance).trim();
    if (!rest) return;
    clearTimeout(this.endTimer);
    this.send({ type: "text", token: rest, last: true, interruptible: false });
    this.endTimer = setTimeout(() => this.send({ type: "end" }), speakingMs(rest) + 900);
  }

  private send(msg: object) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private close(reason: string) {
    if (this.closed) return;
    // Words recognised just before the line dropped still count: a "done, goodbye" and a hang-up.
    this.deliver();
    this.closed = true;
    this.handlers?.onClosed(reason);
  }
}
