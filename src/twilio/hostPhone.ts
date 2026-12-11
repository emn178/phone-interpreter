/**
 * A visitor who plays the restaurant on their own phone. The assistant will ring that phone, so the
 * number has to be theirs: a code is sent to it by text, and only a number whose code came back is called.
 * Numbers live in memory only, for as long as the page that proved them is likely to be open.
 */

/** Country codes that may be texted and called. Anything else is refused before Twilio is asked. */
const COUNTRIES = (process.env.HOST_PHONE_COUNTRIES ?? "+1,+886").split(",").map((c) => c.trim()).filter(Boolean);

/** The number in +country form, or nothing if it is not one this demo will ring. */
export function normalizePhone(input: string, countries = COUNTRIES): string | undefined {
  let n = input.replace(/[\s().-]/g, "");
  // The way people write their own number at home: ten digits in the US, 09... in Taiwan. The two cannot
  // be confused, because a US area code never starts with 0 or 1.
  if (/^[2-9]\d{9}$/.test(n)) n = "+1" + n;
  else if (/^1[2-9]\d{9}$/.test(n)) n = "+" + n;
  else if (/^09\d{8}$/.test(n)) n = "+886" + n.slice(1);
  else if (/^8869\d{8}$/.test(n)) n = "+" + n;
  if (!/^\+\d{8,15}$/.test(n)) return undefined;
  if (!countries.some((c) => n.startsWith(c))) return undefined;
  // North America: ten digits, and no premium-rate or special prefixes.
  if (n.startsWith("+1") && !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(n)) return undefined;
  if (/^\+1(900|976)/.test(n)) return undefined;
  // Taiwan: mobiles only, which is what can receive the text.
  if (n.startsWith("+886") && !/^\+8869\d{8}$/.test(n)) return undefined;
  return n;
}

/** For logs and messages: never the whole number. */
export const maskPhone = (n: string) => `${n.slice(0, n.startsWith("+1") ? 2 : 4)}…${n.slice(-3)}`;

export class HostPhones {
  private pending = new Map<string, { phone: string; at: number; tries: number }>();
  private proven = new Map<string, { phone: string; at: number }>();
  private day = "";
  private texts = 0;

  constructor(
    /** Texts this server will send in a day, whoever asks. */
    private readonly maxTextsPerDay = Number(process.env.MAX_SMS_PER_DAY ?? 30),
    private readonly codeMs = 10 * 60_000,
    private readonly provenMs = 30 * 60_000,
    private readonly maxTries = 5,
    /** The shortest time between two texts to the same number. */
    private readonly gapMs = 60_000,
  ) {}

  private last = new Map<string, number>();

  /**
   * How long this number or this address must still wait before another text, in ms; 0 if it may go now.
   * A minute between texts to one number, half a minute between texts asked for from one address.
   */
  mustWait(phone: string, address: string, now = Date.now()): number {
    const left = (key: string, gap: number) => Math.max(0, (this.last.get(key) ?? -Infinity) + gap - now);
    return Math.max(left(`to:${phone}`, this.gapMs), left(`from:${address}`, this.gapMs / 2));
  }

  /** A text is going out now. */
  texted(phone: string, address: string, now = Date.now()): void {
    for (const [k, at] of this.last) if (now - at > this.gapMs) this.last.delete(k);
    this.last.set(`to:${phone}`, now);
    this.last.set(`from:${address}`, now);
  }

  /** Counts one text against the day. */
  allowText(now = Date.now()): boolean {
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.texts = 0;
    }
    if (this.texts >= this.maxTextsPerDay) return false;
    this.texts++;
    return true;
  }

  /** A code has been sent to this number for this page. */
  sent(view: string, phone: string, now = Date.now()): void {
    this.sweep(now);
    this.pending.set(view, { phone, at: now, tries: 0 });
    this.proven.delete(view);
  }

  /** The number a code typed on this page should be checked against. Each call uses up one try. */
  toCheck(view: string, now = Date.now()): string | undefined {
    const p = this.pending.get(view);
    if (!p || now - p.at > this.codeMs || p.tries >= this.maxTries) return undefined;
    p.tries++;
    return p.phone;
  }

  approve(view: string, now = Date.now()): void {
    const p = this.pending.get(view);
    if (!p) return;
    this.pending.delete(view);
    this.proven.set(view, { phone: p.phone, at: now });
  }

  /**
   * The number proved from the page that holds this id. Good for half an hour, so a visitor can open
   * a second line without a second text; how often the phone is rung is limited where the call is placed.
   */
  provenBy(view: string, now = Date.now()): string | undefined {
    const p = this.proven.get(view);
    return p && now - p.at <= this.provenMs ? p.phone : undefined;
  }

  private sweep(now: number) {
    for (const [k, p] of this.pending) if (now - p.at > this.codeMs) this.pending.delete(k);
    for (const [k, p] of this.proven) if (now - p.at > this.provenMs) this.proven.delete(k);
  }
}
