import { appendFile } from "node:fs";
import type { WebSocket } from "ws";
import type { Party } from "../core/directives.ts";
import { speakingMs, type CallLeg, type LegHandlers } from "../core/leg.ts";

/** Messages Twilio ConversationRelay sends us. Only the fields we use. */
export type RelayInbound =
  | { type: "setup"; sessionId: string; callSid: string; from: string; to: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description: string }
  | { type: "info"; name: string; value?: unknown };

/** Rough time to say a piece of text aloud: Chinese is counted per character, other text per letter. */
export { speakingMs };

const DANGLING_WORD = new Set(
  ("and or but so because the a an to at for with of in on my is its it's i'm um uh like about around maybe then if that we i would want " +
    "y o pero porque que el la los las un una de en para con por mi es eh este pues como si").split(" "),
);
const DANGLING_ZH = /(然後|還有|以及|或是|或者|因為|所以|但是|可是|不過|如果|就是|那個|這個|呃|我想|我要|想要|大概|應該|跟|和)$/;

/**
 * Whether what has been said so far stops where nobody stops on purpose: after "and", "at", "然後",
 * or a comma. A pause there is a person thinking, not a person finished.
 */
export function looksUnfinished(text: string): boolean {
  const t = text.trim();
  if ([...t].filter((c) => !SEPARATOR.test(c)).length <= 2) return false;
  if (/[.?!。？！]$/.test(t)) return false;
  if (/[,，、]$/.test(t)) return true;
  if (DANGLING_ZH.test(t)) return true;
  const last = t.toLowerCase().match(/[a-záéíóúñ']+$/)?.[0];
  return Boolean(last && DANGLING_WORD.has(last));
}

/** A phone call carried by a ConversationRelay WebSocket. */
const SEPARATOR = /[\s\p{P}]/u;
const LATIN = /[A-Za-z0-9\u00C0-\u024F]/;

export class RelayLeg implements CallLeg {
  /** Set by the server, so that only real calls are recorded: not tests, not simulated calls. */
  static recordPauses = false;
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
  /** The longer wait given to a sentence that stops mid-thought. */
  unfinishedPauseMs = Number(process.env.TURN_UNFINISHED_PAUSE_MS ?? 2400);
  /**
   * A pause this long is reported as a probable end of turn, so the reply can be prepared while the
   * rest of the pause runs out. Lower and it fires in the gaps between words; 0 turns it off.
   */
  earlyMs = Number(process.env.TURN_EARLY_MS ?? 500);
  private earlyTimer?: NodeJS.Timeout;
  /** The letters heard so far in this turn, to tell new words from a tidied copy of the same ones. */
  private heardLetters = "";
  /**
   * Twilio has sent words it has not yet closed with a finished prompt. In Mandarin that takes two seconds
   * from the last word, and speech we send inside that window is cut off within half a second, as if the
   * person were still talking: 86 of 122 interruptions in the saved calls came under a second after the
   * assistant began, most with no words following. So speech waits for the utterance to close, up to `speakHoldMs`.
   */
  private utteranceOpen = false;
  private outbox: object[] = [];
  private holdTimer?: NodeJS.Timeout;
  speakHoldMs = Number(process.env.SPEAK_HOLD_MS ?? 1200);
  /** When new words last arrived, and when the turn they belonged to was handed over. */
  private lastWordsAt = 0;
  private deliveredAt = 0;
  private closed = false;
  /** The utterance being spoken, or the last one spoken. */
  private utterance = "";
  private endTimer?: NodeJS.Timeout;
  private goodbyeRepeated = false;

  private seenLangs = new Set<string>();
  /** When the words already sent will have finished playing, by estimate. */
  private playingUntil = 0;
  /** Twilio says our speech is playing right now. Stays false on a line that sends no such reports. */
  private agentOn = false;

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
        if (msg.last === false) {
          if (msg.voicePrompt.trim()) this.utteranceOpen = true;
        } else {
          this.utteranceOpen = false;
          this.releaseSpeech();
        }
        this.partial = msg.voicePrompt;
        if (msg.last !== false) {
          // Keep what has not been handed over yet, and start on a fresh sentence.
          this.finished += this.rest() + " ";
          this.delivered = 0;
          this.partial = "";
        }
        // The finished sentence often arrives half a second after its last word, with the same words
        // plus punctuation. That is not the person speaking again, and must not restart the wait.
        const letters = [...(this.finished + this.rest())].filter((c) => !SEPARATOR.test(c)).join("").toLowerCase();
        if (letters === this.heardLetters && this.pauseTimer) return;
        this.heardLetters = letters;
        // Every gap between words is evidence for where the two waits should sit: gaps inside a turn
        // are the ones a shorter wait would cut into. Kept apart from the call's own log.
        const now = Date.now();
        const gap = now - this.lastWordsAt;
        if (this.lastWordsAt && gap >= 250 && gap < 8000 && RelayLeg.recordPauses) {
          const cut = this.deliveredAt >= this.lastWordsAt;
          appendFile("logs/pauses.jsonl", JSON.stringify({ at: now, party: this.party, lang: this.lang, kind: "pause", ms: gap, cut }) + "\n", () => {});
        }
        this.lastWordsAt = now;
        // They went on after a pause long enough to be answered, and the answer is still waiting to be said.
        // It never will be: they had not finished, and the reply to all of it comes when they have.
        if (msg.last === false) this.dropHeldSpeech();
        clearTimeout(this.pauseTimer);
        clearTimeout(this.earlyTimer);
        if (msg.voicePrompt.trim()) this.handlers?.onSpeaking?.();
        // Raising the pause for everyone would slow every reply. Raising it only where the words
        // themselves say "more is coming" costs nothing when the person has actually finished.
        const more = looksUnfinished(this.finished + this.partial);
        const wait = more ? Math.max(this.pauseMs, this.unfinishedPauseMs) : this.pauseMs;
        this.pauseTimer = setTimeout(() => this.deliver(), wait);
        if (this.earlyMs > 0 && this.earlyMs < wait && !more) {
          this.earlyTimer = setTimeout(() => {
            const text = (this.finished + this.rest()).trim();
            if (text && !this.closed) this.handlers?.onPreview?.(text, this.match(this.lang) ?? this.lang);
          }, this.earlyMs);
        }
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
      case "info":
        // Twilio's own word on when our speech starts and stops (events="speaker-events").
        // The estimate was three seconds short on a sentence with a phone number in it.
        if (msg.name !== "agentSpeaking") return;
        this.agentOn = msg.value === "on";
        if (this.agentOn || this.outbox.length) return;
        this.playingUntil = Date.now();
        this.handlers?.onSpoken?.();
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
    clearTimeout(this.earlyTimer);
    this.pauseTimer = undefined;
    this.heardLetters = "";
    this.deliveredAt = Date.now();
    if (RelayLeg.recordPauses) appendFile("logs/pauses.jsonl", JSON.stringify({ at: this.deliveredAt, party: this.party, lang: this.lang, kind: "turn" }) + "\n", () => {});
    const text = (this.finished + this.rest()).trim();
    this.finished = "";
    this.delivered = this.partial.replace(/[\s\p{P}]/gu, "").length;
    // Speech still waiting here was written while they were talking, for less than they have now said.
    if (text) this.dropHeldSpeech();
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
    const msg = { type: "text", token, last, ...(lang ? { lang } : {}) };
    if (!(this.utteranceOpen && this.speakHoldMs > 0) && !this.outbox.length) return this.send(msg);
    this.outbox.push(msg);
    this.holdTimer ??= setTimeout(() => {
      // The finished prompt never came: do not keep the person waiting on it.
      this.utteranceOpen = false;
      this.releaseSpeech();
    }, this.speakHoldMs);
  }

  /** Throw away speech that has not been sent, and tell the session none of it was heard. */
  private dropHeldSpeech() {
    if (!this.outbox.length) return;
    this.outbox = [];
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    this.held = undefined;
    this.first = true;
    this.playingUntil = Date.now();
    this.handlers?.onInterrupt("");
  }

  private releaseSpeech() {
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    for (const msg of this.outbox.splice(0)) this.send(msg);
  }

  sendDigits(digits: string) {
    this.send({ type: "sendDigits", digits });
  }

  pendingMs(): number {
    const left = Math.max(0, this.playingUntil - Date.now());
    return this.agentOn ? Math.max(left, 1000) : left;
  }

  hangup() {
    if (this.closed) return;
    this.closed = true;
    // Nothing heard from here on is handed over: the session has let go of this line.
    clearTimeout(this.pauseTimer);
    clearTimeout(this.earlyTimer);
    // A goodbye still waiting for their sentence to close would never be said: nothing more will be heard.
    this.utteranceOpen = false;
    this.releaseSpeech();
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
