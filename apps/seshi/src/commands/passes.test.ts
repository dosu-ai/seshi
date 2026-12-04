import type { HeldUploaderLock, PassSummary, Uploader } from "@seshi/capture";
import { describe, expect, it } from "vitest";
import { passUntilSettled } from "./passes";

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
