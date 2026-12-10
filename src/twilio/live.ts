/**
 * The call as it happens, for the web page that started it: who said what, a translation
 * of the lines its visitor cannot read, where the business call stands, and the result.
 *
 * A feed is opened when the page asks for a call token and is reachable only by the random
 * id handed back with that token, so nobody else can watch the call.
 */
import { randomUUID } from "node:crypto";
import type { CallResult } from "../core/notes.ts";
import type { SessionStatus } from "../core/session.ts";

/** Which part the page's visitor plays: the customer who phones the assistant, or the restaurant it rings. */
export type Flow = "customer" | "restaurant";

export type LiveEvent =
  | { type: "setup"; flow: Flow }
  | { type: "line"; id: number; who: "caller" | "business" | "agent->caller" | "agent->business"; text: string; lang?: string }
  | { type: "translation"; id: number; text: string }
  /** The listener talked over line `id`: only `heard` of it was played. */
  | { type: "cut"; id: number; heard: string }
  | ({ type: "status" } & SessionStatus)
  /** The business call can now be played back from `url`. */
  | { type: "recording"; url: string }
  | ({ type: "result" } & CallResult);

export class LiveFeed {
  private events: LiveEvent[] = [];
  private listeners = new Set<(e: LiveEvent) => void>();
  private lines = 0;
  /** Set once a call has taken this feed, so the id cannot start a second one. */
  claimed = false;

  nextLineId(): number {
    return ++this.lines;
  }

  push(event: LiveEvent): void {
    this.events.push(event);
    for (const l of this.listeners) l(event);
  }

  /** Sends everything so far, then each new event. Returns the way to stop. */
  subscribe(listener: (e: LiveEvent) => void): () => void {
    for (const e of this.events) listener(e);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export class LiveHub {
  private feeds = new Map<string, { feed: LiveFeed; expires: number }>();

  constructor(private readonly keepMs: number) {}

  private sweep(now: number) {
    for (const [id, f] of this.feeds) if (f.expires < now) this.feeds.delete(id);
  }

  /** Opens a feed and returns its id. */
  open(now = Date.now()): string {
    this.sweep(now);
    const id = randomUUID();
    this.feeds.set(id, { feed: new LiveFeed(), expires: now + this.keepMs });
    return id;
  }

  get(id: string | undefined, now = Date.now()): LiveFeed | undefined {
    if (!id) return undefined;
    const f = this.feeds.get(id);
    return f && f.expires >= now ? f.feed : undefined;
  }

  /** Test aid: takes the newest feed no call has used yet, so a phone call can be watched too. */
  claimLatest(now = Date.now()): string | undefined {
    const free = [...this.feeds].filter(([, f]) => !f.feed.claimed && f.expires >= now).pop();
    if (!free) return undefined;
    free[1].feed.claimed = true;
    return free[0];
  }

  /** Marks the feed as belonging to a call. False when the id is unknown or already used. */
  claim(id: string | undefined, now = Date.now()): boolean {
    const feed = this.get(id, now);
    if (!feed || feed.claimed) return false;
    feed.claimed = true;
    return true;
  }
}
