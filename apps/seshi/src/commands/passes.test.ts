import type { HeldUploaderLock, PassSummary, Uploader } from "@seshi/capture";
import { describe, expect, it } from "vitest";
import { passUntilSettled, sendInBatches } from "./passes";

const lock = { beat: () => true } as unknown as HeldUploaderLock;

function summary(extra: Partial<PassSummary>): PassSummary {
  return { taken: 0, found: 0, uploaded: 0, retracted: 0, failed: 0, queued: 0, ...extra };
}

function uploader(passes: Partial<PassSummary>[]): { uploader: Uploader; calls: () => number } {
  let i = 0;
  return {
    uploader: {
      pass: async () => summary(passes[Math.min(i++, passes.length - 1)] ?? {}),
    } as unknown as Uploader,
    calls: () => i,
  };
}

describe("passUntilSettled", () => {
  it("stops at the first pass that sends nothing", async () => {
    const u = uploader([{ uploaded: 3 }, { uploaded: 0 }, { uploaded: 5 }]);
    await passUntilSettled(u.uploader, lock, new Set(["a"]));
    expect(u.calls()).toBe(2);
  });

  it("hands each pass what it admits, for the pass to judge again", async () => {
    const given: unknown[] = [];
    const u = {
      pass: async (options: { admits?: unknown }) => {
        given.push(options.admits);
        return summary({});
      },
    } as unknown as Uploader;
    const admits = () => true;
    await sendInBatches(u, lock, ["a", "b"], { batch: 1, admits });
    expect(given).toEqual([admits, admits]);
  });

  it("waits out a busy server as long as it asks, without counting those passes", async () => {
    const u = uploader([
      { uploaded: 0, busyMs: 2000 },
      { uploaded: 4, busyMs: 2000 },
      { uploaded: 1 },
      { uploaded: 0 },
    ]);
    let clock = 0;
    const slept: number[] = [];
    const seen: PassSummary[] = [];
    await passUntilSettled(u.uploader, lock, new Set(["a"]), {
      maxPasses: 2,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      onPass: (s) => void seen.push(s),
    });
    expect(slept).toEqual([2000, 2000]);
    expect(u.calls()).toBe(4);
    expect(seen.map((s) => s.uploaded)).toEqual([0, 4, 1, 0]);
  });

  it("gives up on a server busy for longer than its window", async () => {
    let clock = 0;
    const u = uploader([{ uploaded: 0, busyMs: 60_000 }]);
    await passUntilSettled(u.uploader, lock, new Set(["a"]), {
      busyWindowMs: 150_000,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(u.calls()).toBe(4);
  });

  it("adds up to a quarter more to the wait the server asked for", async () => {
    let clock = 0;
    const slept: number[] = [];
    const u = uploader([{ uploaded: 0, busyMs: 2000 }, { uploaded: 0 }]);
    await passUntilSettled(u.uploader, lock, new Set(["a"]), {
      now: () => clock,
      random: () => 0.5,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    expect(slept).toEqual([2250]);
  });

  it("beats the lock through a long wait, and stops when another uploader took it over", async () => {
    let clock = 0;
    let beats = 0;
    const slept: number[] = [];
    const held = { beat: () => ++beats < 4 } as unknown as HeldUploaderLock;
    const u = uploader([{ uploaded: 0, busyMs: 10 * 60_000 }]);
    await passUntilSettled(u.uploader, held, new Set(["a"]), {
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    // One beat before the pass, then one per 30 s of the wait until a beat fails.
    expect(slept).toEqual([30_000, 30_000, 30_000]);
    expect(u.calls()).toBe(1);
  });

  it("stops waiting on a busy server once cancelled, and shares one window across calls", async () => {
    const u = uploader([{ uploaded: 0, busyMs: 60_000 }]);
    let clock = 0;
    const abort = new AbortController();
    await passUntilSettled(u.uploader, lock, new Set(["a"]), {
      now: () => clock,
      random: () => 0,
      signal: abort.signal,
      sleep: async (ms) => {
        clock += ms;
        if (clock >= 3000) abort.abort();
      },
    });
    expect(clock).toBe(3000);
    expect(u.calls()).toBe(1);

    const late = uploader([{ uploaded: 0, busyMs: 60_000 }]);
    clock = 10_000;
    await passUntilSettled(late.uploader, lock, new Set(["a"]), {
      now: () => clock,
      random: () => 0,
      giveUpAt: 10_000,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(clock).toBe(10_000);
  });
});

describe("sendInBatches", () => {
  const keys = Array.from({ length: 25 }, (_, i) => `s${i}`);

  it("sends every batch in order, reporting each", async () => {
    const batches: string[][] = [];
    const u = {
      pass: async ({ only }: { only: ReadonlySet<string> }) => {
        const last = batches.at(-1);
        // A batch's second pass finds nothing left.
        if (last && last.join() === [...only].join()) return summary({});
        batches.push([...only]);
        return summary({ uploaded: only.size });
      },
    } as unknown as Uploader;
    const done: number[] = [];
    const result = await sendInBatches(u, lock, keys, {
      batch: 10,
      onBatch: (n) => void done.push(n),
    });
    expect(result).toEqual({ sent: 25, gaveUp: false });
    expect(batches.map((b) => b.length)).toEqual([10, 10, 5]);
    expect(batches.flat()).toEqual(keys);
    expect(done).toEqual([10, 20, 25]);
  });

  it("counts the busy window from the last session sent, so a long backfill is not cut short", async () => {
    let clock = 0;
    let call = 0;
    // Each batch: busy for 20 minutes, then sends, then finds nothing left. Two hours in all,
    // far past one 30-minute window, but the server never refuses for a whole window.
    const u = {
      pass: async () => {
        const step = call++ % 3;
        return summary(step === 0 ? { busyMs: 20 * 60_000 } : step === 1 ? { uploaded: 10 } : {});
      },
    } as unknown as Uploader;
    const result = await sendInBatches(
      u,
      lock,
      Array.from({ length: 60 }, (_, i) => `s${i}`),
      {
        batch: 10,
        now: () => clock,
        random: () => 0,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(result).toEqual({ sent: 60, gaveUp: false });
    expect(clock).toBe(6 * 20 * 60_000);
  });

  it("stops sending once the server has been busy for a whole window, leaving the rest", async () => {
    let clock = 0;
    const u = uploader([{ uploaded: 10 }, { uploaded: 0 }, { busyMs: 60_000 }]);
    const done: number[] = [];
    const result = await sendInBatches(u.uploader, lock, keys, {
      batch: 10,
      busyWindowMs: 5 * 60_000,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        clock += ms;
      },
      onBatch: (n) => void done.push(n),
    });
    expect(result).toEqual({ sent: 10, gaveUp: true });
    // The first batch, then one window of waiting on the second; the third is never tried.
    expect(done).toEqual([10]);
    expect(clock).toBe(5 * 60_000);
    expect(u.calls()).toBe(2 + 6);
  });

  it("moves the window when a pass inside a batch sends, not only between batches", async () => {
    let clock = 0;
    // Busy 25 minutes, sends some, then busy 25 minutes more, then the rest goes.
    const u = uploader([
      { busyMs: 25 * 60_000 },
      { uploaded: 5, busyMs: 25 * 60_000 },
      { uploaded: 5 },
      { uploaded: 0 },
    ]);
    const result = await sendInBatches(u.uploader, lock, keys.slice(0, 10), {
      batch: 10,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(result).toEqual({ sent: 10, gaveUp: false });
    expect(clock).toBe(50 * 60_000);
  });

  it("stops when another uploader takes the lock over, without saying the server is busy", async () => {
    let beats = 0;
    // Held through the first batch's passes, then taken over.
    const lost = { beat: () => ++beats <= 3 } as unknown as HeldUploaderLock;
    const u = uploader([{ uploaded: 10 }, { uploaded: 0 }]);
    const done: number[] = [];
    const result = await sendInBatches(u.uploader, lost, keys, {
      batch: 10,
      onBatch: (n) => void done.push(n),
    });
    expect(result).toEqual({ sent: 10, gaveUp: false, lockLost: true });
    // The first batch is reported; the second sends nothing and none after it is tried.
    expect(done).toEqual([10]);
    expect(u.calls()).toBe(2);
  });
});
