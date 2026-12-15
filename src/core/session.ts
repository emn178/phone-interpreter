import { DirectiveParser, type Directive, type Party } from "./directives.ts";
import { speakingMs, type CallLeg, type Dialer, type DirectoryEntry } from "./leg.ts";
import type { ChatMessage, Llm } from "./llm.ts";

export interface TranscriptEntry {
  at: number;
  who: "caller" | "business" | "agent->caller" | "agent->business" | "system";
  text: string;
  /** The language the words were spoken in, for speech entries. */
  lang?: string;
  /** For the agent's words: how long until they start playing, when earlier words are still being spoken. */
  delayMs?: number;
  /** Set when the listener cut this line off: the part of it they heard, which may be nothing. */
  cut?: string;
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
  /** While the agent is busy with the business, say a word to the caller after this much silence on their line. Off when unset. */
  callerKeepAliveMs?: number;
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
const NUMBER_WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  cero: "0", uno: "1", dos: "2", tres: "3", cuatro: "4", cinco: "5", seis: "6", siete: "7", ocho: "8", nueve: "9",
  零: "0", 〇: "0", 一: "1", 二: "2", 兩: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9",
};

/** Every run of seven or more digits in a sentence, whether written as numerals or said as words. */
export function numbersIn(text: string): string[] {
  const digits = text
    .toLowerCase()
    .replace(/[a-záéíóúñ]+|[零〇一二兩三四五六七八九]/g, (w) => NUMBER_WORDS[w] ?? ` ${w} `)
    .replace(/(?<=\d)[\s,，、.\-–()]+(?=\d)/g, "");
  return digits.match(/\d{7,}/g) ?? [];
}

const HOLD_LINE = {
  caller: { zh: "好的，請稍等一下。", es: "De acuerdo, un momento, por favor.", en: "Okay, one moment please." },
  business: { zh: "請稍等一下。", es: "Un momento, por favor.", en: "One moment, please." },
};

/**
 * Whether the opening of a line is in the right script for its listener. Mandarin against the
 * Latin-script languages is the mix-up that cannot be understood at all, and the one that can be
 * told apart from a dozen letters.
 */
export function scriptVerdict(text: string, lang: string, final: boolean): "wait" | "ok" | "wrong" {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (!final && letters.length < 12) return "wait";
  const cjk = letters.filter((c) => /[\u3400-\u9fff]/.test(c)).length;
  const latin = letters.length - cjk;
  if (lang.toLowerCase().startsWith("zh")) return cjk === 0 && latin >= 4 ? "wrong" : "ok";
  return cjk >= 2 && cjk > latin ? "wrong" : "ok";
}

/** How often a reply was prepared early, and how often it was the one spoken. For measuring, not for logic. */
export const earlyReplies = { prepared: 0, used: 0 };

const sameWords = (s: string) => s.replace(/[\s\p{P}]/gu, "").toLowerCase();

const GOODBYE = /bye|再見|拜拜|adiós|adios|hasta luego/i;
const SEP = /[\s\p{P}]/u;

/** Rough time to say a line aloud; only used to tell whether a line is still playing. */
const sayMs = speakingMs;

/** What is left of a line after the part that was heard, comparing letters only. */
export function unheardRest(line: string, heard: string): string {
  let want = [...heard].filter((c) => !SEP.test(c)).length;
  let i = 0;
  const chars = [...line];
  while (i < chars.length && want > 0) if (!SEP.test(chars[i++]!)) want--;
  return chars.slice(i).join("").trim().replace(/^[\s\p{P}]+/u, "");
}

/** The part of `line` that was heard, given the words Twilio says were played. */
export function heardPart(line: string, heard: string): string {
  let want = [...heard].filter((c) => !SEP.test(c)).length;
  let i = 0;
  const chars = [...line];
  while (i < chars.length && want > 0) if (!SEP.test(chars[i++]!)) want--;
  return chars.slice(0, i).join("").trim();
}

/**
 * A reply as the model wrote it, with its line to `who` that begins with `full` cut down to `kept`, or taken
 * out when nothing of it was heard. Undefined when the reply has no such line.
 */
