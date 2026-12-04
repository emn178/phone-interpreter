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
}

/** TwiML that connects a call to our ConversationRelay WebSocket. */
export function relayTwiml(o: RelayTwimlOptions): string {
  const multi = o.transcriptionLanguage === "multi";
  const attrs: Record<string, string> = {
    url: o.wsUrl,
    ttsLanguage: o.ttsLanguages[0] ?? "en-US",
    transcriptionLanguage: o.transcriptionLanguage,
    interruptible: "speech",
    dtmfDetection: String(o.dtmf ?? false),
    // Automatic language detection only works with this pair of providers.
    ...(multi ? { ttsProvider: "ElevenLabs", transcriptionProvider: "Deepgram" } : {}),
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
