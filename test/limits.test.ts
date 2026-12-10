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

test("calls placed at the same moment cannot all take the last free line", () => {
  const limits = new UsageLimits(60, 10, 3);
  assert.equal(limits.reserve("a", 0), true);
  assert.equal(limits.reserve("b", 0), true);
  assert.equal(limits.reserve("c", 0), true);
  assert.equal(limits.reserve("d", 0), false);
  assert.equal(limits.allow(1000), false);
  // A slot whose call never opened its line is given back.
  limits.begin("a");
  assert.equal(limits.allow(100_000), true);
  assert.equal(limits.reserve("d", 100_000), true);
});

test("a call still running counts towards the day", () => {
  const limits = new UsageLimits(1, 10, 3);
  limits.begin("a");
  assert.equal(limits.allow(Date.now() + 30_000), true);
  assert.equal(limits.allow(Date.now() + 61_000), false);
});

test("a source can be given its own ceiling", () => {
  const limits = new UsageLimits(60, 10, 3, 2);
  assert.equal(limits.allowSource("token:x", 0, 3), true);
  assert.equal(limits.allowSource("token:x", 1, 3), true);
  assert.equal(limits.allowSource("token:x", 2, 3), true);
  assert.equal(limits.allowSource("token:x", 3, 3), false);
});
