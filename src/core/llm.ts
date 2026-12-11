import Anthropic from "@anthropic-ai/sdk";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** A streaming chat model. Kept as an interface so tests can script replies. */
export interface Llm {
  stream(system: string, messages: ChatMessage[], signal?: AbortSignal): AsyncIterable<string>;
}

/**
 * How each model is told not to think before speaking. The setting is not the same across models:
 * Haiku takes "disabled", Sonnet 5.5 rejects that and takes "between_tools", and Opus 5.5 cannot
 * turn thinking off at all, so it only gets the low effort set below.
 */
function thinkingOff(model: string): { thinking?: { type: "disabled" } } {
  if (model.startsWith("claude-sonnet-5-5")) return { thinking: { type: "between_tools" } } as never;
  if (model.startsWith("claude-opus-5-5") || model.startsWith("claude-fable")) return {};
  return { thinking: { type: "disabled" } };
}

export class ClaudeLlm implements Llm {
  private readonly client = new Anthropic();

  constructor(private readonly model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5") {}

  async *stream(system: string, messages: ChatMessage[], signal?: AbortSignal): AsyncIterable<string> {
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: 1024,
        // A caller is waiting in silence: skip thinking and keep effort low so
        // the first words arrive as fast as possible.
        ...thinkingOff(this.model),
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
