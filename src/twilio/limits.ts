/** Caps on how much calling this server will do, so a stray caller cannot run up the bill. */
export class UsageLimits {
  private day = "";
  private usedMs = 0;
  private active = new Map<string, number>();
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

  /** Whether a new session may start right now. */
  allow(): boolean {
    this.roll();
    return this.active.size < this.maxConcurrent && this.usedMs < this.maxDailyMinutes * 60_000;
  }

  /** Counts a call started by this source, unless it has started too many in the last hour. */
  allowSource(source: string, now = Date.now()): boolean {
    const hourAgo = now - 3_600_000;
    for (const [key, times] of this.starts) if (times.every((t) => t <= hourAgo)) this.starts.delete(key);
    const recent = (this.starts.get(source) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= this.maxPerSourcePerHour) return false;
    recent.push(now);
    this.starts.set(source, recent);
    return true;
  }

  begin(id: string) {
    this.active.set(id, Date.now());
  }

  end(id: string) {
    const started = this.active.get(id);
    if (started === undefined) return;
    this.active.delete(id);
    this.roll();
    this.usedMs += Date.now() - started;
  }
}
