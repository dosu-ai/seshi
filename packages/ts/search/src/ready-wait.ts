/** Requests held while the search index is built (`search.ready_wait`), instead of refused
 * with `503 index_building` at once. */

/** What a held request waits for: the index to have caught up once (search, session
 * listings), or its copy of every owner's change feed to have been read once (`GET
 * /v1/changes/all`), which can come first. */
export type Readiness = "search" | "feed";

/** How often the index is looked at while requests wait (one look for all of them). */
export const READY_POLL_MS = 250;
/** How long before a request's deadline the last look for it is taken, so the index catching
 * up between two polls still answers it. A quarter of a shorter wait. */
export const LAST_LOOK_MS = 25;
/** Requests that may wait at once; the rest are refused at once, as without a wait. Those
 * waiting are let go one per turn of the event loop once the index is ready, so a probe or a
 * new connection waits for at most one of them: on a 5,600-session index a search matching
 * every session took 356 ms. The cap bounds how long the last one waits after that, about
 * 6 seconds for such searches. */
export const MAX_WAITING = 16;

/** A monotonic clock and its timers; a fake one in tests. */
export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export interface ReadyWaitOptions {
  /** How long a request may wait, in milliseconds; 0 refuses at once. */
  waitMs: number;
  /** Whether `what` can be read now. A throw counts as not yet: the index is looked at
   * again, and the requests give up at their deadlines. */
  look: (what: Readiness) => Promise<boolean>;
  clock?: Clock;
}

interface Waiter {
  what: Readiness;
  deadline: number;
  signal: AbortSignal | undefined;
  /** Found ready and queued to be let go. */
  released: boolean;
  settle(ready: boolean): void;
}

/** Holds requests until what they need is ready, their deadline passes, they go away, or it
 * closes. One look at a time serves every request waiting, at most every `READY_POLL_MS`, and
 * once more shortly before each request's deadline. */
export class ReadyWait {
  private readonly waitMs: number;
  private readonly look: (what: Readiness) => Promise<boolean>;
  private readonly clock: Clock;
  private readonly lastLookMs: number;
  /** In arrival order, which is the order they are let go in. */
  private readonly waiters = new Set<Waiter>();
  private readonly queue: Waiter[] = [];
  private timer: unknown;
  private looking = false;
  private draining = false;
  private lastLook = 0;
  private closed = false;

  constructor(options: ReadyWaitOptions) {
    this.waitMs = Math.max(options.waitMs, 0);
    this.look = options.look;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.lastLookMs = Math.min(LAST_LOOK_MS, this.waitMs / 4);
  }

  /** How many requests are waiting. */
  get size(): number {
    return this.waiters.size;
  }

  /** The deadline of a request refused now: `waitMs` from now. */
  deadline(): number {
    return this.clock.now() + this.waitMs;
  }

  /** Wait until `what` is ready (true), or until `deadline`, `signal` aborting, or `close()`
   * (false). False at once without a wait, past the deadline, or with `MAX_WAITING` already
   * waiting. */
  wait(what: Readiness, deadline: number, signal?: AbortSignal): Promise<boolean> {
    const now = this.clock.now();
    if (
      this.closed ||
      !(this.waitMs > 0) ||
      signal?.aborted ||
      now >= deadline ||
      this.waiters.size >= MAX_WAITING
    ) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const give = () => waiter.settle(false);
      const expiry = this.clock.setTimeout(give, deadline - now);
      const waiter: Waiter = {
        what,
        deadline,
        signal,
        released: false,
        settle: (ready) => {
          if (!this.waiters.delete(waiter)) return;
          this.clock.clearTimeout(expiry);
          signal?.removeEventListener("abort", give);
          // The last one gone cancels the next look; one whose deadline set it moves it.
          this.schedule();
          resolve(ready);
        },
      };
      signal?.addEventListener("abort", give, { once: true });
      // The refusal that brought the first one here was a look.
      if (this.waiters.size === 0) this.lastLook = now;
      this.waiters.add(waiter);
      this.schedule();
    });
  }

  /** Let every waiting request go, refused. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.settle(false);
    this.schedule();
  }

  /** Set the next look: `READY_POLL_MS` after the last, or sooner for a request whose deadline
   * comes first. None while a look runs (it sets the next when it ends) or nobody waits. */
  private schedule(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.closed || this.looking) return;
    let due = Number.POSITIVE_INFINITY;
    for (const waiter of this.waiters) {
      if (waiter.released) continue;
      due = Math.min(due, this.lastLook + READY_POLL_MS);
      const last = waiter.deadline - this.lastLookMs;
      if (last > this.lastLook) due = Math.min(due, last);
    }
    if (due === Number.POSITIVE_INFINITY) return;
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = undefined;
        void this.lookNow();
      },
      Math.max(0, due - this.clock.now()),
    );
  }

  private async lookNow(): Promise<void> {
    this.looking = true;
    this.lastLook = this.clock.now();
    try {
      const wanted = new Set<Readiness>();
      for (const waiter of this.waiters) if (!waiter.released) wanted.add(waiter.what);
      for (const what of wanted) {
        let ready = false;
        try {
          ready = await this.look(what);
        } catch {
          // Unreadable for now: looked at again on the next poll.
        }
        if (ready) this.release(what);
      }
    } finally {
      this.looking = false;
      this.schedule();
    }
  }

  private release(what: Readiness): void {
    for (const waiter of this.waiters) {
      if (waiter.what !== what || waiter.released) continue;
      waiter.released = true;
      this.queue.push(waiter);
    }
    this.drain();
  }

  /** Let the next queued request go, then the one after it on a later turn of the event loop:
   * each runs its read when let go, which for SQLite holds the event loop, and a timer turn
   * lets the server take new connections and answer probes between two of them. One past its
   * deadline, gone or closed is refused instead, and the next is let go at once. */
  private drain(): void {
    while (!this.draining) {
      const next = this.queue.shift();
      if (next === undefined) return;
      if (!this.waiters.has(next)) continue;
      if (this.closed || next.signal?.aborted || this.clock.now() > next.deadline) {
        next.settle(false);
        continue;
      }
      next.settle(true);
      this.draining = true;
      this.clock.setTimeout(() => {
        this.draining = false;
        this.drain();
      }, 0);
    }
  }
}
