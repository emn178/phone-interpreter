import { test } from "node:test";
import assert from "node:assert/strict";
import { AccessGate } from "../src/twilio/access.ts";

test("with no code set, everyone is let in", () => {
  const gate = new AccessGate("");
  assert.equal(gate.locked, false);
  assert.equal(gate.check(undefined, "ip:1"), "ok");
});

test("only the right code opens it", () => {
  const gate = new AccessGate("moon-rabbit-42");
  assert.equal(gate.locked, true);
  assert.equal(gate.check(undefined, "ip:1"), "wrong");
  assert.equal(gate.check("moon-rabbit-4", "ip:1"), "wrong");
  assert.equal(gate.check("moon-rabbit-42x", "ip:1"), "wrong");
  assert.equal(gate.check(" moon-rabbit-42 ", "ip:1"), "ok");
});

test("too many wrong guesses lock a source out, even with the right code, and only that source", () => {
  const gate = new AccessGate("secret", 3);
  for (let i = 0; i < 3; i++) assert.equal(gate.check("nope", "ip:1", i), "wrong");
  assert.equal(gate.check("secret", "ip:1", 10), "blocked");
  assert.equal(gate.check("secret", "ip:2", 10), "ok");
  // Asking without a code is not a guess.
  for (let i = 0; i < 5; i++) gate.check(undefined, "ip:3", i);
  assert.equal(gate.check("secret", "ip:3", 10), "ok");
  // An hour later the first source may try again.
  assert.equal(gate.check("secret", "ip:1", 3_600_010), "ok");
});
