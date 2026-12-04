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

const callerRelay = (params: Record<string, string>) =>
  relayTwiml({
    wsUrl: `${wsBase}/ws/relay`,
    params,
    transcriptionLanguage: process.env.CALLER_TRANSCRIPTION_LANGUAGE ?? "multi",
    ttsLanguages: (process.env.CALLER_TTS_LANGUAGES ?? "en-US").split(",").map((s) => s.trim()),
  });

/** A line where one known language is spoken: the business side of a call, or a demo business. */
const fixedRelay = (path: string, language: string, params: Record<string, string>, dtmf = false) =>
  relayTwiml({ wsUrl: `${wsBase}${path}`, params, transcriptionLanguage: language, ttsLanguages: [language], dtmf });

const dialer: Dialer = {
  async dial(entry, sessionId) {
    if (!entry.number) throw new Error("no number configured for this business");
    await client.calls.create({
      to: entry.number,
      from: interpreterNumber,
      twiml: fixedRelay("/ws/relay", entry.language, { role: "business", sessionId }, true),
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
  return callerRelay({ role: "caller", sessionId: randomUUID() });
});

app.post<{ Params: { id: string } }>("/twiml/demo/:id", async (req, reply) => {
  const entry = dir.find((e) => e.id === req.params.id);
  if (!entry) return reply.code(404).send();
  if (!fromTwilio(req, `${baseUrl}/twiml/demo/${entry.id}`, req.body as Record<string, string>)) return reply.code(403).send();
  reply.type("text/xml");
  return fixedRelay(`/ws/demo/${entry.id}`, entry.language, { role: "demo" });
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
    ttl: 300,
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
    const { role, sessionId } = msg.customParameters ?? {};
    if (!sessionId) return ws.close(1008, "no session");
    if (role === "business") {
      const session = sessions.get(sessionId);
      if (!session) return ws.close(1008, "unknown session");
      leg = new RelayLeg("business", ws);
      session.businessConnected(leg);
      return;
    }
    leg = new RelayLeg("caller", ws);
    const log = `logs/${sessionId}.jsonl`;
    const session = new InterpreterSession({
      id: sessionId,
      llm,
      system: interpreterPrompt(dir),
      directory: dir,
      dialer,
      settleMs: 120,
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
  const leg = new RelayLeg("business", ws);
  let abort: AbortController | undefined;
  let queue: Promise<void> = Promise.resolve();
  const respond = (heard: string) => {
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
      if (text.includes("[hangup]")) leg.hangup();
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
