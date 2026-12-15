/**
 * HTTP + WebSocket server that Twilio talks to.
 *
 *   POST /twiml/inbound    a caller dialed the interpreter number
 *   WS   /ws/relay         ConversationRelay for the caller line and the outbound business line
 *   POST /twiml/demo/:id   someone dialed a demo business number
 *   WS   /ws/demo/:id      ConversationRelay for that demo business's front desk
 *   GET  /                 web page with a call button (no phone needed)
 *   GET  /token            short-lived token for that page's browser call
 *   WS   /ws/live/:id      the call as it happens, for the page that started it
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyRequest } from "fastify";
import twilio from "twilio";
import { SimulatedCaller } from "../core/customer.ts";
import { directory, hostedDirectory } from "../core/directory.ts";
import type { Dialer } from "../core/leg.ts";
import { ClaudeLlm } from "../core/llm.ts";
import { sameLanguage, summarize, translate } from "../core/notes.ts";
import { businessPrompt, customerBrief, customerPrompt, CUSTOMERS, interpreterPrompt } from "../core/prompts.ts";
import { InterpreterSession, type SessionStatus, type TranscriptEntry } from "../core/session.ts";
import { SoloAgent } from "../core/solo.ts";
import { AccessGate } from "./access.ts";
import { HostPhones, maskPhone, normalizePhone } from "./hostPhone.ts";
import { UsageLimits } from "./limits.ts";
import { LiveHub, type Flow, type LiveFeed } from "./live.ts";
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
const clientIpHeader = process.env.CLIENT_IP_HEADER?.toLowerCase();
const limits = new UsageLimits();
const gate = new AccessGate();
const sessions = new Map<string, InterpreterSession>();
/** Feeds stay readable for a while after the call, so the page keeps its result. */
const live = new LiveHub((limits.maxSessionMinutes + 30) * 60_000);

/** Test aid: a phone call with no page behind it shows up on the page that was opened last. Off unless WATCH_PHONE_CALLS=true. */
const watchPhoneCalls = process.env.WATCH_PHONE_CALLS === "true";

/**
 * Test aid: the choices a plain phone call is treated as having made on the web page,
 * e.g. PHONE_CHOICES="flow=restaurant&lang=en-US&other=zh-TW" to answer the assistant's call from a phone.
 */
const phoneChoices = Object.fromEntries(new URLSearchParams(process.env.PHONE_CHOICES ?? ""));

mkdirSync("logs", { recursive: true });

