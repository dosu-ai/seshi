import { describe, expect, it } from "vitest";
import {
  type Clock,
  LAST_LOOK_MS,
  MAX_WAITING,
  READY_POLL_MS,
  type Readiness,
  ReadyWait,
} from "./ready-wait";

/** A clock that moves only when the test moves it, running each timer due on the way (and
 * the promise callbacks each one starts) before the next. */
class FakeClock implements Clock {
  private time = 0;
  private next = 0;
  private readonly timers = new Map<number, { at: number; run: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(run: () => void, ms: number): unknown {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + Math.max(0, ms), run });
    return id;
  }

  clearTimeout(timer: unknown): void {
    this.timers.delete(timer as number);
  }

  /** Timers set and not yet run or cleared. */
  get pending(): number {
    return this.timers.size;
  }

  /** Move the clock by `ms`: each timer due by then runs at its own time, in order. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      await settle();
      let first: [number, { at: number; run: () => void }] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= end && (first === undefined || entry[1].at < first[1].at)) {
          first = entry;
        }
      }
      if (first === undefined) break;
      this.timers.delete(first[0]);
      this.time = Math.max(this.time, first[1].at);
      first[1].run();
    }
    this.time = end;
  }

  /** Run the next timer, moving the clock to it if it is later, and what it starts. */
  async step(): Promise<void> {
    await settle();
    let first: [number, { at: number; run: () => void }] | undefined;
    for (const entry of this.timers) {
      if (first === undefined || entry[1].at < first[1].at) first = entry;
    }
    if (first === undefined) throw new Error("no timer to run");
    this.timers.delete(first[0]);
    this.time = Math.max(this.time, first[1].at);
    first[1].run();
    await settle();
  }

  /** Move the clock without running timers: the event loop held by synchronous work. */
  block(ms: number): void {
    this.time += ms;
  }
}

/** Let promise callbacks run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate(waitMs: number, look: (what: Readiness) => Promise<boolean>) {
  const clock = new FakeClock();
  const looks: Readiness[] = [];
  const waits = new ReadyWait({
    waitMs,
    clock,
    look: (what) => {
      looks.push(what);
      return look(what);
    },
  });
  /** Wait for `what` from now, recording when it was answered. */
  const hold = (what: Readiness = "search", signal?: AbortSignal) => {
    const outcome: { ready?: boolean; at?: number } = {};
    const done = waits.wait(what, waits.deadline(), signal).then((ready) => {
      outcome.ready = ready;
      outcome.at = clock.now();
      return ready;
    });
    return { outcome, done };
  };
  return { clock, waits, looks, hold };
}

