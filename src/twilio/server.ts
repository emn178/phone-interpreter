/**
 * HTTP + WebSocket server that Twilio talks to.
 *
 *   POST /twiml/inbound    a caller dialed the interpreter number
 *   WS   /ws/relay         ConversationRelay for the caller line and the outbound business line
 *   POST /twiml/demo/:id   someone dialed a demo business number
 *   WS   /ws/demo/:id      ConversationRelay for that demo business's front desk
 *   GET  /                 web page with a call button (no phone needed)
 *   GET  /token            short-lived token for that page's browser call
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyRequest } from "fastify";
import twilio from "twilio";
import { directory } from "../core/directory.ts";
import type { Dialer } from "../core/leg.ts";
import { ClaudeLlm } from "../core/llm.ts";
import { businessPrompt, interpreterPrompt } from "../core/prompts.ts";
import { InterpreterSession } from "../core/session.ts";
import { SoloAgent } from "../core/solo.ts";
import { UsageLimits } from "./limits.ts";
import { RelayLeg, type RelayInbound } from "./relayLeg.ts";
import { relayTwiml } from "./twiml.ts";

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
};

const baseUrl = env("PUBLIC_BASE_URL").replace(/\/$/, "");
const wsBase = baseUrl.replace(/^http/, "ws");
const authToken = env("TWILIO_AUTH_TOKEN");
const interpreterNumber = env("TWILIO_INTERPRETER_NUMBER");
const client = twilio(env("TWILIO_ACCOUNT_SID"), authToken);
const llm = new ClaudeLlm();
const dir = directory();
const limits = new UsageLimits();
const sessions = new Map<string, InterpreterSession>();

mkdirSync("logs", { recursive: true });

/** Twilio signs every request with the account's auth token; reject anything else. */
function fromTwilio(req: FastifyRequest, url: string, params: Record<string, string> = {}): boolean {
  const signature = req.headers["x-twilio-signature"];
  return typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
}

const callerLanguages = (process.env.CALLER_TTS_LANGUAGES ?? "en-US").split(",").map((s) => s.trim());
/** Languages a caller can pick up front. Automatic detection does not cover all of them (Mandarin, for one). */
const pickable = new Set(["en-US", "es-US", "zh-TW"]);
const callerRelay = (params: Record<string, string>, language?: string) =>
  language
    ? fixedRelay("/ws/relay", language, { ...params, language })
    : relayTwiml({
        speechTimeoutMs,
        wsUrl: `${wsBase}/ws/relay`,
        params,
        transcriptionLanguage: process.env.CALLER_TRANSCRIPTION_LANGUAGE ?? "multi",
        ttsLanguages: callerLanguages,
      });

/** Test aid: keep audio of both lines in the Twilio console. Off unless RECORD_CALLS=true. */
const recordCalls = process.env.RECORD_CALLS === "true";
function record(callSid: string) {
  if (!recordCalls) return;
  client.calls(callSid).recordings.create({ recordingChannels: "dual" }).catch((e: Error) => console.error(`recording failed: ${e.message}`));
}

/**
 * Optional: silence, in ms, that ends someone's turn. Setting 900 made no measurable
 * difference to the reply delay on recordings, so it is left at Twilio's default.
 */
const speechTimeoutMs = process.env.SPEECH_TIMEOUT_MS ? Number(process.env.SPEECH_TIMEOUT_MS) : undefined;

/**
 * A business often says several sentences in a row, with a breath between them. Answering
 * after the first one talks over the rest, so that line gets a longer pause than the caller's.
 */
const businessPauseMs = Number(process.env.BUSINESS_PAUSE_MS ?? 1600);

/** A line where one known language is spoken: the business side of a call, or a demo business. */
const fixedRelay = (path: string, language: string, params: Record<string, string>, dtmf = false, voice?: string, interruptible = true) =>
  relayTwiml({
    interruptible,
    speechTimeoutMs,
    wsUrl: `${wsBase}${path}`,
    params,
    transcriptionLanguage: language,
    ttsLanguages: [language],
    dtmf,
    voice,
    // Names the recogniser would otherwise mishear.
    // Chinese names only: English words in the hints showed up as stray "Moon" in Mandarin transcripts.
    // Business names, plus the one-word answers that get dropped most often.
    hints: language.startsWith("zh")
      ? [...dir.flatMap((e) => e.name.match(/[\u3400-\u9fff]+/g) ?? []), "好", "好的", "對", "是", "可以", "沒錯", "不對", "不是", "不用"]
      : [],
  });

