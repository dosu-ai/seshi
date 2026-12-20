import { describe, expect, it } from "vitest";
import {
  DEFAULT_CDN_MAX_AGE_MS,
  type Fetch,
  maxAgeMs,
  originUrl,
  readOrigin,
  SETTLE_MARGIN_MS,
  waitForNpm,
} from "./wait-npm";

const REGISTRY = "https://registry.example";

/** A registry origin whose packages list versions from given moments on a fake clock. */
function fakeRegistry(listedAt: Record<string, number>, clock: { t: number }) {
  const requests: { url: string; accept: string }[] = [];
  const fetch: Fetch = async (url, init) => {
    requests.push({ url, accept: init.headers.accept });
    const name = decodeURIComponent(url.slice(REGISTRY.length + 1).replace(/\?write=true$/, ""));
    const headers = { get: (h: string) => (h === "cache-control" ? "public, max-age=300" : null) };
    if (!(name in listedAt)) return { status: 404, headers, json: async () => ({}) };
    const versions = clock.t >= listedAt[name] ? { "1.0.0": {}, "1.1.0": {} } : { "1.0.0": {} };
    return { status: 200, headers, json: async () => ({ versions }) };
  };
  return { fetch, requests };
}

function harness(listedAt: Record<string, number>) {
  const clock = { t: 0 };
  const sleeps: number[] = [];
  const lines: string[] = [];
  const registry = fakeRegistry(listedAt, clock);
  return {
    clock,
    sleeps,
    lines,
    registry,
    options: {
      registry: REGISTRY,
      fetch: registry.fetch,
      now: () => clock.t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock.t += ms;
      },
      log: (line: string) => lines.push(line),
    },
  };
}

describe("readOrigin", () => {
  it("asks the origin, past the CDN, for the full document", async () => {
    const { registry } = harness({ "@dosu/seshi": 0 });
    expect(await readOrigin(registry.fetch, REGISTRY, "@dosu/seshi", "1.1.0")).toEqual({
      listed: true,
      maxAgeMs: 300_000,
    });
    expect(registry.requests).toEqual([
      { url: `${REGISTRY}/@dosu%2fseshi?write=true`, accept: "application/json" },
    ]);
    expect(originUrl(`${REGISTRY}/`, "seshi")).toBe(`${REGISTRY}/seshi?write=true`);
  });

  it("reads 404 as never published and any other failure as an error", async () => {
    const { registry } = harness({});
    expect((await readOrigin(registry.fetch, REGISTRY, "nope", "1.1.0")).listed).toBe(false);
    const headers = { get: () => null };
    const down: Fetch = async () => ({ status: 503, headers, json: async () => ({}) });
    await expect(readOrigin(down, REGISTRY, "x", "1.1.0")).rejects.toThrow("HTTP 503");
    const proxyPage: Fetch = async () => ({ status: 200, headers, json: async () => "<html>" });
    await expect(readOrigin(proxyPage, REGISTRY, "x", "1.1.0")).rejects.toThrow(
      "not a package document",
    );
  });

  it("takes the CDN's max-age from Cache-Control", () => {
    expect(maxAgeMs("public, max-age=300")).toBe(300_000);
    expect(maxAgeMs("max-age=60, public")).toBe(60_000);
    expect(maxAgeMs("public, s-maxage=10")).toBe(DEFAULT_CDN_MAX_AGE_MS);
    expect(maxAgeMs(null)).toBe(DEFAULT_CDN_MAX_AGE_MS);
  });
});

describe("waitForNpm", () => {
  it("waits for the origin to list every package, then for the CDN's max-age", async () => {
    const h = harness({ a: 25_000, b: 5_000 });
    await waitForNpm({ ...h.options, names: ["a", "b"], version: "1.1.0", intervalMs: 10_000 });
    // a is listed on the third read (t=30s); the settle wait starts only then.
    expect(h.sleeps).toEqual([10_000, 10_000, 10_000, 300_000 + SETTLE_MARGIN_MS]);
    expect(h.registry.requests.filter((r) => r.url.endsWith("/b?write=true"))).toHaveLength(2);
    expect(h.lines.at(-1)).toMatch(/waiting 330s for the CDN's copies from before 1\.1\.0/);
  });

  it("skips the settle wait when asked", async () => {
    const h = harness({ a: 0 });
    await waitForNpm({ ...h.options, names: ["a"], version: "1.1.0", settle: false });
    expect(h.sleeps).toEqual([]);
  });

  it("keeps polling through registry errors, and names what is missing at the timeout", async () => {
    const h = harness({ a: 0 });
    await expect(
      waitForNpm({
        ...h.options,
        names: ["a", "gone"],
        version: "1.1.0",
        timeoutMs: 30_000,
        intervalMs: 10_000,
      }),
    ).rejects.toThrow(
      "after 30s the registry still does not list 1.1.0 of gone (1.1.0 not listed yet)",
    );
  });
});
