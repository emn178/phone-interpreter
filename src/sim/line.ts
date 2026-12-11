/**
 * A phone line with nobody's voice on it: text in, text out, but with the timing of a real call.
 *
 * It stands where Twilio ConversationRelay stands. The real RelayLeg talks to it over a fake
 * WebSocket, so everything above the socket (RelayLeg, InterpreterSession, the prompts, the model)
 * runs exactly as it does on a phone call. What is imitated here:
 *
 * - speech takes time to play, queues behind earlier speech, and can only be answered once heard
 * - a sound from the person while the assistant is speaking stops the playback, throws away
 *   everything queued behind it, and reports how much was heard
 * - what the person says arrives as growing partial transcripts, then as a finished one: at once
 *   after each sentence in English and Spanish, two seconds after the last word in Mandarin
 * - the recogniser can miss a short answer entirely, and noise interrupts without any words
 */
import { EventEmitter } from "node:events";
import type { Party } from "../core/directives.ts";
import type { RelayInbound } from "../twilio/relayLeg.ts";

export interface LineEvent {
  at: number;
  line: Party;
  kind:
    | "agent-start" // the assistant's words begin to play
    | "agent-end" // an utterance played to the end
    | "agent-cut" // playback stopped by a sound from the person; `heard` is what got through
    | "agent-lost" // queued behind a cut and never played
    | "person-start"
    | "person-end"
    | "noise"
    | "hangup";
  text?: string;
  heard?: string;
  /** Why a cut happened or who hung up. */
  note?: string;
}

interface Utterance {
  text: string;
  done: boolean;
  played: number;
  started: boolean;
  interruptible: boolean;
  firstTokenAt: number;
}

