import { test } from "node:test";
import assert from "node:assert/strict";
import { DirectiveParser, type Directive } from "../src/core/directives.ts";

function parse(chunks: string[]): Directive[] {
  const out: Directive[] = [];
  const p = new DirectiveParser((d) => out.push(d));
  for (const c of chunks) p.push(c);
  p.end();
  return out;
}

/** Joins consecutive speech chunks so tests do not depend on how the stream was split. */
function merged(ds: Directive[]): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const d of ds) {
    if (d.type === "say") cur += d.text;
    else if (d.type === "sayEnd") {
      lines.push(`${d.to}: ${cur}`);
      cur = "";
    } else lines.push(`do: ${d.name}${d.arg ? " " + d.arg : ""}`);
  }
  return lines;
}

test("routes each line to the party named by its tag", () => {
  const out = parse(["@business One moment please.\n@caller 他們只有星期五有空，可以嗎？\n"]);
  assert.deepEqual(merged(out), ["business: One moment please.", "caller: 他們只有星期五有空，可以嗎？"]);
});

test("gives the same result however the stream is split", () => {
  const text = "@caller Calling now.\n@do dial paper_crane_clinic\n@business Hello, I am an AI assistant.";
  const whole = merged(parse([text]));
  const byChar = merged(parse([...text]));
  assert.deepEqual(byChar, whole);
  assert.deepEqual(whole, ["caller: Calling now.", "do: dial paper_crane_clinic", "business: Hello, I am an AI assistant."]);
});

test("starts speaking before the line is finished", () => {
  const out: Directive[] = [];
  const p = new DirectiveParser((d) => out.push(d));
  p.push("@caller Hello th");
  assert.deepEqual(out, [{ type: "say", to: "caller", text: "Hello th" }]);
});

test("never speaks untagged or unknown-tag text", () => {
  const out = parse(["Sure, here is my plan.\n@nobody hi\n@caller Hi.\n"]);
  assert.deepEqual(merged(out), ["caller: Hi."]);
});

test("an action without an argument still fires", () => {
  assert.deepEqual(merged(parse(["@do end"])), ["do: end"]);
  assert.deepEqual(merged(parse(["@do hangup_business\n"])), ["do: hangup_business"]);
});

test("a tag with no words produces no utterance", () => {
  assert.deepEqual(merged(parse(["@caller \n@caller Hi\n"])), ["caller: Hi"]);
});
