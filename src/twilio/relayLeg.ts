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

/** A phone call carried by a ConversationRelay WebSocket. */
export class RelayLeg implements CallLeg {
  private handlers?: LegHandlers;
  /** The last piece of the current utterance is held back so it can be marked `last`. */
  private held?: { token: string; lang?: string };
  private first = true;
  private partial = "";
  private closed = false;

  constructor(
    readonly party: Party,
    private readonly ws: WebSocket,
  ) {
    ws.on("close", () => this.close("call ended"));
    ws.on("error", () => this.close("connection error"));
  }

  attach(h: LegHandlers) {
    this.handlers = h;
  }

  /** Feed a message from Twilio. `setup` is handled by the server before the leg exists. */
  receive(msg: RelayInbound) {
    switch (msg.type) {
      case "prompt":
        // Speech arrives in pieces unless it is the end of the person's turn.
        this.partial += msg.voicePrompt;
        if (msg.last !== false) {
          const text = this.partial.trim();
          this.partial = "";
          if (text) this.handlers?.onPrompt(text, msg.lang);
        }
        return;
      case "interrupt":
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

  say(text: string, lang?: string) {
    this.flushHeld(false);
    this.held = { token: text, lang: this.first ? lang : undefined };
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
    this.send({ type: "text", token, last, ...(lang ? { lang } : {}) });
  }

  sendDigits(digits: string) {
    this.send({ type: "sendDigits", digits });
  }

  hangup() {
    if (this.closed) return;
    // Let the last words play out before the line drops.
    this.send({ type: "end" });
    this.closed = true;
  }

  private send(msg: object) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.handlers?.onClosed(reason);
  }
}
