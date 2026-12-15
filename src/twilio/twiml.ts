const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface RelayTwimlOptions {
  wsUrl: string;
  /** Sent to the WebSocket in the setup message. */
  params: Record<string, string>;
  /** Speech recognition language, or "multi" for automatic detection. */
  transcriptionLanguage: string;
  /** Languages the agent may speak on this line. The first is the default. */
  ttsLanguages: string[];
  dtmf?: boolean;
  /** Silence, in ms, that counts as the end of the person's turn (600-5000). Twilio's default is about 3 seconds. */
  speechTimeoutMs?: number;
  /** Whether the person on the line can cut the agent off. Defaults to yes. */
  interruptible?: boolean;
  /**
   * How easily speech on the line stops the agent: "high" (Twilio's default), "medium" or "low".
   * A browser call on loudspeakers can hear the agent itself and cut it off at the first word.
   */
  interruptSensitivity?: string;
  /** Words the speech recogniser should expect, such as business names. */
  hints?: string[];
  /** Overrides the voice for a single-language line. */
  voice?: string;
  /** Ask Twilio to report when the agent starts and stops speaking on this line (see RELAY_EVENTS). */
  reports?: boolean;
}

/**
 * Voices for languages where the default is wrong. With no voice set, Twilio reads
 * Mandarin with an English ElevenLabs voice, which sounds like a foreign accent.
 */
const NATIVE_VOICES: Record<string, { ttsProvider: string; voice: string }> = {
  "zh-TW": { ttsProvider: "Google", voice: "cmn-TW-Wavenet-A" },
};

/** TwiML that connects a call to our ConversationRelay WebSocket. */
export function relayTwiml(o: RelayTwimlOptions): string {
  const multi = o.transcriptionLanguage === "multi";
  const native = !multi && o.ttsLanguages.length === 1 ? NATIVE_VOICES[o.ttsLanguages[0]!] : undefined;
  const voice = native ? { ...native, voice: o.voice ?? native.voice } : undefined;
  const attrs: Record<string, string> = {
    url: o.wsUrl,
    ttsLanguage: o.ttsLanguages[0] ?? "en-US",
    transcriptionLanguage: o.transcriptionLanguage,
    interruptible: o.interruptible === false ? "none" : "any",
    // Without this, what a person says while the agent is talking is thrown away,
    // so a "yes" spoken over a long sentence never arrives.
    reportInputDuringAgentSpeech: "any",
    dtmfDetection: String(o.dtmf ?? false),
    // Automatic language detection only works with this pair of providers.
    ...(multi ? { ttsProvider: "ElevenLabs", transcriptionProvider: "Deepgram" } : {}),
    ...(voice ?? {}),
    ...(o.speechTimeoutMs ? { speechTimeout: String(o.speechTimeoutMs) } : {}),
    // Needed to end turns ourselves and to keep the last words before a hang-up (see RelayLeg).
    partialPrompts: "true",
    ...(o.interruptSensitivity ? { interruptSensitivity: o.interruptSensitivity } : {}),
    ...(o.hints?.length ? { hints: o.hints.join(",") } : {}),
    // Twilio reports when the agent starts and stops speaking ("speaker-events") and which words were
    // played ("tokens-played"). RelayLeg starts the wait for an answer from the first; the second is logged.
    // Only on the caller's line, where that wait is counted. On 2026-12-15 three of eight Mandarin
    // restaurant-side lines with reports on delivered what they heard 20 to 30 seconds late, or lost a
    // sentence; none of three without them did. Too few calls to be sure, but those lines gain little from it.
    ...(o.reports && process.env.RELAY_EVENTS ? { events: process.env.RELAY_EVENTS } : {}),
  };
  const attrText = Object.entries(attrs)
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(" ");
  const languages = o.ttsLanguages.map((code) => `<Language code="${esc(code)}" />`).join("");
  const params = Object.entries(o.params)
    .map(([k, v]) => `<Parameter name="${esc(k)}" value="${esc(v)}" />`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${attrText}>${languages}${params}</ConversationRelay></Connect></Response>`;
}
