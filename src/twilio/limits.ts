/** Caps on how much calling this server will do, so a stray caller cannot run up the bill. */
export class UsageLimits {
  private day = "";
  private usedMs = 0;
  private active = new Map<string, number>();

  constructor(
    private readonly maxDailyMinutes = Number(process.env.MAX_DAILY_MINUTES ?? 120),
    readonly maxSessionMinutes = Number(process.env.MAX_SESSION_MINUTES ?? 10),
    private readonly maxConcurrent = 3,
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
