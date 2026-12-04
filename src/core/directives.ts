/**
 * The agent speaks to two people at once, so its output is a small line protocol
 * instead of plain text:
 *
 *   @caller <words spoken to the person who called us>
 *   @business <words spoken to the business we dialed>
 *   @do <action> [argument]
 *
 * This parser consumes the model's token stream and emits speech chunks as soon
 * as the target of a line is known, so text-to-speech can start before the
 * sentence is finished.
 */
export type Party = "caller" | "business";

export type Directive =
  | { type: "say"; to: Party; text: string }
  | { type: "sayEnd"; to: Party }
  | { type: "action"; name: string; arg: string };

const PARTIES: readonly string[] = ["caller", "business"];

export class DirectiveParser {
  /** Text of the current line that has not been classified yet. */
  private head = "";
  private mode: "head" | "say" | "action" | "skip" = "head";
  private target: Party = "caller";
  private actionLine = "";
  private spoke = false;

  constructor(private readonly emit: (d: Directive) => void) {}

  push(chunk: string): void {
    for (const ch of chunk) this.char(ch);
    this.flushSpeech();
  }

  /** Call once when the model's reply is complete. */
  end(): void {
    this.newline();
  }

  private pendingSpeech = "";

  private flushSpeech(): void {
    if (this.pendingSpeech) {
      this.emit({ type: "say", to: this.target, text: this.pendingSpeech });
      this.pendingSpeech = "";
    }
  }

  private char(ch: string): void {
    if (ch === "\r") return;
    if (ch === "\n") return this.newline();
    switch (this.mode) {
      case "head":
        this.head += ch;
        this.classify();
        return;
      case "say":
        // Drop the spaces between the tag and the first word.
        if (!this.spoke && ch === " ") return;
        this.spoke = true;
        this.pendingSpeech += ch;
        return;
      case "action":
        this.actionLine += ch;
        return;
      case "skip":
        return;
    }
  }

  private classify(): void {
    const h = this.head;
    if (!h.startsWith("@")) {
      // Untagged text is never spoken: we cannot know who it was meant for.
      if (h.trim() !== "") this.mode = "skip";
      return;
    }
    const m = /^@([a-z_]+)(\s)/.exec(h);
    if (!m) {
      if (!/^@[a-z_]*$/.test(h)) this.mode = "skip";
      return;
    }
    const tag = m[1]!;
    if (PARTIES.includes(tag)) {
      this.flushSpeech();
      this.target = tag as Party;
      this.mode = "say";
      this.spoke = false;
    } else if (tag === "do") {
      this.mode = "action";
      this.actionLine = "";
    } else {
      this.mode = "skip";
    }
  }

  private newline(): void {
    if (this.mode === "say") {
      this.flushSpeech();
      if (this.spoke) this.emit({ type: "sayEnd", to: this.target });
    } else if (this.mode === "action" || (this.mode === "head" && /^@do$/.test(this.head))) {
      const [name = "", ...rest] = this.actionLine.trim().split(/\s+/);
      if (name) this.emit({ type: "action", name, arg: rest.join(" ") });
    }
    this.head = "";
    this.actionLine = "";
    this.mode = "head";
    this.spoke = false;
  }
}
