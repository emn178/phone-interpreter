import { test } from "node:test";
import assert from "node:assert/strict";
import { HostPhones, maskPhone, normalizePhone } from "../src/twilio/hostPhone.ts";

test("only ordinary numbers in the allowed countries are accepted", () => {
  const ok = ["+1", "+886"];
  assert.equal(normalizePhone("+1 (206) 555-0142", ok), "+12065550142");
  assert.equal(normalizePhone("(206) 555-0142", ok), "+12065550142");
  assert.equal(normalizePhone("206.555.0142", ok), "+12065550142");
  assert.equal(normalizePhone("1 206 555 0142", ok), "+12065550142");
  assert.equal(normalizePhone("0912 345 678", ok), "+886912345678");
  assert.equal(normalizePhone("886 912 345 678", ok), "+886912345678");
  assert.equal(normalizePhone("+886912345678", ok), "+886912345678");
  for (const bad of ["1065550142", "9005550142", "+19005550142", "+1206555014", "+886223456789", "+447911123456", "+1206555014x", ""]) {
    assert.equal(normalizePhone(bad, ok), undefined, bad);
  }
  assert.equal(normalizePhone("+12065550142", ["+886"]), undefined);
});

test("a number is never shown whole", () => {
  assert.equal(maskPhone("+12065550142"), "+1…142");
  assert.equal(maskPhone("+886912345678"), "+886…678");
});

test("a page can ring only the number it proved", () => {
  const phones = new HostPhones(30, 1000, 2000, 2);
  assert.equal(phones.provenBy("v"), undefined);
  phones.sent("v", "+12065550142", 0);
  // Not proven yet.
  assert.equal(phones.provenBy("v", 10), undefined);
  assert.equal(phones.toCheck("v", 10), "+12065550142");
  phones.approve("v", 20);
  assert.equal(phones.provenBy("other", 30), undefined);
  assert.equal(phones.provenBy("v", 30), "+12065550142");
  assert.equal(phones.provenBy("v", 2000), "+12065550142");
  assert.equal(phones.provenBy("v", 2100), undefined);
});

test("codes run out of tries and of time, and texts are capped by the day", () => {
  const phones = new HostPhones(2, 1000, 2000, 2);
  phones.sent("v", "+12065550142", 0);
  assert.ok(phones.toCheck("v", 1));
  assert.ok(phones.toCheck("v", 2));
  assert.equal(phones.toCheck("v", 3), undefined);
  phones.sent("w", "+12065550142", 0);
  assert.equal(phones.toCheck("w", 1001), undefined);
  phones.sent("x", "+12065550142", 0);
  phones.toCheck("x", 1);
  phones.approve("x", 2);
  assert.equal(phones.provenBy("x", 2003), undefined);
  const day = Date.UTC(2027, 0, 5);
  assert.equal(phones.allowText(day), true);
  assert.equal(phones.allowText(day), true);
  assert.equal(phones.allowText(day), false);
  assert.equal(phones.allowText(day + 86_400_000), true);
});

test("texts are spaced out: a minute for one number, half a minute for one address", () => {
  const phones = new HostPhones(30, 1000, 2000, 2, 60_000);
  assert.equal(phones.mustWait("+12065550142", "1.2.3.4", 0), 0);
  phones.texted("+12065550142", "1.2.3.4", 0);
  assert.equal(phones.mustWait("+12065550142", "5.6.7.8", 20_000), 40_000);
  // Another number from the same address.
  assert.equal(phones.mustWait("+12065550199", "1.2.3.4", 20_000), 10_000);
  assert.equal(phones.mustWait("+12065550199", "1.2.3.4", 30_000), 0);
  assert.equal(phones.mustWait("+12065550142", "1.2.3.4", 60_000), 0);
});
