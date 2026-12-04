import type { ChatMessage, Llm } from "./llm.ts";

/** A plain one-line conversation partner: the demo clinic, or a simulated caller. */
export class SoloAgent {
  private history: ChatMessage[] = [];

  constructor(
    private readonly llm: Llm,
    private readonly system: string,
  ) {}

  /** Streams the reply to what was just heard. `[hangup]` and `[silent]` markers are for the caller of this method. */
  async *reply(heard: string, signal?: AbortSignal): AsyncIterable<string> {
    const last = this.history[this.history.length - 1];
    if (last?.role === "user") last.content += "\n" + heard;
    else this.history.push({ role: "user", content: heard });
    let text = "";
    for await (const chunk of this.llm.stream(this.system, this.history, signal)) {
      text += chunk;
      yield chunk;
    }
    if (text.trim()) this.history.push({ role: "assistant", content: text.trim() });
  }

  async replyText(heard: string): Promise<string> {
    let text = "";
    for await (const chunk of this.reply(heard)) text += chunk;
    return text.trim();
  }
}
