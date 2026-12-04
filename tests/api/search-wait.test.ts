/** Searches held while the index builds (`search.ready_wait`) must not hold the server once it
 * is ready: with SQLite each search's read blocks the event loop, so the held ones are let go
 * one per turn of it, and a probe on another connection is answered between two of them. Over
 * real sockets, from another process, as a load balancer's probe would be. */

import { createApp } from "@seshi/api";
import { SearchService, SqliteIndex } from "@seshi/search";
import { afterEach, describe, expect, it } from "vitest";
import { tempStore, testInstance } from "../tooling/instance";

const TOKEN = "local-test-key";
/** How long each search's read holds the event loop: a search matching every session of a
 * 5,600-session index took 150 to 356 ms. */
const READ_MS = 100;
const HELD = 8;

/** Another process that asks `url` every 10 ms for `forMs`, and prints `up` once it has its
 * first answer, then the slowest answer's time in milliseconds when done. */
const PROBE = `
const url = process.env.PROBE_URL;
const end = performance.now() + Number(process.env.PROBE_FOR_MS);
await fetch(url);
console.log("up");
let slowest = 0;
while (performance.now() < end) {
  const started = performance.now();
  const response = await fetch(url);
  await response.text();
  slowest = Math.max(slowest, performance.now() - started);
  await Bun.sleep(10);
}
console.log(Math.round(slowest));
`;

const spin = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // A synchronous read, as bun:sqlite's are.
  }
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("searches held while the index builds", () => {
  it("are let go so that /healthz on another connection answers between their reads", async () => {
    const tmp = tempStore();
    cleanups.push(tmp.cleanup);
    const index = new SqliteIndex({ path: ":memory:", deployment: "d", events: ["user"] });
    const query = index.query.bind(index);
    const state = index.state.bind(index);
    let refused = 0;
    index.state = async () => {
      const now = await state();
      if (now.ready_at === undefined) refused++;
      return now;
    };
    let reads = 0;
    index.query = async (options) => {
      reads++;
      spin(READ_MS);
      return query(options);
    };
    const search = new SearchService({
      store: tmp.store,
      deployment: "d",
      settings: { events: ["user"] },
      open: async () => index,
      verify: false,
      readyWaitMs: 10_000,
    });
    const instance = testInstance({
      store: tmp.store,
      tokens: [{ token: TOKEN, owner: "alice" }],
      search,
    });
    cleanups.push(() => instance.close());
    const app = createApp(instance);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: app.fetch,
    });
    cleanups.push(() => server.stop(true));

    const held = Array.from({ length: HELD }, () =>
      fetch(new URL("/v1/search?q=upgrade", server.url), {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    const probe = Bun.spawn([process.execPath, "-e", PROBE], {
      env: {
        ...process.env,
        PROBE_URL: new URL("/healthz", server.url).href,
        PROBE_FOR_MS: String(HELD * READ_MS + 1_000),
      },
      stdout: "pipe",
    });
    cleanups.push(() => probe.kill());
    const lines = probe.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let out = "";
    while (!out.includes("up\n")) {
      const { value, done } = await lines.read();
      if (done) throw new Error(`the probe stopped: ${out}`);
      out += value;
    }
    // Each held search was refused once (one look at the index's state) before it waited.
    for (let n = 0; n < 200 && refused < HELD; n++) await Bun.sleep(5);
    expect(refused).toBe(HELD);

    await index.passDone(await index.generation(), "2026-11-14T09:00:00Z");
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(HELD).fill(200));
    expect(reads).toBe(HELD);
    for (;;) {
      const { value, done } = await lines.read();
      if (done) break;
      out += value;
    }
    const slowest = Number(out.trim().split("\n").at(-1));
    if (process.env.SESHI_REPORT_PROBE) console.log(`slowest /healthz: ${slowest} ms`);
    // Let go together, the probe waits for all eight reads (800 ms); one per turn, for one.
    expect(slowest).toBeLessThan(3 * READ_MS);
  });
});
