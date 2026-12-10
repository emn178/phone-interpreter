import type { Party } from "./directives.ts";
import type { CallLeg, LegHandlers } from "./leg.ts";
import type { Llm } from "./llm.ts";
import { SoloAgent } from "./solo.ts";

/**
 * A caller played by a model, in text: what the assistant says to it is its input and
 * its answer comes back as if spoken. It stands in for the customer when a visitor to
 * the web page plays the restaurant, so no second phone call is needed.
 */
export class SimulatedCaller implements CallLeg {
  readonly party: Party = "caller";
  private handlers?: LegHandlers;
  private current = "";
  private inbox: string[] = [];
  private busy = false;
  private closed = false;
  private turns = 0;
  private readonly agent: SoloAgent;

  constructor(
    llm: Llm,
    system: string,
    private readonly language: string,
    /**
     * Pause before answering, in ms per character heard (plus a beat, up to a few seconds). A reply that
     * lands at once arrives while the assistant is still talking to the business, and nobody watching can follow it.
     */
    private readonly msPerChar = 40,
    private readonly maxTurns = 40,
  ) {
    this.agent = new SoloAgent(llm, system);
  }

  attach(h: LegHandlers) {
    this.handlers = h;
  }
  say(text: string) {
    this.current += text;
  }
  endUtterance() {
    const heard = this.current.trim();
    this.current = "";
    if (heard) this.inbox.push(heard);
    void this.answer();
  }
  sendDigits() {}
  hangup() {
    this.closed = true;
  }

  private async answer(): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    // Reading and composing takes a few seconds; tell the session someone is there, as a phone line would.
    const composing = setInterval(() => this.handlers?.onSpeaking?.(), 2000);
    try {
      while (this.inbox.length && !this.closed) {
        const waiting = this.inbox.join(" ").length;
        await new Promise((r) => setTimeout(r, this.msPerChar ? Math.min(3500, 500 + waiting * this.msPerChar) : 0));
        // Whatever else the assistant said in the meantime is answered together.
        const heard = this.inbox.splice(0).join(" ");
        if (++this.turns > this.maxTurns) return this.leave("turn limit");
        const raw = await this.agent.replyText(heard);
        if (this.closed) return;
        // The visitor writes this customer's brief, so its words are untrusted: kept to one line with no
        // square brackets, they cannot pass for a "[system]" or "[business]" line in what the assistant reads.
        const text = raw
          .replace(/\[hangup\]|\[silent\]/g, "")
          .replace(/\s+/g, " ")
          .replace(/[\[\]]/g, "")
          .trim()
          .slice(0, 600);
        if (text) this.handlers?.onPrompt(text, this.language);
        if (raw.includes("[hangup]")) return this.leave("hung up");
      }
    } catch (err) {
      this.leave(`simulated customer failed: ${(err as Error).message}`);
    } finally {
      clearInterval(composing);
      this.busy = false;
    }
  }

  private leave(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.handlers?.onClosed(reason);
  }
}
