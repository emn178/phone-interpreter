import Anthropic from "@anthropic-ai/sdk";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** A streaming chat model. Kept as an interface so tests can script replies. */
export interface Llm {
  stream(system: string, messages: ChatMessage[], signal?: AbortSignal): AsyncIterable<string>;
}

export class ClaudeLlm implements Llm {
  private readonly client = new Anthropic();

  constructor(private readonly model = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5") {}

  async *stream(system: string, messages: ChatMessage[], signal?: AbortSignal): AsyncIterable<string> {
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: 1024,
        // A caller is waiting in silence: skip thinking and keep effort low so
        // the first words arrive as fast as possible.
        thinking: { type: "disabled" },
        output_config: { effort: "low" },
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages,
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield event.delta.text;
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      throw new Error(`model declined to answer (${final.stop_details?.category ?? "no category"})`);
    }
  }
}
