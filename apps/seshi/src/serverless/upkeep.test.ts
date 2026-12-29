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

/** A bucket whose index takes `buildMs` to fail while `full`, with its state under `state`,
 * calling `during` in each build. */
function machine(state: string, buildMs = 0, during = () => {}) {
  const disk = { full: true };
  const builds: number[] = [];
  const bucket = {
    paths: { dir: state },
    instance: {
      config: { search: { interval: 15_000 } },
      search: {
        catchUp: async () => {
          builds.push(clock);
          during();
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

const stateOf = (state: string) => JSON.parse(readFileSync(join(state, "upkeep.json"), "utf8"));

describe("runUpkeep", () => {
  it("waits longer after each failed index build, at most four minutes, until one works", async () => {
    onlySearch(dir);
    const { disk, ticks } = machine(dir);
    expect(await ticks(20)).toEqual([0, 1, 3, 7, 11, 15, 19]);
    disk.full = false;
    // The build due at 23 works, and every tick after it runs again.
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

  it("counts a build as failed until it works, so one that ends the process waits too", async () => {
    onlySearch(dir);
    const during: unknown[] = [];
    const { disk, ticks } = machine(dir, 0, () => during.push(stateOf(dir).search_failures));
    disk.full = false;
    expect(await ticks(2)).toEqual([0, 1]);
    expect(during).toEqual([1, 1]);
    expect(stateOf(dir).search_failures).toBeUndefined();
  });

  it("starts no build while the disk has no room for the state file", async () => {
    // A file where the state folder should be: nothing can be written under it.
    const state = join(dir, "state");
    writeFileSync(state, "");
    const { disk, ticks } = machine(state);
    expect(await ticks(5)).toEqual([]);
    rmSync(state);
    disk.full = false;
    expect(await ticks(2)).toEqual([0, 1]);
  });
});
