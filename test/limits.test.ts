import { test } from "node:test";
import assert from "node:assert/strict";
import { UsageLimits } from "../src/twilio/limits.ts";

test("one source can start only so many calls an hour, and others are unaffected", () => {
  const limits = new UsageLimits(60, 10, 3, 2);
  assert.equal(limits.allowSource("ip:1.2.3.4", 0), true);
  assert.equal(limits.allowSource("ip:1.2.3.4", 1000), true);
  assert.equal(limits.allowSource("ip:1.2.3.4", 2000), false);
  assert.equal(limits.allowSource("tel:+15550001111", 2000), true);
  // A refused attempt is not counted, so the hour runs from the calls that were made.
  assert.equal(limits.allowSource("ip:1.2.3.4", 3_600_001), true);
  assert.equal(limits.allowSource("ip:1.2.3.4", 3_600_002), false);
});

test("no new call starts once three are in progress", () => {
  const limits = new UsageLimits(60, 10, 3, 6);
  for (const id of ["a", "b", "c"]) limits.begin(id);
  assert.equal(limits.allow(), false);
  limits.end("a");
  assert.equal(limits.allow(), true);
});
