/** Caps on how much calling this server will do, so a stray caller cannot run up the bill. */
export class UsageLimits {
  private day = "";
  private usedMs = 0;
  /** Calls holding a slot: `live` once their line is open, until then only promised one. */
  private active = new Map<string, { since: number; live: boolean }>();
  private swept = 0;
  /** When each source (an IP address, a phone number) last started calls. */
  private starts = new Map<string, number[]>();

  constructor(
    private readonly maxDailyMinutes = Number(process.env.MAX_DAILY_MINUTES ?? 60),
    readonly maxSessionMinutes = Number(process.env.MAX_SESSION_MINUTES ?? 10),
    private readonly maxConcurrent = 3,
    /** Calls one source may start in an hour, so one person cannot use up the day for everyone. */
    private readonly maxPerSourcePerHour = Number(process.env.MAX_CALLS_PER_SOURCE_PER_HOUR ?? 6),
  ) {}

  private roll() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.usedMs = 0;
    }
  }

  /** Whether a new session may start right now. Calls still running count towards the day. */
  allow(now = Date.now()): boolean {
    this.roll();
    let used = this.usedMs;
    for (const [id, call] of this.active) {
      // A slot promised to a call that never opened its line goes back after a minute and a half.
      if (!call.live && now - call.since > 90_000) this.active.delete(id);
      else if (call.live) used += now - call.since;
    }
    return this.active.size < this.maxConcurrent && used < this.maxDailyMinutes * 60_000;
  }

  /**
   * Takes a slot for a call that is about to connect. Without this, any number of calls placed in
   * the same second would all see a free line, because none of them had opened its line yet.
   */
  reserve(id: string, now = Date.now()): boolean {
    if (!this.allow(now)) return false;
    this.active.set(id, { since: now, live: false });
    return true;
  }

  /** Counts a call started by this source, unless it has started too many in the last hour. */
  allowSource(source: string, now = Date.now(), max = this.maxPerSourcePerHour): boolean {
    const hourAgo = now - 3_600_000;
    if (now - this.swept > 60_000) {
      this.swept = now;
      for (const [key, times] of this.starts) if (times.every((t) => t <= hourAgo)) this.starts.delete(key);
    }
    const recent = (this.starts.get(source) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= max) return false;
    recent.push(now);
    this.starts.set(source, recent);
    return true;
  }

  begin(id: string) {
    this.active.set(id, { since: Date.now(), live: true });
  }

  end(id: string) {
    const call = this.active.get(id);
    if (!call) return;
    this.active.delete(id);
    this.roll();
    if (call.live) this.usedMs += Date.now() - call.since;
  }
}