export function keepHeard(content: string, who: Party, full: string, kept: string): string | undefined {
  const want = sameWords(full);
  if (!want) return undefined;
  const lines = content.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = new RegExp(`^@${who}\\s+(.*)$`).exec(lines[i]!);
    if (!m || !sameWords(m[1]!).startsWith(want)) continue;
    if (kept.trim()) lines[i] = `@${who} ${kept.trim()}`;
    else lines.splice(i, 1);
    return lines.join("\n").trim();
  }
  return undefined;
}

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
  /** Whom the agent spoke to last, which is who it is waiting on when a line goes quiet. */
  private lastTo?: Party;
  /** Who the reply being written has spoken to so far. */
  private turnSpokeTo = new Set<Party>();
  /** Which line the pending "nothing was caught" follow-up is for. */
  private interruptFrom?: Party;
  private interruptHeard = "";
  /** Corrections for a reply still being written when it was talked over: applied when it is recorded. */
  private fixes: Array<{ who: Party; full: string; kept: string }> = [];
  /** The person heard nothing of the last reply to them, so what they say next continues what they said before. */
  private unheardAll: Partial<Record<Party, boolean>> = {};
  /** Their words from before that unheard reply, taken out of the record to be joined with what comes next. */
  private carry: Partial<Record<Party, string>> = {};
  /** What the reply being written has said to each line since that line's last finished utterance. */
  private speaking: Partial<Record<Party, string>> = {};
  /** An interruption that landed on a line still being written, to be recorded with that line. */
  private cutNext: Partial<Record<Party, string>> = {};
  /** Finished lines sent to each line, with when each should start playing. */
  private sent: Record<Party, Array<{ text: string; startsAt: number; endsAt: number }>> = { caller: [], business: [] };
  private interruptRest = "";
  /** The line the reply is in the middle of saying something to. */
  private currentTo?: Party;
  /** New input arrived for a reply that is mid-sentence on the other line: stop once that sentence is whole. */
  private stopAtLineEnd = false;
  private stopped = false;
  /** Who spoke in the input the current reply answers. */
  private turnHeard = new Set<Party>();
  /** The phone number the caller gave, as digits. */
  private callerNumber?: string;
  /** Whether the last thing said to each line was a question they have not answered yet. */
  private asked: Partial<Record<Party, boolean>> = {};
  private keepAliveTimer?: NodeJS.Timeout;
  private keepAlives = 0;
  /** When each line last made a sound, finished sentence or not. */
  private lastSoundAt: Partial<Record<Party, number>> = {};
  /** A finished line that was cut off almost before it began, kept so it can be said again word for word. */
  /** The model is producing a reply right now. Carrying out its actions afterwards does not count. */
  private writing = false;
  /** The opening of each line being written, held back until its language has been checked. */
  private lineState: Partial<Record<Party, { buf: string; verdict: "wait" | "ok" | "wrong" }>> = {};
  private callerLangKnown = false;
  /** Lines the reply has begun writing to, counting openings still held back for the language check. */
  private turnAimedAt = new Set<Party>();
  /**
   * A reply started on a guess that the person had finished, while the pause that proves it is still
   * running. Nothing in it is said or done until that pause is over and the words turn out the same.
   */
  private spec?: { line: string; content: string; chunks: string[]; done: boolean; error?: unknown; abort: AbortController; wake?: () => void };
  private replay?: { who: Party; text: string; at: number; note: string };
  private lastSaid: Partial<Record<Party, string>> = {};
  /** The next reply starts no sooner than this, so a sentence split by the recogniser can arrive whole. */
  private notBefore = 0;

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
    this.callerLangKnown = Boolean(lang);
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
    // Notices spent while it rang do not count against the conversation, and the wait starts over:
    // a timer set while ringing would otherwise complain about silence moments after pickup.
    this.nudges = 0;
    this.lastTo = undefined;
    if (!this.running) this.watchSilence(0);
  }

  businessFailed(reason: string): void {
    // A call the agent itself stopped also reports back as not completed; that is not news.
    if (!this.dialing) return;
    this.dialing = false;
    this.nudges = 0;
    this.status("business_failed");
    this.event(`[system] The call to the business did not connect (${reason}).`);
  }

  /** A machine picked up, not a person. The line is dropped at once: nobody is there to talk to. */
  businessVoicemail(): void {
    if (this.dialing) return this.businessFailed("a voicemail answered, not a person");
    const leg = this.legs.business;
    if (!leg) return;
    leg.hangup();
    delete this.legs.business;
    this.nudges = 0;
    this.status("business_failed");
    this.event("[system] The call to the business was answered by a voicemail machine, not a person, so it was ended. Nobody heard anything you said on that line. Leave no message. Tell the caller the business did not pick up.");
  }

  private attach(leg: CallLeg): void {
    const who = leg.party;
    this.legs[who] = leg;
    leg.attach({
      onPrompt: (text, lang) => {
        // A line can stay open for a moment after the job is over; what is said then belongs to nobody.
        if (this.ended) return;
        this.nudges = 0;
        this.asked[who] = false;
        if (who === "caller") this.keepCallerCompany();
        clearTimeout(this.interruptTimer);
        this.interruptFrom = undefined;
        if (who === "caller" && lang) this.callerLang = lang;
        if (who === "caller" && lang) this.callerLangKnown = true;
        const code = who === "caller" ? this.callerLang : (lang ?? this.businessLang);
        this.log(who, text, code);
        // A bare "okay" from the business is usually the start of a longer sentence that
        // the recogniser split at a pause. Give the rest a moment to arrive before answering.
        const opener = who === "business" && /^(好的?|嗯+|喔|是的?|對|可以|ok(ay)?|yes|yeah|sure|right|sí|vale)$/i.test(text.replace(/[\s，。,.!?！？]/g, ""));
        const filler = /^(好的?|好啊|嗯+|喔|是的?|對|可以|ok(ay)?|yes|yeah|yep|sure|right|uh huh|mm+|sí|si|vale|claro)$/i.test(text.replace(/[\s，。,.!?！？]/g, ""));
        if (this.replay?.who === who && filler && Date.now() - this.replay.at < 8000) {
          this.respeak(this.replay, `The ${who} said "${text}" just as you began a line, which cut it off`);
          return;
        }
        this.replay = undefined;
        const numbers = numbersIn(text);
        if (who === "caller" && numbers.length) this.callerNumber = numbers.at(-1);
        this.pullCarry(who);
        const line = this.heardLine(who, code, text);
        delete this.carry[who];
        this.unheardAll[who] = false;
        this.event(line, true, opener ? this.opts.openerWaitMs ?? 5000 : undefined, true, who);
      },
      onPreview: (text, lang) => {
        // Only when the reply would start the moment the pause ends: nothing running, nothing waiting.
        if (this.ended || this.running || this.timer || this.replay?.who === who) return;
        this.dropSpec();
        const code = who === "caller" ? (lang ?? this.callerLang) : (lang ?? this.businessLang);
        this.pullCarry(who);
        const line = this.heardLine(who, code, text);
        const last = this.history.at(-1);
        const content = (last?.role === "user" ? last.content + "\n" : "") + [...this.pending, line].join("\n");
        const messages: ChatMessage[] = [...(last?.role === "user" ? this.history.slice(0, -1) : this.history), { role: "user", content }];
        const spec: NonNullable<InterpreterSession["spec"]> = { line, content, chunks: [], done: false, abort: new AbortController() };
        this.spec = spec;
        earlyReplies.prepared++;
        void (async () => {
          try {
            for await (const chunk of this.opts.llm.stream(this.opts.system, messages, spec.abort.signal)) {
              spec.chunks.push(chunk);
              spec.wake?.();
            }
          } catch (err) {
            spec.error = err;
          } finally {
            spec.done = true;
            spec.wake?.();
          }
        })();
      },
      onSpeaking: () => {
        // They went on talking: the reply prepared for the shorter sentence is for nothing.
        this.dropSpec();
        this.lastSoundAt[who] = Date.now();
        // Words are on their way after an interruption: keep waiting for them rather than following up.
        if (this.interruptFrom === who && !this.ended) this.followUpInterrupt(who);
        // Someone in the middle of a sentence has not gone quiet. Without this, a caller who started
        // talking as soon as the greeting ended was asked "are you still there?" mid-sentence.
        if (this.ended || this.running) return;
        this.stopSilence();
        // If nothing comes of it (a noise, not words), start counting the silence again.
        this.silenceTimer = setTimeout(() => this.watchSilence(), 3000);
      },
      onSpoken: () => {
        // The wait for an answer counts from the moment the question has actually been heard.
        if (!this.running && this.silenceFor === who) this.watchSilence(this.lastSpokenChars, true);
      },
      onInterrupt: (heard) => {
        this.log("system", `${who} interrupted`);
        // The line being cut may not be in the transcript yet: a line is recorded when it is finished,
        // and this one is still being written. Marking "the last line shown" would strike out the one
        // before it, which was heard in full. So the mark travels with the line itself.
        if (this.speaking[who]) this.cutNext[who] = heard;
        else this.opts.onInterrupted?.(who, heard);
        // Stop producing words nobody will hear. What they said arrives next as speech. A reply that is
        // going to the other line carries on: a noise on this one is no reason to leave that person unanswered.
        if (this.turnAimedAt.has(who) || !this.turnAimedAt.size) this.abort?.abort();
        // An interruption stops everything queued on that line, not just the sentence being played.
        // Lines that had not started are gone without the model knowing, unless it is told: it once
        // said "calling now, please hold" behind another sentence, lost it this way, and left the caller in silence.
        const now = Date.now();
        const lost = this.sent[who].filter((s) => s.startsAt > now).map((s) => `"${s.text}"`);
        // The line that was playing: a finished one still inside its playing time, or the one being written.
        const playing = this.sent[who].filter((s) => s.startsAt <= now && now < s.endsAt + 500).at(-1)?.text ?? this.speaking[who] ?? "";
        const rest = unheardRest(playing, heard);
        this.interruptRest = [rest, ...this.sent[who].filter((s) => s.startsAt > now).map((s) => s.text)].filter(Boolean).join(" ");
        const finished = this.sent[who].filter((s) => s.startsAt <= now && now < s.endsAt + 500).at(-1);
        const queued = this.sent[who].filter((s) => s.startsAt > now).map((s) => s.text);
        this.sent[who] = [];
        // The record the model reads must say what happened, not what was meant: a line nobody heard is
        // taken out of it, and one cut short is cut short there too. A note alone left the model believing
        // it had said the whole thing.
        const kept = rest ? heardPart(playing, heard) : playing;
        if (playing && rest) this.correctRecord(who, playing, kept);
        for (const q of queued) this.correctRecord(who, q, "");
        const unheard = [rest, ...queued].filter(Boolean).join(" ");
        this.unheardAll[who] = Boolean(unheard) && !kept;
        const note = !unheard
          ? `[system] The ${who} started talking over you. They heard only: "${heard}"`
          : kept
            ? `[system] The ${who} talked over you. Your line to them in the record above now ends where they stopped hearing it ("${kept}"). They did not hear: "${unheard}". Listen to what they say next, and say again briefly only what they still need from the unheard part.`
            : `[system] The ${who} was still speaking, so they heard none of what you just said to them, and it is not in the record above. You had meant to say: "${unheard}". What they say next continues what they were saying. Answer it as a whole, and say again only what they still need.`;
        this.event(note, false);
        // Cut within the first word or two, with the reply already complete: if it turns out to be a noise or
        // a stray "okay", the same words can simply be said again, with no model in between to lose them.
        const letters = [...heard].filter((c) => !SEP.test(c)).length;
        this.replay = finished && !this.writing && letters <= 3 ? { who, text: [finished.text, ...queued].join(" "), at: now, note } : undefined;
        // If no words follow (a cough, an echo, a clipped syllable), do not leave the line dead.
        this.interruptHeard = heard;
        this.followUpInterrupt(who);
      },
      onDigit: (digit) => {
        this.nudges = 0;
        if (this.interruptFrom === who) {
          clearTimeout(this.interruptTimer);
          this.interruptFrom = undefined;
        }
        this.log("system", `${who} pressed ${digit}`);
        this.event(`[system] The ${who} pressed ${digit}.`);
      },
      onClosed: (reason) => {
        const held = this.legs[who] !== undefined;
        delete this.legs[who];
        if (this.interruptFrom === who) {
          clearTimeout(this.interruptTimer);
          this.interruptFrom = undefined;
        }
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
          // With the caller already gone there is nobody left to talk to; waiting for the agent to
          // say so would hold a line, and the day's minutes, until the time limit.
          if (!this.legs.caller) return this.finish("both lines closed");
          // Not worth cutting the agent off mid-sentence: it is usually telling the caller the result.
          this.event("[system] The business has hung up.", true, undefined, false);
        }
      },
    });
  }

  /**
   * After an interruption, wait for the words that should follow. Each sign that the person is
   * still talking restarts the wait, so it can be short: a fixed wait had to outlast a long
   * sentence, which left fifteen seconds of dead air when the "interruption" was only a noise.
   */
  private followUpInterrupt(who: Party): void {
    clearTimeout(this.interruptTimer);
    this.interruptFrom = who;
    this.interruptTimer = setTimeout(() => {
      this.interruptFrom = undefined;
      if (!this.legs[who]) return;
      this.restoreCarry(who);
      if (this.replay?.who === who && !this.writing) return this.respeak(this.replay, `A noise on the ${who}'s line cut your line off as it began`);
      const heard = this.interruptHeard.trim();
      const rest = this.interruptRest;
      this.event(
        `[system] Something on the ${who}'s line cut you off ${heard ? `after "${heard}"` : "before any of your words were heard"}, and the ${who} has said nothing since, so it was probably a noise. ` +
          (rest ? `They have not heard: "${rest}" ` : "") +
          `Say the unheard part again now. If it asked them something, wait for their answer before acting on it.`,
        true,
        undefined,
        false,
      );
    }, this.opts.interruptGraceMs ?? 3000);
  }

  /**
   * Queue something the agent should know. `reply` false means: tell it, but wait for speech before answering.
   * `urgent` false means: answer it, but after the reply being written now, not instead of it.
   */
  private event(line: string, reply = true, waitMs?: number, urgent = true, from?: Party): void {
    if (this.ended) return;
    // Anything but the very words the early reply was prepared for makes that reply stale.
    // The same words tidied up (capitals, a full stop) are still the same words.
    if (this.spec && sameWords(line) !== sameWords(this.spec.line)) this.dropSpec();
    this.pending.push(line);
    if (!reply) return;
    if (!urgent && this.running) {
      this.wake = true;
      return;
    }
    // One person spoke while the agent is mid-sentence to the other. Cutting that sentence in half
    // helps nobody: the half already sent still plays, and the restart repeats or contradicts it.
    // Let the sentence finish, then stop and take the new input before writing anything more.
    if (from && this.running && this.currentTo && this.currentTo !== from && !this.abort?.signal.aborted) {
      this.wake = true;
      this.stopAtLineEnd = true;
      return;
    }
    // Someone spoke while the agent was mid-reply: stop and listen.
    this.wake = true;
    this.abort?.abort();
    clearTimeout(this.timer);
    this.notBefore = Date.now() + (waitMs ?? this.opts.settleMs ?? 0);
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
        // An event that cut a reply short lands here at once; its wait still applies.
        while (this.notBefore > Date.now() && !this.ended) await new Promise((r) => setTimeout(r, Math.min(50, this.notBefore - Date.now())));
        if (this.ended) break;
        this.wake = false;
        const input = this.pending.splice(0).join("\n");
        this.turnHeard = new Set((["caller", "business"] as Party[]).filter((p) => new RegExp(`^\\[${p}, `, "m").test(input)));
        this.lastBusinessSaidBye = /^\[business, [^\]]*\].*(bye|再見|拜拜|adiós)/im.test(input);
        this.lastCallerSaidBye = /^\[caller, [^\]]*\].*(bye|再見|拜拜|adiós)/im.test(input);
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
  private stopSilence(): void {
    clearTimeout(this.silenceTimer);
    this.silenceFor = undefined;
  }
  /** Whose answer the silence wait is for, while one is running. */
  private silenceFor?: Party;

  /** `spoken`: the line has just reported that our words finished playing, so the wait starts now. */
  private watchSilence(spokenChars = this.lastSpokenChars, spoken = false): void {
    this.stopSilence();
    const ms = this.opts.silenceMs;
    if (!ms || this.ended) return;
    const onBusiness = Boolean(this.legs.business || this.dialing);
    // With only the caller on the line, speak up only if the agent's last words went unanswered:
    // a short "yes" is the answer speech recognition most often misses.
    if (onBusiness ? this.nudges >= 3 : this.nudges >= 2 || !spokenChars) return;
    // What the caller still has to listen to, counting earlier replies that are queued up behind each other.
    // With the business holding while the caller decides, the one to prompt is the caller, and sooner.
    // "Last spoken to" is not enough: a word of reassurance to the caller is not a question, and treating it
    // as one had the agent asking the caller "are you there?" while the business sat unanswered for minutes.
    const onCaller = !onBusiness || (Boolean(this.asked.caller) && !this.asked.business && Boolean(this.legs.caller) && !this.dialing);
    const playback = spoken ? 0 : onCaller ? (this.legs.caller?.pendingMs?.() ?? 0) : Math.min(25_000, spokenChars * 240);
    this.silenceFor = onCaller ? "caller" : "business";
    this.silenceTimer = setTimeout(() => {
      this.silenceFor = undefined;
      if (this.running || this.ended) return;
      // Still talking: nobody can have answered yet. The wait starts over when the line says it has finished.
      if (onCaller && (this.legs.caller?.pendingMs?.() ?? 0) > 0) return this.watchSilence(spokenChars);
      this.nudges++;
      this.event(
        onBusiness && onCaller
          ? `[system] The caller has not answered what you last asked them (notice ${this.nudges} of 3), and the business is still holding. Ask the caller again in under ten words. Say nothing to the business.`
          : onBusiness
          ? `[system] ${this.dialing ? "The business has not picked up yet" : "The business has not said anything"} for a while (notice ${this.nudges} of 3). If you are waiting for them, ask if they are still there. Do not put the caller's questions to the business.`
          : `[system] The caller has not answered what you last said (notice ${this.nudges} of 2). They may have answered and not been heard. Ask whether they are still there, or ask your question again, in under ten words. Do not repeat any details or results.`,
        true,
        undefined,
        false,
      );
    }, (!onBusiness ? this.opts.callerSilenceMs ?? 8000 : onCaller ? (this.opts.callerSilenceMs ?? 8000) * 1.5 : ms) + playback);
  }
  private lastSpokenChars = 0;

  private async turn(): Promise<void> {
    this.lastSpokenChars = 0;
    this.turnSpokeTo = new Set();
    this.currentTo = undefined;
    this.stopAtLineEnd = false;
    this.stopped = false;
    this.lineState = {};
    this.turnAimedAt = new Set();
    this.stopSilence();
    const abort = new AbortController();
    this.abort = abort;
    let raw = "";
    const actions: Array<{ name: string; arg: string }> = [];
    const spoken: Partial<Record<Party, string>> = {};
    this.speaking = spoken;
    const parser = new DirectiveParser((d) => this.route(d, spoken, actions));
    this.writing = true;
    try {
      for await (const chunk of this.replySource(abort.signal)) {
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
    this.writing = false;
    // What the model was given and what it wrote, beside the raw phone messages (see RelayLeg).
    if (process.env.RELAY_DEBUG === "true") console.log(`MODEL ${Date.now()} ${JSON.stringify({ given: this.history.at(-1)?.content, wrote: raw })}`);
    for (const f of this.fixes.splice(0)) raw = keepHeard(raw, f.who, f.full, f.kept) ?? raw;
    if (raw.trim()) {
      this.history.push({ role: "assistant", content: raw.trim() });
      if (abort.signal.aborted) {
        this.pending.unshift(
          (this.stopped
            ? "[system] Your last reply was stopped after its last complete line, because someone spoke. Every complete line in it was spoken; nothing after that was. " +
              "Do not say those lines again. Read the new messages below first: they may change what should come next."
            : "[system] Your last reply was cut short by new input. The words you had already written were still spoken to whoever they were for, " +
              "unless a message says that person talked over you. Do not say them again: carry on from where you stopped, and only if it still needs saying.") +
            // An action left in the history looks done. It was not: actions run only when a reply finishes.
            (actions.length ? ` These actions in it were NOT carried out: ${actions.map((a) => `@do ${a.name} ${a.arg}`.trim()).join("; ")}. Write them again if they are still wanted.` : ""),
        );
      }
    }
    // Actions run after the words, so "calling now" is said before the line rings.
    if (!abort.signal.aborted) {
      for (const a of actions) {
        if (this.ended) break;
        await this.act(a.name, a.arg);
      }
    }
  }

  private route(d: Directive, spoken: Partial<Record<Party, string>>, actions: Array<{ name: string; arg: string }>): void {
    // Anything the model wrote after the point where the reply was stopped is not said or done.
    if (this.stopped) return;
    if (d.type === "action") {
      actions.push(d);
      return;
    }
    const leg = this.legs[d.to];
    if (!leg) return; // nobody on that line; the words are dropped
    // Until the caller's language is known, the greeting may be in several.
    const lang = d.to === "caller" ? this.callerLang : this.businessLang;
    // Decided once, when the line starts: a line already being spoken is not re-examined halfway.
    const checked = true;
    if (d.type === "say") {
      this.turnAimedAt.add(d.to);
      this.currentTo = d.to;
      const st = (this.lineState[d.to] ??= { buf: "", verdict: d.to === "business" || this.callerLangKnown ? "wait" : "ok" });
      if (st.verdict === "wrong") return;
      if (st.verdict === "wait") {
        st.buf += d.text;
        st.verdict = scriptVerdict(st.buf, lang, false);
        if (st.verdict !== "ok") return;
        d = { ...d, text: st.buf };
      }
    } else if (checked) {
      const st = this.lineState[d.to];
      delete this.lineState[d.to];
      if (st?.verdict === "wait") {
        st.verdict = scriptVerdict(st.buf, lang, true);
        if (st.verdict === "ok" && st.buf.trim()) {
          this.lineState[d.to] = { buf: "", verdict: "ok" };
          this.route({ type: "say", to: d.to, text: st.buf }, spoken, actions);
          delete this.lineState[d.to];
        }
      }
      if (st?.verdict === "wrong") {
        this.log("system", `held back a line meant for the ${d.to} because it was in the wrong language; nobody heard it`);
        this.event(`[system] Your line to the ${d.to} beginning "${st.buf.slice(0, 40)}" was NOT spoken: it was in the wrong language. The ${d.to} speaks ${lang}. Say it again in that language.`, true, undefined, false);
        return;
      }
    }
    if (d.type === "say") {
      // Turning from one person to the other leaves the first in silence unless they are told. The model
      // is asked to say so and often does not, so the first words to one line carry a word to the other.
      if (!this.turnSpokeTo.size) {
        const other: Party = d.to === "caller" ? "business" : "caller";
        // Nobody who has just said goodbye wants to be asked to hold.
        const due = d.to === "business" ? this.turnHeard.has("caller") && !this.lastCallerSaidBye : this.turnHeard.has("business") && !this.lastBusinessSaidBye;
        if (due && this.legs[other] && !this.dialing) this.aside(other);
      }
      if (!spoken[d.to]) this.startsIn[d.to] = leg.pendingMs?.() ?? 0;
      this.lastTo = d.to;
      this.currentTo = d.to;
      this.turnSpokeTo.add(d.to);
      spoken[d.to] = (spoken[d.to] ?? "") + d.text;
      this.lastSpokenChars += d.text.length;
      // Numerals are read one at a time when they stand apart: "206" alone can come out as "two hundred and six".
      leg.say(d.text.replace(/\d/g, "$& "), d.to === "caller" ? this.callerLang : this.businessLang);
    } else {
      leg.endUtterance();
      this.log(
        d.to === "caller" ? "agent->caller" : "agent->business",
        (spoken[d.to] ?? "").trim(),
        d.to === "caller" ? this.callerLang : this.businessLang,
        this.startsIn[d.to],
        this.cutNext[d.to],
      );
      delete this.cutNext[d.to];
      const said = (spoken[d.to] ?? "").trim();
      const now = Date.now();
      this.sent[d.to] = this.sent[d.to].filter((s) => s.startsAt > now - 60_000);
      if (said) {
        const startsAt = now + (this.startsIn[d.to] ?? 0);
        this.sent[d.to].push({ text: said, startsAt, endsAt: startsAt + sayMs(said) });
        this.lastSaid[d.to] = said;
        this.asked[d.to] = /[?？]\s*$/.test(said);
        if (d.to === "caller") this.keepCallerCompany(startsAt + sayMs(said) - now);
        const given = d.to === "business" ? numbersIn(said) : [];
        if (this.callerNumber && given.length && !given.includes(this.callerNumber)) {
          this.event(`[system] Number check: you just told the business ${given.join(", ")}, but the caller's number is ${this.callerNumber}. If that was meant to be the caller's number, correct it now, digit by digit.`, true, undefined, false);
        }
      }
      spoken[d.to] = "";
      this.currentTo = undefined;
      if (this.stopAtLineEnd) {
        this.stopped = true;
        this.abort?.abort();
      }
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
        } else if (this.dialing) {
          // Still ringing: stop it, or it would connect later to an assistant that thinks it hung up.
          this.dialing = false;
          this.opts.dialer.cancel?.(this.id);
          this.status("business_ended");
        }
        return;
      case "end": {
        // The model sometimes ends the call on the caller's goodbye without returning it.
        const leg = this.legs.caller;
        if (leg && !GOODBYE.test(this.lastSaid.caller ?? "")) {
          const lang = this.callerLang;
          const text = lang.startsWith("zh") ? "謝謝您，再見。" : lang.startsWith("es") ? "Gracias, adiós." : "Thank you, goodbye.";
          leg.endUtterance();
          leg.say(text, lang);
          leg.endUtterance();
          this.log("agent->caller", text, lang);
        }
        return this.finish("agent ended the call");
      }
      default:
        return;
    }
  }

  /** What the model is shown for something a person said. */
  private heardLine(who: Party, code: string, said: string): string {
    // Cut in two by a reply they never heard: to them it was one sentence, and so it is to the model.
    const text = this.carry[who] ? `${this.carry[who]} ${said}` : said;
    // A phone number is the one thing a model reliably garbles, and the one thing nobody can guess back.
    const numbers = numbersIn(text);
    let note = "";
    if (who === "business" && this.callerNumber && numbers.length && !numbers.includes(this.callerNumber)) {
      note = `\n[system] Number check: the business just said ${numbers.join(", ")}. The caller's number is ${this.callerNumber}. If they were reading the caller's number back, it is wrong: do not confirm it, give the right one again digit by digit.`;
    }
    return `[${who}, ${code}] ${text}${note}`;
  }

  /** Make the model's own record of a reply match what `who` heard of it. */
  private correctRecord(who: Party, full: string, kept: string): void {
    for (let i = this.history.length - 1; i >= 0 && i >= this.history.length - 4; i--) {
      const m = this.history[i]!;
      if (m.role !== "assistant") continue;
      const next = keepHeard(m.content, who, full, kept);
      if (next === undefined) continue;
      if (next) {
        m.content = next;
        return;
      }
      // Nothing left of that reply: it never happened, and what was heard before and after it is one message.
      this.history.splice(i, 1);
      const before = this.history[i - 1];
      const after = this.history[i];
      if (before?.role === "user" && after?.role === "user") {
        before.content += "\n" + after.content;
        this.history.splice(i, 1);
      }
      return;
    }
    // Not recorded yet: the reply is still being written.
    if (this.writing) this.fixes.push({ who, full, kept });
  }

  /** Take `who`'s last words back out of the record, to be joined with what they say next. */
  private pullCarry(who: Party): void {
    if (!this.unheardAll[who] || this.writing || this.running) return;
    const tail = this.history.at(-1);
    if (tail?.role !== "user") return;
    const lines = tail.content.split("\n");
    const m = /^\[(caller|business), [^\]]+\] (.*)$/.exec(lines.at(-1) ?? "");
    if (!m || m[1] !== who) return;
    lines.pop();
    this.carry[who] = `${this.carry[who] ?? ""} ${m[2]}`.trim();
    if (lines.length) tail.content = lines.join("\n");
    else this.history.pop();
  }

  /** Nothing followed after all: their earlier words go back as they were. */
  private restoreCarry(who: Party): void {
    this.unheardAll[who] = false;
    const text = this.carry[who];
    if (!text) return;
    delete this.carry[who];
    this.pending.push(`[${who}, ${who === "caller" ? this.callerLang : this.businessLang}] ${text}`);
  }

  private dropSpec(): void {
    this.spec?.abort.abort();
    this.spec = undefined;
  }

  /** The prepared reply, if it was prepared for exactly the input the turn now has; otherwise a fresh one. */
  private replySource(signal: AbortSignal): AsyncIterable<string> {
    const spec = this.spec;
    this.spec = undefined;
    if (!spec || spec.abort.signal.aborted || sameWords(spec.content) !== sameWords(this.history.at(-1)?.content ?? "")) {
      spec?.abort.abort();
      return this.opts.llm.stream(this.opts.system, this.history, signal);
    }
    earlyReplies.used++;
    signal.addEventListener("abort", () => spec.abort.abort());
    return (async function* () {
      for (let i = 0; ; ) {
        while (i < spec.chunks.length) yield spec.chunks[i++]!;
        if (spec.done) {
          if (spec.error && !spec.abort.signal.aborted) throw spec.error;
          return;
        }
        await new Promise<void>((r) => (spec.wake = r));
      }
    })();
  }

  private lastBusinessSaidBye = false;
  private lastCallerSaidBye = false;

  /** Say a cut-off line again exactly as it was, and tell the model that this has been done. */
  private respeak(replay: NonNullable<InterpreterSession["replay"]>, why: string): void {
    this.replay = undefined;
    const { who, text, note } = replay;
    const leg = this.legs[who];
    if (!leg || this.ended) return;
    const lang = who === "caller" ? this.callerLang : this.businessLang;
    this.restoreCarry(who);
    leg.endUtterance();
    leg.say(text.replace(/\d/g, "$& "), lang);
    leg.endUtterance();
    this.log(who === "caller" ? "agent->caller" : "agent->business", text, lang);
    const now = Date.now();
    this.sent[who].push({ text, startsAt: now, endsAt: now + sayMs(text) });
    this.lastSaid[who] = text;
    this.asked[who] = /[?？]\s*$/.test(text);
    if (who === "caller") this.keepCallerCompany(sayMs(text));
    // The earlier note asked the model to repeat the line itself; that is no longer wanted.
    this.pending = this.pending.filter((p) => p !== note);
    this.pending.push(`[system] ${why}, so it was said again in full for you: "${text}". They have now heard it. Do not repeat it.`);
    if (!this.running) this.watchSilence(text.length);
  }

  /**
   * The caller hears nothing of the conversation with the business. Half a minute of that sounds like
   * a dropped call, so every so often they get a word. The count is small: it is reassurance, not a report.
   */
  private keepCallerCompany(afterMs = 0): void {
    clearTimeout(this.keepAliveTimer);
    const every = this.opts.callerKeepAliveMs;
    if (!every || this.ended) return;
    this.keepAliveTimer = setTimeout(() => {
      const leg = this.legs.caller;
      if (!leg || this.ended) return;
      // Only while the business has the agent's attention, and not while the caller owes an answer.
      if (!this.legs.business || this.asked.caller || this.keepAlives >= 4 || this.lastBusinessSaidBye || this.lastCallerSaidBye) return this.keepCallerCompany();
      // A reply is being written and may well be for the caller: look again in a moment rather than talk over it.
      // The business is mid-answer, or has just finished: news is seconds away, and "still talking with them"
      // would only delay it.
      if (this.running || Date.now() - (this.lastSoundAt.business ?? 0) < 4000) return this.keepCallerCompany(3000 - every);
      this.keepAlives++;
      const lang = this.callerLang;
      const text = lang.startsWith("zh") ? "我還在跟對方通話，請再稍等一下。" : lang.startsWith("es") ? "Sigo hablando con ellos, un momento más, por favor." : "I'm still talking with them, one more moment please.";
      leg.say(text, lang);
      leg.endUtterance();
      this.log("agent->caller", text, lang);
      this.pending.push(`[system] The caller was told "${text}" for you while you were busy with the business.`);
      this.keepCallerCompany(sayMs(text));
    }, afterMs + every);
  }

  /** A word to the line that is about to be left waiting. */
  private aside(to: Party): void {
    const leg = this.legs[to];
    if (!leg) return;
    const lang = to === "caller" ? this.callerLang : this.businessLang;
    const text = HOLD_LINE[to][lang.startsWith("zh") ? "zh" : lang.startsWith("es") ? "es" : "en"];
    leg.endUtterance();
    leg.say(text, lang);
    leg.endUtterance();
    this.log(to === "caller" ? "agent->caller" : "agent->business", text, lang);
    this.lastSaid[to] = text;
    if (to === "caller") this.keepCallerCompany(sayMs(text));
    this.pending.push(`[system] The ${to} was told "${text}" for you, so they know to wait. Do not say it again.`);
  }

  private fallbackApology(): void {
    const leg = this.legs.caller;
    if (!leg) return;
    // Close whatever was half said, so the apology is its own sentence in the caller's language.
    leg.endUtterance();
    const lang = this.callerLang;
    const text = lang.startsWith("zh")
      ? "不好意思，剛剛出了點問題，可以再說一次嗎？"
      : lang.startsWith("es")
        ? "Perdone, tuve un problema. ¿Me lo repite?"
        : "Sorry, I had a problem for a moment. Could you say that again?";
    leg.say(text, lang);
    leg.endUtterance();
    this.log("agent->caller", text, lang);
    this.lastTo = "caller";
    this.lastSpokenChars += text.length;
  }

  /** Stop everything and hang up both lines. */
  finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.stopSilence();
    clearTimeout(this.interruptTimer);
    clearTimeout(this.keepAliveTimer);
    this.dropSpec();
    this.abort?.abort();
    // A call still ringing would be answered by nobody.
    if (this.dialing) this.opts.dialer.cancel?.(this.id);
    this.dialing = false;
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

  private log(who: TranscriptEntry["who"], text: string, lang?: string, delayMs = 0, cut?: string): void {
    if (text) {
      this.opts.onTranscript?.({
        at: Date.now(),
        who,
        text,
        ...(lang ? { lang } : {}),
        ...(delayMs > 0 ? { delayMs: Math.round(delayMs) } : {}),
        ...(cut !== undefined ? { cut } : {}),
      });
    }
  }

  private status(state: SessionStatus["state"]): void {
    const b = this.business;
    this.opts.onStatus?.({ state, ...(b ? { business: { id: b.id, name: b.name } } : {}) });
  }
}