const dialer: Dialer = {
  async dial(entry, sessionId) {
    if (!entry.number) throw new Error("no number configured for this business");
    await client.calls.create({
      to: entry.number,
      from: interpreterNumber,
      twiml: fixedRelay("/ws/relay", entry.language, { role: "business", sessionId, language: entry.language }, true),
      timeLimit: limits.maxSessionMinutes * 60,
      statusCallback: `${baseUrl}/status/${sessionId}`,
      statusCallbackEvent: ["completed"],
    });
  },
};

const app = Fastify({ logger: { level: "warn" } });
await app.register(formbody);
await app.register(websocket);

app.get("/health", async () => ({ ok: true, sessions: sessions.size, phone: interpreterNumber }));

app.post("/twiml/inbound", async (req, reply) => {
  if (!fromTwilio(req, `${baseUrl}/twiml/inbound`, req.body as Record<string, string>)) return reply.code(403).send();
  reply.type("text/xml");
  if (!limits.allow()) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, this demo line is busy right now. Please try again later.</Say><Hangup/></Response>`;
  }
  // The web page sends the language its visitor picked; a phone caller sends none.
  const lang = (req.body as Record<string, string>).lang;
  return callerRelay({ role: "caller", sessionId: randomUUID() }, lang && pickable.has(lang) ? lang : undefined);
});

app.post<{ Params: { id: string } }>("/twiml/demo/:id", async (req, reply) => {
  const entry = dir.find((e) => e.id === req.params.id);
  if (!entry) return reply.code(404).send();
  if (!fromTwilio(req, `${baseUrl}/twiml/demo/${entry.id}`, req.body as Record<string, string>)) return reply.code(403).send();
  reply.type("text/xml");
  // A different voice from the assistant, so the two are easy to tell apart on the line.
  return fixedRelay(`/ws/demo/${entry.id}`, entry.language, { role: "demo" }, false, entry.language === "zh-TW" ? "cmn-TW-Wavenet-B" : undefined, false);
});

// --- Web entrance: the same assistant, reached from a browser instead of a phone number. ---

const webCall = {
  apiKey: process.env.TWILIO_API_KEY_SID,
  apiSecret: process.env.TWILIO_API_KEY_SECRET,
  appSid: process.env.TWILIO_TWIML_APP_SID,
};
const page = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
const voiceSdk = readFileSync(new URL("../../node_modules/@twilio/voice-sdk/dist/twilio.min.js", import.meta.url), "utf8");

app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(page));
app.get("/voice-sdk.js", async (_req, reply) => reply.type("text/javascript").send(voiceSdk));

/** The browser call goes to the TwiML App, whose voice URL is /twiml/inbound: same path as a phone call. */
app.get("/token", async (_req, reply) => {
  const { apiKey, apiSecret, appSid } = webCall;
  if (!apiKey || !apiSecret || !appSid) return reply.code(503).send({ error: "Web calling is not set up on this server." });
  if (!limits.allow()) return reply.code(429).send({ error: "The demo line is busy right now. Please try again later." });
  const token = new twilio.jwt.AccessToken(env("TWILIO_ACCOUNT_SID"), apiKey, apiSecret, {
    identity: `web-${randomUUID().slice(0, 8)}`,
    // Must outlive the call: when the token expires the browser drops the line.
    ttl: limits.maxSessionMinutes * 60 + 120,
  });
  token.addGrant(new twilio.jwt.AccessToken.VoiceGrant({ outgoingApplicationSid: appSid, incomingAllow: false }));
  return { token: token.toJwt() };
});

/** The outbound call ended without ever reaching our WebSocket (busy, no answer, failed). */
app.post<{ Params: { id: string } }>("/status/:id", async (req, reply) => {
  const body = req.body as Record<string, string>;
  if (!fromTwilio(req, `${baseUrl}/status/${req.params.id}`, body)) return reply.code(403).send();
  const status = body.CallStatus ?? "";
  if (["busy", "no-answer", "failed", "canceled"].includes(status)) sessions.get(req.params.id)?.businessFailed(status);
  return reply.code(204).send();
});

app.get("/ws/relay", { websocket: true }, (ws, req) => {
  if (!fromTwilio(req, `${wsBase}/ws/relay`)) return ws.close(1008, "bad signature");
  let leg: RelayLeg | undefined;
  ws.on("message", (data) => {
    const msg = JSON.parse(String(data)) as RelayInbound;
    if (msg.type !== "setup") return leg?.receive(msg);
    const { role, sessionId, language } = msg.customParameters ?? {};
    if (!sessionId) return ws.close(1008, "no session");
    record(msg.callSid);
    if (role === "business") {
      const session = sessions.get(sessionId);
      if (!session) return ws.close(1008, "unknown session");
      leg = new RelayLeg("business", ws, language ? [language] : []);
      leg.pauseMs = businessPauseMs;
      session.businessConnected(leg);
      return;
    }
    leg = new RelayLeg("caller", ws, language ? [language] : callerLanguages);
    const log = `logs/${sessionId}.jsonl`;
    const session = new InterpreterSession({
      id: sessionId,
      llm,
      system: interpreterPrompt(dir),
      directory: dir,
      dialer,
      settleMs: 120,
      // Long enough for the other side to hear the question and say a full answer.
      silenceMs: 25_000,
      callerLanguage: language,
      onTranscript: (e) => appendFileSync(log, JSON.stringify(e) + "\n"),
      onEnded: () => {
        clearTimeout(cutoff);
        limits.end(sessionId);
        sessions.delete(sessionId);
      },
    });
    const cutoff = setTimeout(() => session.finish("time limit reached"), limits.maxSessionMinutes * 60_000);
    sessions.set(sessionId, session);
    limits.begin(sessionId);
    session.start(leg);
  });
});

/** The demo businesses: a front desk with a fixed schedule, so there is always someone to call. */
app.get<{ Params: { id: string } }>("/ws/demo/:id", { websocket: true }, (ws, req) => {
  const id = req.params.id;
  if (!fromTwilio(req, `${wsBase}/ws/demo/${id}`)) return ws.close(1008, "bad signature");
  const agent = new SoloAgent(llm, businessPrompt(id));
  const leg = new RelayLeg("business", ws, dir.filter((e) => e.id === id).map((e) => e.language));
  leg.pauseMs = businessPauseMs;
  let abort: AbortController | undefined;
  let queue: Promise<void> = Promise.resolve();
  const respond = (heard: string) => {
    console.log(`[demo ${id}] heard: ${heard}`);
    abort?.abort();
    queue = queue.then(async () => {
      const mine = (abort = new AbortController());
      let text = "";
      let sent = 0;
      try {
        for await (const chunk of agent.reply(heard, mine.signal)) {
          text += chunk;
          // Hold back anything that might be the start of the [hangup] marker.
          const safe = text.replace(/\[hangup\]/g, "").replace(/\[[a-z]*$/, "");
          if (safe.length > sent) leg.say(safe.slice(sent));
          sent = Math.max(sent, safe.length);
        }
      } catch {
        if (!mine.signal.aborted) leg.say(id === "moon_rabbit" ? "不好意思，可以再說一次嗎？" : "Sorry, could you repeat that?");
      }
      leg.endUtterance();
      console.log(`[demo ${id}] said: ${text.trim()}`);
      // The caller's speech recogniser needs a few seconds after the last word before it
      // hands over the sentence. Hanging up sooner loses the goodbye, as a recording showed.
      if (text.includes("[hangup]")) setTimeout(() => leg.hangup(), 4000);
    });
  };
  leg.attach({
    onPrompt: (text) => respond(text),
    onInterrupt: () => abort?.abort(),
    onDigit: () => {},
    onClosed: () => abort?.abort(),
  });
  ws.on("message", (data) => {
    const msg = JSON.parse(String(data)) as RelayInbound;
    if (msg.type === "setup") respond("[The phone rings and you pick up.]");
    else leg.receive(msg);
  });
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
console.log(`phone-interpreter listening on :${port} (public: ${baseUrl})`);