/** Call logs are for fixing problems, not for keeping: each is deleted after a few days. */
const logKeepMs = Number(process.env.LOG_KEEP_DAYS ?? 7) * 86_400_000;
function pruneLogs() {
  try {
    for (const name of readdirSync("logs")) {
      if (name.endsWith(".jsonl") && Date.now() - statSync(`logs/${name}`).mtimeMs > logKeepMs) unlinkSync(`logs/${name}`);
    }
  } catch (e) {
    console.error(`log cleanup failed: ${(e as Error).message}`);
  }
}
pruneLogs();
// Timings only, no words: the gaps between what people say, for tuning how long to wait for them.
RelayLeg.recordPauses = process.env.PAUSE_LOG !== "false";
setInterval(pruneLogs, 3_600_000).unref();
/** A full disk must not take a call down with it. */
function logLine(file: string, entry: unknown) {
  try {
    appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch (e) {
    console.error(`log write failed: ${(e as Error).message}`);
  }
}
/** One bad frame, or one bug in handling it, must not end every call in progress. */
const guarded = (handle: (msg: RelayInbound) => void) => (data: unknown) => {
  try {
    handle(JSON.parse(String(data)) as RelayInbound);
  } catch (e) {
    console.error(`relay message failed: ${(e as Error).message}`);
  }
};

/** Twilio signs every request with the account's auth token; reject anything else. */
function fromTwilio(req: FastifyRequest, url: string, params: Record<string, string> = {}): boolean {
  const signature = req.headers["x-twilio-signature"];
  return typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
}

const callerLanguages = (process.env.CALLER_TTS_LANGUAGES ?? "en-US").split(",").map((s) => s.trim());
/** Languages a caller can pick up front. Automatic detection does not cover all of them (Mandarin, for one). */
const pickable = new Set(["en-US", "es-US", "zh-TW"]);
const pick = (lang: string | undefined) => (lang && pickable.has(lang) ? lang : undefined);

/**
 * What the web page chose for a call, kept from the moment Twilio asks how to handle it
 * until the call's WebSocket opens. `mine` is the visitor's language, `other` the other side's.
 */
interface Choice {
  flow: Flow;
  mine?: string;
  other?: string;
  brief: string;
  at: number;
}
const choices = new Map<string, Choice>();
const takeChoice = (sessionId: string): Choice | undefined => {
  const c = choices.get(sessionId);
  choices.delete(sessionId);
  for (const [id, old] of choices) if (Date.now() - old.at > 120_000) choices.delete(id);
  return c;
};

/**
 * The demo restaurant answers in whatever language the session that is ringing it asked for.
 * The outbound call cannot carry that to the restaurant's number, so it is left here just before dialing.
 */
const deskLanguages = new Map<string, Array<{ language: string; at: number }>>();
const takeDeskLanguage = (id: string, fallback: string): string => {
  // Kept per business, so a call to one demo business cannot take the language meant for another.
  const waiting = deskLanguages.get(id) ?? [];
  while (waiting.length && Date.now() - waiting[0]!.at > 60_000) waiting.shift();
  return waiting.shift()?.language ?? fallback;
};
/** Optional: "medium" or "low" makes it harder for noise or echo on a person's line to cut the agent off. */
const humanSensitivity = process.env.HUMAN_INTERRUPT_SENSITIVITY || undefined;
/** A person answering takes shorter breaths between sentences than the scripted desk. */
const humanDeskPauseMs = Number(process.env.HUMAN_DESK_PAUSE_MS ?? 1200);
const callerRelay = (params: Record<string, string>, language?: string) =>
  language
    ? fixedRelay("/ws/relay", language, { ...params, language })
    : relayTwiml({
        speechTimeoutMs,
        interruptSensitivity: humanSensitivity,
        wsUrl: `${wsBase}/ws/relay`,
        params,
        transcriptionLanguage: process.env.CALLER_TRANSCRIPTION_LANGUAGE ?? "multi",
        ttsLanguages: callerLanguages,
        reports: true,
      });

/** Test aid: keep audio of both lines in the Twilio console. Off unless RECORD_CALLS=true. */
const recordCalls = process.env.RECORD_CALLS === "true";
function record(callSid: string) {
  if (!recordCalls) return;
  client.calls(callSid).recordings.create({ recordingChannels: "dual" }).catch((e: Error) => console.error(`recording failed: ${e.message}`));
}

/**
 * The assistant's call to the demo business is recorded, so the page that started the job can play it
 * back afterwards: proof that a real phone call took place. Both ends of that line are machines; the
 * visitor's own line is not part of it. The audio is fetched from Twilio with this server's credentials,
 * served only under the page's own feed id, and deleted when the feed expires.
 */
const replays = new Map<string, Buffer>();
const replayKeepMs = (limits.maxSessionMinutes + 30) * 60_000;
async function keepForReplay(sessionId: string, callSid: string, ws: { on(event: "close", cb: () => void): unknown }, feed: LiveFeed) {
  // Listen before anything is awaited: a very short call can end while the recording is being set up.
  const ended = new Promise<void>((done) => ws.on("close", () => done()));
  let recordingSid: string | undefined;
  try {
    recordingSid = (await client.calls(callSid).recordings.create({ recordingChannels: "dual" })).sid;
    await ended;
    // Twilio needs a few seconds after the call to finish the file.
    for (let tries = 0; tries < 20; tries++) {
      await new Promise((r) => setTimeout(r, 2000));
      if ((await client.recordings(recordingSid).fetch()).status === "completed") break;
    }
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env("TWILIO_ACCOUNT_SID")}/Recordings/${recordingSid}.mp3`, {
      headers: { Authorization: "Basic " + Buffer.from(`${env("TWILIO_ACCOUNT_SID")}:${authToken}`).toString("base64") },
    });
    if (!res.ok) throw new Error(`Twilio answered ${res.status}`);
    const audio = Buffer.from(await res.arrayBuffer());
    replays.set(sessionId, audio);
    feed.push({ type: "recording", url: `/recording/${sessionId}` });
    setTimeout(() => {
      // A later call in the same job may have put its own recording here; that one has its own timer.
      if (replays.get(sessionId) === audio) replays.delete(sessionId);
    }, replayKeepMs).unref();
  } catch (e) {
    console.error(`replay failed: ${(e as Error).message}`);
  } finally {
    // Our copy is in memory by now, or we gave up: either way Twilio's copy goes at once, so a restart
    // cannot leave it behind. With RECORD_CALLS on, recordings are being kept on purpose for testing.
    if (recordingSid && !recordCalls) {
      client.recordings(recordingSid).remove().catch((e: Error) => console.error(`recording not deleted (${recordingSid}): ${e.message}`));
    }
  }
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
    // Only lines with a person on them: the two machines never echo each other.
    interruptSensitivity: params.role === "caller" || params.role === "desk" ? humanSensitivity : undefined,
    wsUrl: `${wsBase}${path}`,
    params,
    transcriptionLanguage: language,
    ttsLanguages: [language],
    reports: params.role === "caller",
    dtmf,
    voice,
    // Names the recogniser would otherwise mishear.
    // Chinese names only: English words in the hints showed up as stray "Moon" in Mandarin transcripts.
    // Business names, plus the one-word answers that get dropped most often.
    hints: language.startsWith("zh")
      ? [...dir.flatMap((e) => e.name.match(/[\u3400-\u9fff]+/g) ?? []), "好", "好的", "對", "是", "可以", "沒錯", "不對", "不是", "不用", "訂位", "訂位完成", "客滿"]
      : [],
  });

/** The outbound call each job has ringing, so it can be stopped if the job ends first. */
const ringing = new Map<string, string>();
const dialer: Dialer = {
  cancel(sessionId) {
    const sid = ringing.get(sessionId);
    ringing.delete(sessionId);
    if (sid) client.calls(sid).update({ status: "completed" }).catch((e: Error) => console.error(`could not stop a ringing call: ${e.message}`));
  },
  async dial(entry, sessionId) {
    if (!entry.number) throw new Error("no number configured for this business");
    const note = { language: entry.language, at: Date.now() };
    const waiting = deskLanguages.get(entry.id) ?? [];
    deskLanguages.set(entry.id, waiting);
    if (entry.id === "sunshine_kitchen") waiting.push(note);
    try {
      const placed = await client.calls.create({
        to: entry.number,
        from: interpreterNumber,
        twiml: fixedRelay("/ws/relay", entry.language, { role: "business", sessionId, language: entry.language }, true),
        timeLimit: limits.maxSessionMinutes * 60,
        statusCallback: `${baseUrl}/status/${sessionId}`,
        statusCallbackEvent: ["completed"],
      });
      // The job may have ended while Twilio was placing the call.
      if (sessions.has(sessionId)) ringing.set(sessionId, placed.sid);
      else void client.calls(placed.sid).update({ status: "completed" }).catch(() => {});
    } catch (e) {
      // No call is coming to pick this up; left here, the next call would answer in the wrong language.
      if (waiting.includes(note)) waiting.splice(waiting.indexOf(note), 1);
      throw e;
    }
  },
};

const app = Fastify({ logger: { level: "warn" } });
await app.register(formbody);
await app.register(websocket);

/** The code the page sends along, in a header so that it never ends up in a URL or a log of URLs. */
const admit = (req: FastifyRequest) => gate.check([req.headers["x-access-code"]].flat()[0], `ip:${visitor(req)}`);

// With an access code set, the phone number is part of what the code unlocks.
app.get("/health", async (req) => {
  const access = admit(req);
  return {
    ok: true,
    sessions: sessions.size,
    locked: gate.locked,
    access,
    ...(access === "ok" ? { phone: interpreterNumber, hostPhone: Boolean(verifySid) } : {}),
    customers: CUSTOMERS.map(({ id, title, summary }) => ({ id, title, summary })),
  };
});

app.post("/twiml/inbound", async (req, reply) => {
  const body = (req.body ?? {}) as Record<string, string>;
  if (!fromTwilio(req, `${baseUrl}/twiml/inbound`, body)) return reply.code(403).send();
  reply.type("text/xml");
  const busy = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, this demo line is busy right now. Please try again later.</Say><Hangup/></Response>`;
  // A browser call is counted against the address that asked for its token, however many tokens
  // that address holds; a phone is counted by its number. Checked only once the line is known to
  // be free, so being turned away for a busy line does not use up anyone's allowance.
  // The visitor playing the restaurant has pressed Answer. Their conversation is already running and
  // already counted: this call only joins it, and only while their phone is ringing.
  if (body.flow === "restaurant") {
    const h = hosted.get(body.view ?? "");
    if (!h || !h.ringing || h.desk) return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>`;
    return fixedRelay("/ws/relay", h.language, { role: "desk", sessionId: body.view!, language: h.language });
  }
  const from = body.From || "anonymous";
  const source = from.startsWith("client:") ? (tokenSources.get(from.slice(7))?.source ?? from) : `tel:${from}`;
  if (!limits.allow() || !limits.allowSource(source)) return busy;
  // The web page sends the language its visitor picked; a phone caller sends none.
  const { lang, other, view } = { ...phoneChoices, ...body };
  // The page's feed id doubles as the session id, which is how its call finds its feed.
  const sessionId = view && live.claim(view) ? view : ((watchPhoneCalls && live.claimLatest()) || randomUUID());
  if (!limits.reserve(sessionId)) return busy;
  const mine = pick(lang);
  choices.set(sessionId, { flow: "customer", mine, other: pick(other), brief: "", at: Date.now() });
  return callerRelay({ role: "caller", sessionId }, mine);
});

app.post<{ Params: { id: string } }>("/twiml/demo/:id", async (req, reply) => {
  const entry = dir.find((e) => e.id === req.params.id);
  if (!entry) return reply.code(404).send();
  if (!fromTwilio(req, `${baseUrl}/twiml/demo/${entry.id}`, req.body as Record<string, string>)) return reply.code(403).send();
  reply.type("text/xml");
  // Only the assistant rings this line. Anyone else dialing the number would just run up the bill.
  if ((req.body as Record<string, string> | undefined)?.From !== interpreterNumber) return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>`;
  // A different voice from the assistant, so the two are easy to tell apart on the line.
  const language = takeDeskLanguage(entry.id, entry.language);
  return fixedRelay(`/ws/demo/${entry.id}`, language, { role: "demo", language }, false, language === "zh-TW" ? "cmn-TW-Wavenet-B" : undefined, false);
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
const favicon = readFileSync(new URL("../../public/favicon.svg", import.meta.url), "utf8");
app.get("/favicon.svg", async (_req, reply) => reply.type("image/svg+xml").header("Cache-Control", "public, max-age=86400").send(favicon));
app.get("/favicon.ico", async (_req, reply) => reply.redirect("/favicon.svg"));

/** The browser call goes to the TwiML App, whose voice URL is /twiml/inbound: same path as a phone call. */
/**
 * The visitor's address. A header says whatever its sender likes, so one is believed only when
 * CLIENT_IP_HEADER names the header that the proxy in front of this server sets itself
 * (cf-connecting-ip behind Cloudflare, fly-client-ip on Fly). With none named, it is the socket's address.
 */
function visitor(req: FastifyRequest): string {
  const value = clientIpHeader ? [req.headers[clientIpHeader]].flat()[0] : undefined;
  return value?.split(",").pop()?.trim() || req.ip;
}

/** Which address each web identity was issued to, so its calls count against that address. */
const tokenSources = new Map<string, { source: string; at: number }>();

app.get("/token", async (req, reply) => {
  const { apiKey, apiSecret, appSid } = webCall;
  if (!apiKey || !apiSecret || !appSid) return reply.code(503).send({ error: "Web calling is not set up on this server." });
  const access = admit(req);
  if (access === "blocked") return reply.code(429).send({ error: "Too many wrong codes from here. Please try again in an hour." });
  if (access !== "ok") return reply.code(401).send({ error: "That access code is not right.", locked: true });
  if (!limits.allow()) return reply.code(429).send({ error: "The demo line is busy right now. Please try again later." });
  const source = `ip:${visitor(req)}`;
  // Calls are counted when they are placed. This only stops one address from collecting tokens (and feeds) without end.
  if (!limits.allowSource(`token:${source}`, Date.now(), 30)) return reply.code(429).send({ error: "That's a lot of calls from one place. Please try again in an hour." });
  const identity = `web-${randomUUID().slice(0, 8)}`;
  const ttlMs = (limits.maxSessionMinutes * 60 + 120) * 1000;
  for (const [id, t] of tokenSources) if (Date.now() - t.at > ttlMs) tokenSources.delete(id);
  tokenSources.set(identity, { source, at: Date.now() });
  const token = new twilio.jwt.AccessToken(env("TWILIO_ACCOUNT_SID"), apiKey, apiSecret, {
    identity,
    // Must outlive the call: when the token expires the browser drops the line.
    ttl: limits.maxSessionMinutes * 60 + 120,
  });
  token.addGrant(new twilio.jwt.AccessToken.VoiceGrant({ outgoingApplicationSid: appSid, incomingAllow: false }));
  return { token: token.toJwt(), view: live.open() };
});

/** The recording of a job's business call, for the page that started it. Byte ranges are honoured because Safari insists on them. */
app.get<{ Params: { id: string } }>("/recording/:id", async (req, reply) => {
  const audio = live.get(req.params.id) && replays.get(req.params.id);
  if (!audio) return reply.code(404).send();
  reply.header("Content-Type", "audio/mpeg").header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store");
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (!range || (!range[1] && !range[2])) return reply.send(audio);
  const start = range[1] ? Number(range[1]) : Math.max(0, audio.length - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
  if (start > end || start >= audio.length) return reply.code(416).header("Content-Range", `bytes */${audio.length}`).send();
  return reply.code(206).header("Content-Range", `bytes ${start}-${end}/${audio.length}`).send(audio.subarray(start, end + 1));
});

/**
 * A visitor playing the restaurant. Opening their line starts only the conversation between the simulated
 * customer and the assistant, in text. No phone call exists until the assistant rings them and they press
 * Answer: before that there was nothing to hear, and a silent call was being paid for and recorded.
 */
interface Hosted {
  session: InterpreterSession;
  language: string;
  /** The assistant has dialed and the page is ringing. */
  ringing: boolean;
  missed?: NodeJS.Timeout;
  desk?: RelayLeg;
  answered?: () => void;
  /** Set when the visitor answers on their own phone: the number they proved with a text. Never logged. */
  phone?: string;
  /** The call placed to that phone. */
  callSid?: string;
}
const hosted = new Map<string, Hosted>();
/** Texting a code needs a Twilio Verify service (npm run setup makes one). Without it the phone option is not offered. */
const verifySid = process.env.TWILIO_VERIFY_SERVICE_SID;
const hostPhones = new HostPhones();
const answerWithinMs = Number(process.env.ANSWER_WITHIN_MS ?? 30_000);

function startHosted(sessionId: string, language: string, customerLanguage: string, brief: string, phone?: string): void {
  const place = hostedDirectory(language);
  const feed = live.get(sessionId);
  const watcher = feed && watch(feed, "restaurant", language);
  const log = `logs/${sessionId}.jsonl`;
  const h = { language, ringing: false, phone } as Hosted;
  const stopRinging = () => {
    const sid = h.callSid;
    h.callSid = undefined;
    if (sid && !h.desk) client.calls(sid).update({ status: "completed" }).catch(() => {});
  };
  const noAnswer = (within: number) => {
    clearTimeout(h.missed);
    h.missed = setTimeout(() => {
      h.ringing = false;
      stopRinging();
      session.businessFailed("no-answer");
    }, within);
  };
  const session: InterpreterSession = (h.session = new InterpreterSession({
    id: sessionId,
    llm,
    system: interpreterPrompt(place),
    directory: place,
    // Dialing rings the visitor's page. The call itself is placed by their browser when they answer.
    dialer: {
      async dial(): Promise<void> {
        if (h.desk) return session.businessConnected(h.desk);
        h.ringing = true;
        if (!h.phone) return noAnswer(answerWithinMs);
        // Their own phone, proven by a text: ring it from the assistant's number, as a restaurant would be rung.
        noAnswer(answerWithinMs + 15_000);
        try {
          const placed = await client.calls.create({
            to: h.phone,
            from: interpreterNumber,
            twiml: fixedRelay("/ws/relay", language, { role: "desk", sessionId, language }),
            timeout: Math.round(answerWithinMs / 1000),
            timeLimit: limits.maxSessionMinutes * 60,
            // Twilio listens to how the call is answered while it goes ahead, and reports a machine within a few
            // seconds: the assistant must not talk into somebody's voicemail.
            machineDetection: "Enable",
            asyncAmd: "true",
            asyncAmdStatusCallback: `${baseUrl}/amd/${sessionId}`,
            asyncAmdStatusCallbackMethod: "POST",
          });
          h.callSid = placed.sid;
          // The line may have been closed while Twilio was placing the call.
          if (!hosted.has(sessionId)) stopRinging();
        } catch (e) {
          clearTimeout(h.missed);
          h.ringing = false;
          console.error(`could not ring ${maskPhone(h.phone)}: ${(e as Error).message.replace(/\+\d{6,}/g, "(number)")}`);
          throw e;
        }
      },
    },
    settleMs: 120,
    silenceMs: 12_000,
    callerLanguage: customerLanguage,
    onTranscript: (e) => {
      logLine(log, e);
      watcher?.onTranscript(e);
    },
    onStatus: (s) => watcher?.onStatus(s),
    onInterrupted: (party, heard) => watcher?.onInterrupted(party, heard),
    onEnded: () => {
      clearTimeout(cutoff);
      clearTimeout(h.missed);
      stopRinging();
      limits.end(sessionId);
      sessions.delete(sessionId);
      hosted.delete(sessionId);
      h.desk?.hangup();
    },
  }));
  const cutoff = setTimeout(() => session.finish("time limit reached"), limits.maxSessionMinutes * 60_000);
  h.answered = () => {
    // They pressed Answer: the call is on its way, and gets a little time to arrive.
    if (h.ringing) noAnswer(20_000);
  };
  hosted.set(sessionId, h);
  sessions.set(sessionId, session);
  limits.begin(sessionId);
  session.start(new SimulatedCaller(llm, customerPrompt(customerLanguage, brief, place[0]!.name), customerLanguage));
}

app.post("/host/start", async (req, reply) => {
  const access = admit(req);
  if (access === "blocked") return reply.code(429).send({ error: "Too many wrong codes from here. Please try again in an hour." });
  if (access !== "ok") return reply.code(401).send({ error: "That access code is not right.", locked: true });
  const { view, lang, other, customer, via, proof } = (req.body ?? {}) as Record<string, string | undefined>;
  const busy = { error: "The demo line is busy right now. Please try again later." };
  // On their own phone: only the number this very page proved with a text, and that number only a few times an hour.
  const phone = via === "phone" ? hostPhones.provenBy(proof ?? "") : undefined;
  if (via === "phone" && !phone) return reply.code(403).send({ error: "That phone number has not been confirmed. Please send a new code." });
  if (phone && !limits.allowSource(`host-tel:${phone}`, Date.now(), 3)) return reply.code(429).send({ error: "That phone has been rung a few times already. Please try again in an hour." });
  // Counted like a call from the same address, though none has been placed yet.
  if (!limits.allow() || !limits.allowSource(`ip:${visitor(req)}`)) return reply.code(429).send(busy);
  // The feed id the page was given with its token is the only way in, and works once.
  if (!live.claim(view)) return reply.code(409).send({ error: "That line was already opened. Please start again." });
  if (!limits.reserve(view!)) return reply.code(429).send(busy);
  const desk = pick(lang) ?? "en-US";
  startHosted(view!, desk, pick(other) ?? (desk === "zh-TW" ? "en-US" : "zh-TW"), customerBrief(customer), phone);
  return { ok: true };
});

/**
 * Texts a code to the phone a visitor wants to answer on. The assistant only ever rings a number whose
 * code came back from the same page. Every step is limited: per address, per number and per day.
 */
app.post("/host/phone/code", async (req, reply) => {
  if (!verifySid) return reply.code(503).send({ error: "Answering on a phone is not set up on this server." });
  const access = admit(req);
  if (access === "blocked") return reply.code(429).send({ error: "Too many wrong codes from here. Please try again in an hour." });
  if (access !== "ok") return reply.code(401).send({ error: "That access code is not right.", locked: true });
  const { view, phone: typed } = (req.body ?? {}) as Record<string, string | undefined>;
  if (!view || !live.get(view)) return reply.code(409).send({ error: "This page is out of date. Please reload it." });
  const phone = normalizePhone(typed ?? "");
  if (!phone) return reply.code(400).send({ error: "That does not look like a US number or a Taiwan mobile. Try it like (206) 555-0142 or 0912 345 678." });
  const slow = { error: "Too many texts for now. Please try again in an hour, or answer in the browser instead." };
  const now = Date.now();
  // Checked first, so pressing the button twice does not use up the hour's allowance.
  const wait = hostPhones.mustWait(phone, visitor(req), now);
  if (wait) return reply.code(429).send({ error: `A text was sent a moment ago. You can ask for another in ${Math.ceil(wait / 1000)} seconds.`, retryIn: Math.ceil(wait / 1000) });
  if (!limits.allowSource(`sms-ip:${visitor(req)}`, now, 5) || !limits.allowSource(`sms-to:${phone}`, now, 3) || !hostPhones.allowText(now)) return reply.code(429).send(slow);
  hostPhones.texted(phone, visitor(req), now);
  try {
    await client.verify.v2.services(verifySid).verifications.create({ to: phone, channel: "sms" });
  } catch (e) {
    const err = e as { code?: number; status?: number };
    console.error(`text to ${maskPhone(phone)} not sent: Twilio error ${err.code ?? err.status}`);
    return reply.code(err.code === 60203 ? 429 : 502).send(err.code === 60203 ? slow : { error: "Could not send a text to that number." });
  }
  hostPhones.sent(view, phone, now);
  return { ok: true, to: maskPhone(phone) };
});

app.post("/host/phone/check", async (req, reply) => {
  if (!verifySid) return reply.code(503).send({ error: "Answering on a phone is not set up on this server." });
  const access = admit(req);
  if (access !== "ok") return reply.code(401).send({ error: "That access code is not right.", locked: true });
  const { view, code } = (req.body ?? {}) as Record<string, string | undefined>;
  if (!/^\d{4,10}$/.test(code ?? "")) return reply.code(400).send({ error: "Enter the code from the text." });
  const phone = hostPhones.toCheck(view ?? "");
  if (!phone) return reply.code(410).send({ error: "That code has expired. Please send a new one." });
  try {
    const check = await client.verify.v2.services(verifySid).verificationChecks.create({ to: phone, code: code! });
    if (check.status !== "approved") return reply.code(400).send({ error: "That code is not right." });
  } catch {
    // Twilio forgets a code once it has expired or been tried too often.
    return reply.code(410).send({ error: "That code has expired. Please send a new one." });
  }
  hostPhones.approve(view!);
  return { ok: true };
});

app.get<{ Params: { id: string } }>("/ws/live/:id", { websocket: true }, (ws, req) => {
  const feed = live.get(req.params.id);
  if (!feed) return ws.close(1008, "unknown call");
  const stop = feed.subscribe((e) => ws.send(JSON.stringify(e)));
  let host = false;
  ws.on("close", () => {
    stop();
    // The page that opened the line has gone, with no call up: nobody is left to answer the phone.
    const h = hosted.get(req.params.id);
    if (host && h && !h.desk) h.session.finish("visitor left");
  });
  // What the page of a visitor playing the restaurant says here: that it is the one that opened the
  // line, that they picked up their ringing phone, or that they closed the line.
  ws.on("message", (data) => {
    const h = hosted.get(req.params.id);
    const said = String(data).slice(0, 16);
    if (said === "host") host = true;
    else if (said === "answer") h?.answered?.();
    else if (said === "close" && host) h?.session.finish("visitor left");
  });
});

/**
 * Copies a session's transcript into its feed. Lines on the business line that the caller
 * cannot read get a translation, and the business call's result is written up when it ends.
 */
function watch(feed: LiveFeed, flow: Flow, readerLanguage = "en-US") {
  const lines: TranscriptEntry[] = [];
  // The visitor reads their own line as it is; the other line is what needs translating.
  const theirs = flow === "customer" ? "business" : "caller";
  let reader = readerLanguage;
  feed.push({ type: "setup", flow });
  let business = "the business";
  const quiet = (what: string) => (e: Error) => console.error(`${what} failed: ${e.message}`);
  // The agent's words exist as text before they are heard. Each line is shown when it should start
  // playing, and a line the listener talked over before it started is never shown.
  const waiting = { caller: new Set<NodeJS.Timeout>(), business: new Set<NodeJS.Timeout>() };
  const lastShown: { caller?: number; business?: number } = {};
  const show = (e: TranscriptEntry, side: "caller" | "business") => {
    const id = feed.nextLineId();
    if (e.who !== "system") feed.push({ type: "line", id, who: e.who, text: e.text, lang: e.lang });
    if (e.who.startsWith("agent")) lastShown[side] = id;
    // This line was cut off while it was still being written; the mark is its own, not the previous line's.
    if (e.cut !== undefined) feed.push({ type: "cut", id, heard: e.cut });
    if (side === theirs && e.lang && !sameLanguage(e.lang, reader)) {
      translate(llm, e.text, reader, dir.map((d) => d.name))
        .then((text) => text && feed.push({ type: "translation", id, text }))
        .catch(quiet("translation"));
    }
  };
  return {
    onTranscript(e: TranscriptEntry) {
      lines.push(e);
      if (e.who === "system") return;
      if (flow === "customer" && e.who === "caller" && e.lang) reader = e.lang;
      const side = e.who === "business" || e.who === "agent->business" ? "business" : "caller";
      // A line that was cut is shown at once: whatever it was queued behind has stopped playing.
      if (!e.delayMs || e.cut !== undefined) return show(e, side);
      const timer = setTimeout(() => {
        waiting[side].delete(timer);
        show(e, side);
      }, Math.min(e.delayMs, 30_000));
      waiting[side].add(timer);
    },
    onInterrupted(party: "caller" | "business", heard: string) {
      for (const timer of waiting[party]) clearTimeout(timer);
      waiting[party].clear();
      const id = lastShown[party];
      if (id) feed.push({ type: "cut", id, heard });
    },
    onStatus(status: SessionStatus) {
      if (status.business) business = status.business.name;
      feed.push({ type: "status", ...status });
      if (status.state !== "business_ended") return;
      summarize(llm, business, [...lines], reader)
        .then((result) => result && feed.push({ type: "result", ...result }))
        .catch(quiet("summary"));
    },
  };
}

/** The outbound call ended without ever reaching our WebSocket (busy, no answer, failed). */
/** Twilio's verdict on who answered a visitor's phone. A machine ends the call there and then. */
app.post<{ Params: { id: string } }>("/amd/:id", async (req, reply) => {
  const body = req.body as Record<string, string>;
  if (!fromTwilio(req, `${baseUrl}/amd/${req.params.id}`, body)) return reply.code(403).send();
  const h = hosted.get(req.params.id);
  if (h && h.callSid === body.CallSid && /^(machine|fax)/.test(body.AnsweredBy ?? "")) {
    h.callSid = undefined;
    clearTimeout(h.missed);
    h.ringing = false;
    client.calls(body.CallSid!).update({ status: "completed" }).catch(() => {});
    h.session.businessVoicemail();
  }
  return reply.code(204).send();
});

app.post<{ Params: { id: string } }>("/status/:id", async (req, reply) => {
  const body = req.body as Record<string, string>;
  if (!fromTwilio(req, `${baseUrl}/status/${req.params.id}`, body)) return reply.code(403).send();
  const status = body.CallStatus ?? "";
  ringing.delete(req.params.id);
  if (["busy", "no-answer", "failed", "canceled"].includes(status)) sessions.get(req.params.id)?.businessFailed(status);
  return reply.code(204).send();
});

app.get("/ws/relay", { websocket: true }, (ws, req) => {
  if (!fromTwilio(req, `${wsBase}/ws/relay`)) return ws.close(1008, "bad signature");
  let leg: RelayLeg | undefined;
  ws.on("message", guarded((msg) => {
    if (msg.type !== "setup") return leg?.receive(msg);
    const { role, sessionId, language } = msg.customParameters ?? {};
    if (!sessionId) return ws.close(1008, "no session");
    // The business line gets its own recording below, one the page can play back.
    if (role !== "business") record(msg.callSid);
    if (role === "desk") {
      const h = hosted.get(sessionId);
      if (!h || !h.ringing || h.desk) return ws.close(1008, "not ringing");
      const desk = (leg = new RelayLeg("business", ws, [h.language]));
      desk.pauseMs = humanDeskPauseMs;
      clearTimeout(h.missed);
      h.ringing = false;
      h.desk = desk;
      ws.on("close", () => {
        if (h.desk === desk) h.desk = undefined;
      });
      h.session.businessConnected(desk);
      return;
    }
    if (role === "business") {
      const session = sessions.get(sessionId);
      if (!session) return ws.close(1008, "unknown session");
      ringing.delete(sessionId);
      leg = new RelayLeg("business", ws, language ? [language] : []);
      leg.pauseMs = businessPauseMs;
      session.businessConnected(leg);
      const feed = live.get(sessionId);
      if (feed) void keepForReplay(sessionId, msg.callSid, ws, feed);
      return;
    }
    leg = new RelayLeg("caller", ws, language ? [language] : callerLanguages);
    const log = `logs/${sessionId}.jsonl`;
    const feed = live.get(sessionId);
    const watcher = feed && watch(feed, "customer", language);
    // The page can ask for the demo restaurant to answer in another language.
    const other = takeChoice(sessionId)?.other;
    const places = other ? directory(undefined, other) : dir;
    const session = new InterpreterSession({
      id: sessionId,
      llm,
      system: interpreterPrompt(places),
      directory: places,
      dialer,
      settleMs: 120,
      // Long enough for the other side to hear the question and say a full answer.
      silenceMs: 12_000,
      callerKeepAliveMs: 18_000,
      callerLanguage: language,
      onTranscript: (e) => {
        logLine(log, e);
        watcher?.onTranscript(e);
      },
      onStatus: (s) => watcher?.onStatus(s),
      onInterrupted: (party, heard) => watcher?.onInterrupted(party, heard),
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
  }));
});

/** The demo businesses: a front desk with a fixed schedule, so there is always someone to call. */
app.get<{ Params: { id: string } }>("/ws/demo/:id", { websocket: true }, (ws, req) => {
  const id = req.params.id;
  if (!fromTwilio(req, `${wsBase}/ws/demo/${id}`)) return ws.close(1008, "bad signature");
  let agent!: SoloAgent;
  let leg!: RelayLeg;
  let language = dir.find((e) => e.id === id)?.language ?? "en-US";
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
        if (!mine.signal.aborted) leg.say(language.startsWith("zh") ? "不好意思，可以再說一次嗎？" : language.startsWith("es") ? "Perdone, ¿me lo repite?" : "Sorry, could you repeat that?");
      }
      leg.endUtterance();
      console.log(`[demo ${id}] said: ${text.trim()}`);
      // The caller's speech recogniser needs a few seconds after the last word before it
      // hands over the sentence. Hanging up sooner loses the goodbye, as a recording showed.
      if (text.includes("[hangup]")) setTimeout(() => leg.hangup(), 4000);
    });
  };
  // Nothing else ends a desk call if whoever rang it never hangs up.
  const cutoff = setTimeout(() => (leg ? leg.hangup() : ws.close()), limits.maxSessionMinutes * 60_000);
  ws.on("close", () => clearTimeout(cutoff));
  ws.on("message", guarded((msg) => {
    if (msg.type !== "setup") return leg?.receive(msg);
    language = msg.customParameters?.language ?? language;
    agent = new SoloAgent(llm, businessPrompt(id, language));
    leg = new RelayLeg("business", ws, [language]);
    leg.pauseMs = businessPauseMs;
    leg.attach({
      onPrompt: (text) => respond(text),
      onInterrupt: () => abort?.abort(),
      onDigit: () => {},
      onClosed: () => abort?.abort(),
    });
    respond("[The phone rings and you pick up.]");
  }));
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
console.log(`phone-interpreter listening on :${port} (public: ${baseUrl})`);
