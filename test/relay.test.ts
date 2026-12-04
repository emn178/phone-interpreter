import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { RelayLeg } from "../src/twilio/relayLeg.ts";
import { relayTwiml } from "../src/twilio/twiml.ts";

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
}

function leg() {
  const ws = new FakeSocket();
  const l = new RelayLeg("caller", ws as unknown as WebSocket);
  const events: string[] = [];
  l.attach({
    onPrompt: (t, lang) => events.push(`prompt:${t}:${lang}`),
    onInterrupt: (h) => events.push(`interrupt:${h}`),
    onDigit: (d) => events.push(`digit:${d}`),
    onClosed: (r) => events.push(`closed:${r}`),
  });
  return { ws, l, events };
}

test("streams tokens and marks only the final one as last", () => {
  const { ws, l } = leg();
  l.say("您好，", "zh-TW");
  l.say("請問");
  l.say("需要什麼？");
  l.endUtterance();
  assert.deepEqual(ws.sent, [
    { type: "text", token: "您好，", last: false, lang: "zh-TW" },
    { type: "text", token: "請問", last: false },
    { type: "text", token: "需要什麼？", last: true },
  ]);
});

test("sets the language again at the start of each utterance", () => {
  const { ws, l } = leg();
  l.say("Hi.", "en-US");
  l.endUtterance();
  l.say("Hola.", "es-US");
  l.endUtterance();
  assert.deepEqual(
    ws.sent.map((m) => m.lang),
    ["en-US", "es-US"],
  );
});

test("joins speech that arrives in pieces into one prompt", () => {
  const { l, events } = leg();
  l.receive({ type: "prompt", voicePrompt: "我想", lang: "zh-TW", last: false });
  l.receive({ type: "prompt", voicePrompt: "預約", lang: "zh-TW", last: true });
  assert.deepEqual(events, ["prompt:我想預約:zh-TW"]);
});

test("drops unsent words when the person interrupts", () => {
  const { ws, l, events } = leg();
  l.say("This will ");
  l.say("be cut");
  l.receive({ type: "interrupt", utteranceUntilInterrupt: "This", durationUntilInterruptMs: 300 });
  l.endUtterance();
  assert.deepEqual(events, ["interrupt:This"]);
  assert.deepEqual(ws.sent, [{ type: "text", token: "This will ", last: false }]);
});

test("reports a dropped call once, and not after we hang up ourselves", () => {
  const a = leg();
  a.ws.emit("close");
  a.ws.emit("close");
  assert.deepEqual(a.events, ["closed:call ended"]);
  const b = leg();
  b.l.hangup();
  b.ws.emit("close");
  assert.deepEqual(b.ws.sent, [{ type: "end" }]);
  assert.deepEqual(b.events, []);
});

test("builds TwiML with automatic language detection and custom parameters", () => {
  const xml = relayTwiml({
    wsUrl: "wss://example.test/ws/relay",
    params: { role: "caller", sessionId: 'a"b' },
    transcriptionLanguage: "multi",
    ttsLanguages: ["en-US", "zh-TW"],
  });
  assert.match(xml, /transcriptionLanguage="multi"/);
  assert.match(xml, /ttsProvider="ElevenLabs" transcriptionProvider="Deepgram"/);
  assert.match(xml, /<Language code="zh-TW" \/>/);
  assert.match(xml, /<Parameter name="sessionId" value="a&quot;b" \/>/);
});
