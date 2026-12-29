import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerlessBucket } from "./open";
import { runUpkeep } from "./upkeep";

const MINUTE = 60_000;

let dir: string;
let clock: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-upkeep-"));
  clock = Date.parse("2026-12-29T09:00:00.000Z");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A bucket whose index takes `buildMs` to fail while `full`, with its state under `state`. */
function machine(state: string, buildMs = 0) {
  const disk = { full: true };
  const builds: number[] = [];
  const bucket = {
    paths: { dir: state },
    instance: {
      config: { search: { interval: 15_000 } },
      search: {
        catchUp: async () => {
          builds.push(clock);
          if (!disk.full) return { indexed: 1, removed: 0 };
          clock += buildMs;
          throw new Error("disk I/O error");
        },
      },
    },
  } as unknown as ServerlessBucket;
  /** The daemon's ticks, a minute apart, for `minutes`: how many minutes in each build began. */
  const ticks = async (minutes: number) => {
    const from = clock;
    builds.length = 0;
    for (let n = 0; n < minutes; n++) {
      clock = Math.max(clock, from + n * MINUTE);
      // The daemon logs a state file that cannot be written, and ticks on.
      await runUpkeep(bucket, { now: () => new Date(clock) }).catch(() => undefined);
    }
    clock = Math.max(clock, from + minutes * MINUTE);
    return builds.map((at) => (at - from) / MINUTE);
  };
  return { disk, ticks };
}

/** The daily jobs just ran, so only the search job is due. */
function onlySearch(state: string): void {
  const now = new Date(clock + 7 * 24 * 60 * MINUTE).toISOString();
  writeFileSync(
    join(state, "upkeep.json"),
    JSON.stringify({ last: { sweep: now, records: now, storage: now } }),
  );
}

describe("runUpkeep", () => {
  it("waits longer after each failed index build, at most an hour, until one works", async () => {
    onlySearch(dir);
    const { disk, ticks } = machine(dir);
    expect(await ticks(240)).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183]);
    disk.full = false;
    // The build due at 243 works, and every tick after it runs again.
    expect(await ticks(6)).toEqual([3, 4, 5]);
    disk.full = true;
    // A success resets the wait.
    expect(await ticks(8)).toEqual([0, 1, 3, 7]);
  });

  it("counts the wait from when the build failed, not from when it began", async () => {
    onlySearch(dir);
    const { ticks } = machine(dir, 3 * MINUTE);
    // Fails at 3, 7 and 12, and waits 1, 2 and 4 minutes from there.
    expect(await ticks(16)).toEqual([0, 4, 9]);
  });

  it("waits as long when the full disk refuses the state file too", async () => {
    // A file where the state folder should be: nothing can be written under it.
    const state = join(dir, "state");
    writeFileSync(state, "");
    const { disk, ticks } = machine(state);
    expect(await ticks(8)).toEqual([0, 1, 3, 7]);
    // Room again: the state is written, and the next ticks go by it.
    rmSync(state);
    disk.full = false;
    expect(await ticks(9)).toEqual([7, 8]);
    expect(JSON.parse(readFileSync(join(state, "upkeep.json"), "utf8")).failures.search).toBe(
      undefined,
    );
  });
});
