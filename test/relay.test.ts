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

test("hands over a growing sentence once, after the speaker pauses", async () => {
  const { l, events } = leg();
  l.pauseMs = 10;
  l.receive({ type: "prompt", voicePrompt: "我想", lang: "zh-TW", last: false });
  l.receive({ type: "prompt", voicePrompt: "我想預約", lang: "zh-TW", last: false });
  l.receive({ type: "prompt", voicePrompt: "我想預約", lang: "zh-TW", last: true });
  assert.deepEqual(events, []);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(events, ["prompt:我想預約:zh-TW"]);
});

test("sentences finished one after another are one turn, not a turn each", async () => {
  const { l, events } = leg();
  l.pauseMs = 20;
  l.receive({ type: "prompt", voicePrompt: "Thanks for calling.", lang: "en-US", last: false });
  l.receive({ type: "prompt", voicePrompt: "Thanks for calling.", lang: "en-US", last: true });
  await new Promise((r) => setTimeout(r, 5));
  l.receive({ type: "prompt", voicePrompt: "How can I", lang: "en-US", last: false });
  l.receive({ type: "prompt", voicePrompt: "How can I help you today?", lang: "en-US", last: true });
  assert.deepEqual(events, []);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(events, ["prompt:Thanks for calling. How can I help you today?:en-US"]);
});

test("ends the turn after a pause without waiting for Twilio, and does not repeat it", async () => {
  const { l, events } = leg();
  l.pauseMs = 10;
  l.receive({ type: "prompt", voicePrompt: "兩個人", lang: "zh-TW", last: false });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(events, ["prompt:兩個人:zh-TW"]);
  l.receive({ type: "prompt", voicePrompt: "兩個人,", lang: "zh-TW", last: true });
  assert.deepEqual(events, ["prompt:兩個人:zh-TW"]);
});

test("hands over only the new words when the person carries on after a pause", async () => {
  const { l, events } = leg();
  l.pauseMs = 10;
  l.receive({ type: "prompt", voicePrompt: "星期五", lang: "zh-TW", last: false });
  await new Promise((r) => setTimeout(r, 30));
  l.receive({ type: "prompt", voicePrompt: "星期五晚上七點", lang: "zh-TW", last: false });
  l.receive({ type: "prompt", voicePrompt: "星期五晚上七點", lang: "zh-TW", last: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(events, ["prompt:星期五:zh-TW", "prompt:晚上七點:zh-TW"]);
});

test("keeps the words heard just before the line drops", () => {
  const { ws, l, events } = leg();
  l.receive({ type: "prompt", voicePrompt: "訂位完成，再見", lang: "zh-TW", last: false });
  ws.emit("close");
  assert.deepEqual(events, ["prompt:訂位完成，再見:zh-TW", "closed:call ended"]);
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

test("finishes the goodbye when it is cut short while hanging up", () => {
  const { ws, l, events } = leg();
  l.say("好的，不客氣。");
  l.say("祝您有愉快的一天，再見。");
  l.endUtterance();
  l.hangup();
  ws.sent.length = 0;
  l.receive({ type: "interrupt", utteranceUntilInterrupt: "好的，", durationUntilInterruptMs: 400 });
  l.receive({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 100 });
  assert.deepEqual(ws.sent, [{ type: "text", token: "不客氣。祝您有愉快的一天，再見。", last: true, interruptible: false }]);
  assert.deepEqual(events, []);
  l.receive({ type: "prompt", voicePrompt: "bye", lang: "en-US", last: true });
  ws.emit("close");
});

test("a sentence the recogniser tidied up after it was handed over is not heard twice", async () => {
  for (const [partial, final, extra] of [
    ["yes i want to book", "Yes, I want to book a table.", "a table."],
    ["兩個人星期五", "兩個人，星期五。", ""],
    ["I need a table for", "I need a table four", ""],
  ] as const) {
    const { l, events } = leg();
    l.pauseMs = 5;
    l.receive({ type: "prompt", voicePrompt: partial, lang: "en-US", last: false });
    await new Promise((r) => setTimeout(r, 15));
    l.receive({ type: "prompt", voicePrompt: final, lang: "en-US", last: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(events, [`prompt:${partial}:en-US`, ...(extra ? [`prompt:${extra}:en-US`] : [])]);
  }
});

test("a line we have hung up hands over nothing more", async () => {
  const { ws, l, events } = leg();
  l.pauseMs = 5;
  l.say("Goodbye.");
  l.endUtterance();
  l.hangup();
  l.receive({ type: "prompt", voicePrompt: "Bye bye.", lang: "en-US", last: true });
  await new Promise((r) => setTimeout(r, 15));
  ws.emit("close");
  assert.deepEqual(events, []);
});