const isCjk = (ch: string) => /[㐀-鿿]/.test(ch);
const charMs = (ch: string, cjk: number, other: number) => (isCjk(ch) ? cjk : other);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  constructor(private readonly onSend: (msg: Record<string, unknown>) => void) {
    super();
  }
  send(data: string) {
    this.onSend(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
}

export interface SpeakOptions {
  /** The recogniser hears nothing: no transcript at all, though the sound still interrupts. */
  dropped?: boolean;
  /** A pause in the middle of what is said, as when someone stops to think. */
  pauseMs?: number;
}

export class FakeLine {
  readonly ws: FakeSocket;
  private queue: Utterance[] = [];
  private budget = 0;
  private lastTick = Date.now();
  private gapUntil = 0;
  private timer: NodeJS.Timeout;
  private open = true;
  private personSpeaking = false;
  /** Set by the owner: feeds a message to the RelayLeg on the other side of the socket. */
  deliver: (msg: RelayInbound) => void = () => {};
  /** Set by the owner: the person on this line heard an utterance, whole or in part. */
  onHeard: (text: string, cutShort: boolean) => void = () => {};
  onIdleTick: () => void = () => {};
  onClosed: () => void = () => {};

  constructor(
    readonly party: Party,
    readonly lang: string,
    private readonly record: (e: LineEvent) => void,
  ) {
    this.ws = new FakeSocket((msg) => this.fromApp(msg));
    this.timer = setInterval(() => this.tick(), 40);
  }

  get isOpen(): boolean {
    return this.open;
  }
  /** The assistant has words playing or waiting to play on this line. */
  get agentSpeaking(): boolean {
    return this.queue.length > 0 || Date.now() < this.gapUntil;
  }
  get isPersonSpeaking(): boolean {
    return this.personSpeaking;
  }

  private ev(kind: LineEvent["kind"], extra: Partial<LineEvent> = {}) {
    this.record({ at: Date.now(), line: this.party, kind, ...extra });
  }

  private fromApp(msg: Record<string, unknown>) {
    if (!this.open) return;
    if (msg.type === "text") {
      const token = String(msg.token ?? "");
      let u = this.queue[this.queue.length - 1];
      if (!u || u.done) {
        u = { text: "", done: false, played: 0, started: false, interruptible: msg.interruptible !== false, firstTokenAt: Date.now() };
        this.queue.push(u);
      }
      u.text += token;
      if (msg.last) u.done = true;
    } else if (msg.type === "end") {
      this.close("assistant");
    }
  }

  private tick() {
    if (!this.open) return;
    const now = Date.now();
    // Real elapsed time, not a count of ticks: a busy machine must not slow the voice down.
    const elapsed = Math.min(500, now - this.lastTick);
    this.lastTick = now;
    const head = this.queue[0];
    if (!head) {
      this.budget = 0;
      if (now >= this.gapUntil) this.onIdleTick();
      return;
    }
    if (now < this.gapUntil) return;
    // Speech synthesis needs a moment before the first sound.
    if (!head.started) {
      if (now - head.firstTokenAt < 300 || !head.text.trim()) return;
      head.started = true;
      this.budget = 0;
      this.ev("agent-start");
    }
    this.budget += elapsed;
    while (head.played < head.text.length) {
      const cost = charMs(head.text[head.played]!, 240, 65);
      if (this.budget < cost) break;
      this.budget -= cost;
      head.played++;
    }
    if (head.played >= head.text.length) {
      this.budget = 0;
      if (!head.done) return; // the rest of the sentence has not been written yet
      this.queue.shift();
      this.gapUntil = now + 200;
      const text = head.text.trim();
      this.ev("agent-end", { text });
      if (text) this.onHeard(text, false);
    }
  }

  /** A sound on the person's side. Stops the assistant if it is speaking. */
  private interrupt(note: string) {
    const head = this.queue[0];
    if (!head || !head.started || !head.interruptible) return;
    const heard = head.text.slice(0, head.played);
    this.ev("agent-cut", { text: head.text.trim(), heard: heard.trim(), note });
    for (const lost of this.queue.slice(1)) if (lost.text.trim()) this.ev("agent-lost", { text: lost.text.trim() });
    this.queue = [];
    this.budget = 0;
    if (heard.trim()) this.onHeard(heard.trim(), true);
    this.deliver({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 0 });
  }

  /** A cough, a door, the assistant's own voice coming back through a loudspeaker. */
  noise() {
    if (!this.open) return;
    this.ev("noise");
    this.interrupt("noise");
  }

  /** The person says something. Resolves when they have finished saying it. */
  async speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    if (!this.open || !text.trim()) return;
    this.personSpeaking = true;
    this.ev("person-start", { text: text.trim(), note: opts.dropped ? "not recognised" : undefined });
    this.interrupt("speech");
    const zh = this.lang.toLowerCase().startsWith("zh");
    const sentences = text.trim().match(/[^。！？.!?]+[。！？.!?]*\s*/g) ?? [text.trim()];
    const send = (voicePrompt: string, last: boolean) => {
      if (this.open && !opts.dropped && voicePrompt.trim()) this.deliver({ type: "prompt", voicePrompt, lang: this.lang, last });
    };
    // Mandarin transcripts come without punctuation until the finished one.
    const bare = (s: string) => (zh ? s.replace(/[，。！？、,.!?]/g, " ").replace(/\s+/g, " ") : s);
    let soFar = "";
    const pauseAt = opts.pauseMs ? Math.floor(text.trim().length / 2) : -1;
    let spokenChars = 0;
    for (let i = 0; i < sentences.length && this.open; i++) {
      const sentence = sentences[i]!;
      let said = "";
      let sinceSend = 0;
      for (const ch of sentence) {
        const cost = charMs(ch, 200, 60);
        await sleep(cost);
        if (!this.open) break;
        // Talking on while the assistant starts up stops it as surely as cutting in does.
        this.interrupt("speech");
        said += ch;
        spokenChars++;
        sinceSend += cost;
        if (spokenChars === pauseAt) {
          send(bare(zh ? soFar + said : said), false);
          await sleep(opts.pauseMs!);
        }
        if (sinceSend >= 250) {
          sinceSend = 0;
          send(bare(zh ? soFar + said : said), false);
        }
      }
      soFar += sentence;
      if (zh) {
        send(bare(soFar), false);
        if (i < sentences.length - 1) await sleep(350);
      } else {
        // The finished sentence comes about half a second after it ends, and the next one starts after that.
        await sleep(450);
        send(sentence.trim(), true);
        if (i < sentences.length - 1) await sleep(250);
      }
    }
    this.personSpeaking = false;
    this.ev("person-end");
    if (zh && this.open) {
      const whole = soFar.trim();
      setTimeout(() => {
        if (!this.personSpeaking) send(whole, true);
      }, 2000);
    }
  }

  /** The person hangs up. */
  hangup() {
    this.close("person");
  }

  private close(by: string) {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.timer);
    this.ev("hangup", { note: by });
    if (by === "person") this.ws.emit("close");
    this.onClosed();
  }

  /** Stop the clock without reporting anything, when the simulation is over. */
  dispose() {
    this.open = false;
    clearInterval(this.timer);
  }
}
