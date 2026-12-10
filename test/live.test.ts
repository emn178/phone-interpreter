import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveHub, type LiveEvent } from "../src/twilio/live.ts";
import { summarize, translate } from "../src/core/notes.ts";
import type { Llm } from "../src/core/llm.ts";

const says = (text: string, seen: string[] = []): Llm => ({
  async *stream(system, messages) {
    seen.push(system, messages[0]!.content);
    yield text;
  },
});

test("a feed replays what a late viewer missed, then sends what follows", () => {
  const hub = new LiveHub(60_000);
  const feed = hub.get(hub.open())!;
  feed.push({ type: "line", id: feed.nextLineId(), who: "caller", text: "hello" });
  const got: LiveEvent[] = [];
  const stop = feed.subscribe((e) => got.push(e));
  feed.push({ type: "status", state: "dialing" });
  stop();
  feed.push({ type: "status", state: "ended" });
  assert.deepEqual(got.map((e) => e.type), ["line", "status"]);
});

test("a feed id starts one call only, and expires", () => {
  const hub = new LiveHub(1000);
  const id = hub.open(0);
  assert.equal(hub.claim(id, 10), true);
  assert.equal(hub.claim(id, 20), false);
  assert.equal(hub.claim("not-an-id", 20), false);
  assert.ok(hub.get(id, 900));
  assert.equal(hub.get(id, 1001), undefined);
});

test("a translation names the reader's language and returns only the text", async () => {
  const seen: string[] = [];
  assert.equal(await translate(says(" Friday at seven is fine. ", seen), "星期五七點可以。", "en-US"), "Friday at seven is fine.");
  assert.match(seen[0]!, /English/);
  assert.equal(seen[1], "<line>星期五七點可以。</line>");
  assert.equal(await translate(says("I can't answer that.\nPlease paste the line."), "What name?", "zh-TW"), undefined);
  assert.equal(await translate(says("I don't have a line from a phone call to translate yet. Please paste the sentence you would like rendered."), "Hi.", "zh-TW"), undefined);
});

test("a call result is read from the model's JSON, and junk is refused", async () => {
  const lines = [
    { at: 0, who: "agent->business" as const, text: "我想訂位" },
    { at: 1, who: "system" as const, text: "action: hangup_business" },
  ];
  const seen: string[] = [];
  const ok = await summarize(
    says('Here: {"outcome":"booked","headline":"Table booked.","details":[{"label":"Day","value":"Friday"},{"label":7,"value":"x"}]}', seen),
    "Moon Rabbit Kitchen",
    lines,
    "en-US",
  );
  assert.deepEqual(ok, { outcome: "booked", headline: "Table booked.", details: [{ label: "Day", value: "Friday" }] });
  assert.equal(seen[1], "Assistant to business: 我想訂位");
  assert.equal(await summarize(says("no idea"), "x", lines, "en-US"), undefined);
  assert.equal(await summarize(says('{"outcome":"paid","headline":"x"}'), "x", lines, "en-US"), undefined);
});