describe("ReadyWait", () => {
  it("answers a request once the index is ready, one look for all of them", async () => {
    let ready = false;
    const { clock, looks, hold } = gate(10_000, async () => ready);
    const held = Array.from({ length: 5 }, () => hold());
    await clock.advance(READY_POLL_MS);
    expect(looks).toHaveLength(1);
    expect(held.every((h) => h.outcome.ready === undefined)).toBe(true);
    ready = true;
    await clock.advance(READY_POLL_MS);
    expect(looks).toHaveLength(2);
    expect(await Promise.all(held.map((h) => h.done))).toEqual([true, true, true, true, true]);
  });

  it("lets the requests go one per turn of the event loop, in the order they came", async () => {
    const { clock, hold } = gate(10_000, async () => true);
    const held = Array.from({ length: 4 }, () => hold());
    await clock.advance(READY_POLL_MS - 1);
    await clock.step();
    // The look found it ready: the first goes now, each of the others on a later turn (a 0 ms
    // timer), so a probe or a new connection is served between two of their reads.
    expect(held.map((h) => h.outcome.ready)).toEqual([true, undefined, undefined, undefined]);
    await clock.step();
    expect(held.map((h) => h.outcome.ready)).toEqual([true, true, undefined, undefined]);
    await clock.step();
    await clock.step();
    expect(held.map((h) => h.outcome)).toEqual(
      held.map(() => ({ ready: true, at: READY_POLL_MS })),
    );
  });

  it("refuses one queued to go whose client went away, and lets the next go at once", async () => {
    const { clock, hold } = gate(10_000, async () => true);
    const first = hold();
    const gone = new AbortController();
    const abandoned = hold("search", gone.signal);
    const third = hold();
    await clock.advance(READY_POLL_MS - 1);
    await clock.step();
    expect(first.outcome.ready).toBe(true);
    gone.abort();
    await settle();
    expect(abandoned.outcome.ready).toBe(false);
    await clock.step();
    expect(third.outcome.ready).toBe(true);
  });

  it("refuses one queued to go past its deadline", async () => {
    const { clock, hold } = gate(1_000, async () => true);
    const a = hold();
    const b = hold();
    await clock.advance(READY_POLL_MS - 1);
    await clock.step();
    expect(a.outcome.ready).toBe(true);
    // The first one's read holds the event loop past the second's deadline.
    clock.block(1_000);
    await clock.step();
    expect(b.outcome).toEqual({ ready: false, at: 1_250 });
  });

  it("looks once more shortly before a deadline, so readiness between polls still answers", async () => {
    let ready = false;
    const { clock, looks, hold } = gate(100, async () => ready);
    const held = hold();
    await clock.advance(30);
    ready = true;
    await clock.advance(70);
    // Not 250 ms later, past the deadline: the last look came LAST_LOOK_MS before it.
    expect(held.outcome).toEqual({ ready: true, at: 100 - LAST_LOOK_MS });
    expect(looks).toHaveLength(1);
  });

  it("refuses at the deadline when a look finds it ready only after the deadline", async () => {
    const { clock, hold } = gate(60, async () => {
      // The look itself holds the event loop past the deadline (a long synchronous read).
      clock.block(160);
      return true;
    });
    const held = hold();
    await clock.advance(1_000);
    expect(held.outcome.ready).toBe(false);
  });

  it("refuses at the deadline, at once without a wait, and past the most waiting", async () => {
    const { clock, hold } = gate(1_000, async () => false);
    const held = Array.from({ length: MAX_WAITING + 2 }, () => hold());
    await settle();
    expect(held.slice(MAX_WAITING).map((h) => h.outcome)).toEqual([
      { ready: false, at: 0 },
      { ready: false, at: 0 },
    ]);
    await clock.advance(1_000);
    expect(held.slice(0, MAX_WAITING).every((h) => h.outcome.ready === false)).toBe(true);
    expect(held[0]?.outcome.at).toBe(1_000);
    expect(clock.pending).toBe(0);

    const none = gate(0, async () => true);
    const at = none.hold();
    await settle();
    expect(at.outcome).toEqual({ ready: false, at: 0 });
    expect(none.looks).toHaveLength(0);
  });

  it("forgets a request that goes away: no callback left behind, no look once none waits", async () => {
    const { clock, waits, looks, hold } = gate(60_000, async () => false);
    for (let n = 0; n < 60; n++) {
      const gone = new AbortController();
      const h = hold("search", gone.signal);
      await clock.advance(10);
      gone.abort();
      expect(await h.done).toBe(false);
      expect(waits.size).toBe(0);
      // Its deadline timer and the next look are cancelled with it.
      expect(clock.pending).toBe(0);
    }
    // 600 ms passed with a request waiting at every moment of it but never at a look.
    expect(looks).toHaveLength(0);
    await clock.advance(10 * READY_POLL_MS);
    expect(looks).toHaveLength(0);
  });

  it("runs one look at a time: one that hangs starts no other, and requests still give up", async () => {
    const hung = Promise.withResolvers<boolean>();
    const { clock, waits, looks, hold } = gate(1_000, () => hung.promise);
    const first = hold();
    await clock.advance(READY_POLL_MS);
    expect(looks).toHaveLength(1);
    const second = hold();
    await clock.advance(5 * READY_POLL_MS);
    expect(looks).toHaveLength(1);
    expect(first.outcome).toEqual({ ready: false, at: 1_000 });
    expect(second.outcome).toEqual({ ready: false, at: 1_250 });
    expect(waits.size).toBe(0);
    hung.resolve(true);
    await clock.advance(READY_POLL_MS);
    expect(looks).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });

  it("looks again after a look that throws", async () => {
    let n = 0;
    const { clock, hold } = gate(10_000, async () => {
      if (++n === 1) throw new Error("unreadable for now");
      return true;
    });
    const held = hold();
    await clock.advance(2 * READY_POLL_MS);
    expect(held.outcome).toEqual({ ready: true, at: 2 * READY_POLL_MS });
  });

  it("waits for the feed on the feed's readiness, and for search on search's", async () => {
    const ready = { search: false, feed: false };
    const { clock, looks, hold } = gate(10_000, async (what) => ready[what]);
    const search = hold("search");
    const feed = hold("feed");
    ready.feed = true;
    await clock.advance(READY_POLL_MS);
    expect(looks).toEqual(["search", "feed"]);
    expect(feed.outcome.ready).toBe(true);
    expect(search.outcome.ready).toBeUndefined();
    ready.search = true;
    await clock.advance(READY_POLL_MS);
    // Only search is looked at now: nobody waits for the feed.
    expect(looks).toEqual(["search", "feed", "search"]);
    expect(search.outcome.ready).toBe(true);
  });

  it("lets every request go, refused, on close", async () => {
    const { clock, waits, hold } = gate(10_000, async () => false);
    const held = Array.from({ length: 3 }, () => hold());
    await clock.advance(READY_POLL_MS);
    waits.close();
    expect(await Promise.all(held.map((h) => h.done))).toEqual([false, false, false]);
    expect(clock.pending).toBe(0);
    const after = hold();
    expect(await after.done).toBe(false);
  });
});
