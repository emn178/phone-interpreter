import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * An optional code that a visitor must give before the page will place a call or show the phone
 * number. It keeps passers-by from spending the demo's phone credit; it is shared with everyone
 * invited, so it is not an identity, and the usage limits still apply behind it.
 */
export class AccessGate {
  /** When each source last got the code wrong. */
  private misses = new Map<string, number[]>();

  constructor(
    private readonly code = (process.env.ACCESS_CODE ?? "").trim(),
    private readonly maxMissesPerHour = 10,
  ) {}

  /** False when no code is set: the page is open to anyone. */
  get locked(): boolean {
    return this.code.length > 0;
  }

  /** "blocked" once a source has guessed wrong too often; further guesses are not even looked at. */
  check(given: string | undefined, source: string, now = Date.now()): "ok" | "wrong" | "blocked" {
    if (!this.locked) return "ok";
    const recent = (this.misses.get(source) ?? []).filter((t) => t > now - 3_600_000);
    if (recent.length >= this.maxMissesPerHour) return "blocked";
    // Compared as digests, so neither the length nor how many leading characters match shows in the timing.
    if (given && timingSafeEqual(digest(given.trim()), digest(this.code))) return "ok";
    // An empty guess is the page asking whether it is locked, not an attempt.
    if (given) {
      recent.push(now);
      this.misses.set(source, recent);
      if (this.misses.size > 5000) for (const [k, v] of this.misses) if (v.every((t) => t <= now - 3_600_000)) this.misses.delete(k);
    }
    return "wrong";
  }
}
