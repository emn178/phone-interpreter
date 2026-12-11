import type { Party } from "./directives.ts";

/** What a call leg reports back to the session. */
export interface LegHandlers {
  /** The person finished saying something. `lang` is a BCP-47 tag when known. */
  onPrompt(text: string, lang?: string): void;
  /** The person is talking right now; their words will follow in `onPrompt` once they pause. */
  onSpeaking?(): void;
  /**
   * The person has paused, briefly, after saying this. It is probably their whole turn, but not yet
   * certainly: `onPrompt` follows with the same words if they stay quiet, `onSpeaking` if they go on.
   */
  onPreview?(text: string, lang?: string): void;
  /** The person talked over the agent; `heard` is what was spoken before that. */
  onInterrupt(heard: string): void;
  /** The line reports that everything handed over so far has now been played to the person. */
  onSpoken?(): void;
  /** The person pressed a key. */
  onDigit(digit: string): void;
  /** The call ended (hang-up or failure). */
  onClosed(reason: string): void;
}

/** One phone call the agent is on. Implemented by the Twilio relay and by the simulator. */
export interface CallLeg {
  readonly party: Party;
  attach(handlers: LegHandlers): void;
  /** Speak a piece of an utterance. Pieces arrive in order as the model streams. */
  say(text: string, lang?: string): void;
  /** The current utterance is complete. */
  endUtterance(): void;
  /** Press keys on the line, for phone menus. */
  sendDigits(digits: string): void;
  hangup(): void;
  /**
   * How long until the words already handed over have finished playing. An estimate, corrected by the
   * line's own report where it gives one: never zero while it says it is still speaking, zero once it says it stopped.
   * Absent on a line with no audio.
   */
  pendingMs?(): number;
}

export interface DirectoryEntry {
  id: string;
  name: string;
  description: string;
  /** BCP-47 tag of the language this business speaks on the phone. */
  language: string;
  /** What the agent must know from the caller before it dials. */
  collect: string[];
  /** E.164 number. Left out of the model's view; the model only picks an id. */
  number: string;
}

/** Places the outbound call to a business. */
export interface Dialer {
  dial(entry: DirectoryEntry, sessionId: string): Promise<void>;
  /** Stop a call that is still ringing. */
  cancel?(sessionId: string): void;
}

/**
 * How long a line takes to say, by estimate. Measured on Twilio's Mandarin voice from five interruptions
 * that report both the words played and the time: 255 ms a character and about 220 ms at each punctuation
 * mark. The old figure counted no pauses and read a digit as fast as a letter, so a sentence carrying a
 * phone number was thought to end three seconds before it did, and "are you still there?" came on its heels.
 * Digits are an estimate (no measurement yet); they are spoken one at a time.
 */
export function speakingMs(text: string): number {
  let ms = 0;
  for (const c of text) {
    if (/[\u3400-\u9fff]/.test(c)) ms += 255;
    else if (/\d/.test(c)) ms += 330;
    else if (/[，。？！、；：,.?!;:]/.test(c)) ms += 220;
    else if (!/\s/.test(c)) ms += 65;
  }
  return ms;
}
