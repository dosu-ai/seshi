import { describe, expect, it } from "vitest";
import { priceJson, pricesChanged, priceTable } from "./prices";

/** An invented catalogue in the shape of Tokedex's compiled.v1.json. */
function catalogue() {
  const rates = (input: string, output: string) => ({
    input,
    output,
    cachedInput: "0.1",
    cacheWrite: null,
    cacheWriteLong: null,
    tiers: [],
    toolCalls: {},
  });
  return {
    compiled: {
      deployments: [
        { endpointId: "acme-chat--m1", providerId: "acme", upstreamModelId: "m1-2026-01-01" },
        // A second deployment of the same endpoint: kept once.
        { endpointId: "acme-chat--m1", providerId: "acme", upstreamModelId: "m1-2026-01-01" },
        { endpointId: "beta-chat--m2", providerId: "beta", upstreamModelId: "m2" },
        // No prices: left out.
        { endpointId: "beta-chat--free", providerId: "beta", upstreamModelId: "free" },
        { endpointId: "missing", providerId: "beta", upstreamModelId: "gone" },
      ],
    },
    modelMetadata: {
      priceUnit: "usd-per-million-tokens",
      contentDigest: "sha256:abc",
      endpoints: [
        {
          endpointId: "acme-chat--m1",
          schedule: [
            {
              prices: rates("2", "8"),
              start: { at: "2026-06-01T00:00:00.000Z", kind: "first-observed" },
            },
            {
              prices: {
                ...rates("3", "9"),
                tiers: [{ aboveInputTokens: 1000, input: "6", output: null }],
              },
              start: { kind: "unknown" },
            },
          ],
        },
        {
          endpointId: "beta-chat--m2",
          schedule: [{ prices: rates("1", "4"), start: { kind: "unknown" } }],
        },
        {
          endpointId: "beta-chat--free",
          schedule: [{ prices: rates("", ""), start: { kind: "unknown" } }],
        },
      ],
    },
  };
}

describe("priceTable", () => {
  it("keeps each endpoint's provider, upstream model id and dated rates", () => {
    const table = priceTable(catalogue(), "deadbeef");
    expect(table.source).toEqual({
      repository: "https://github.com/ArtificialAnalysis/Tokedex",
      revision: "deadbeef",
      catalogue_digest: "sha256:abc",
    });
    expect(table.models).toEqual([
      {
        provider: "acme",
        model: "m1-2026-01-01",
        periods: [
          // A price with no known start comes first: it holds from the start.
          {
            input: 3,
            output: 9,
            cached_input: 0.1,
            tiers: [{ above_input_tokens: 1000, input: 6 }],
          },
          { from: "2026-06-01T00:00:00.000Z", input: 2, output: 8, cached_input: 0.1 },
        ],
      },
      { provider: "beta", model: "m2", periods: [{ input: 1, output: 4, cached_input: 0.1 }] },
    ]);
  });

  it("refuses prices in another unit", () => {
    const c = catalogue();
    c.modelMetadata.priceUnit = "usd-per-thousand-tokens";
    expect(() => priceTable(c, "x")).toThrow(/not USD per million tokens/);
  });

  it("writes the same bytes whatever order the catalogue lists its deployments in", () => {
    const c = catalogue();
    // Two endpoints of one provider model, priced apart: the entry itself breaks the tie.
    c.compiled.deployments.push({
      endpointId: "acme-resp--m1",
      providerId: "acme",
      upstreamModelId: "m1-2026-01-01",
    });
    c.modelMetadata.endpoints.push({
      endpointId: "acme-resp--m1",
      schedule: [{ prices: { input: "1", output: "1" }, start: { kind: "unknown" } }],
    } as never);
    const reversed = structuredClone(c);
    reversed.compiled.deployments.reverse();
    reversed.modelMetadata.endpoints.reverse();
    expect(priceJson(priceTable(reversed, "r"))).toBe(priceJson(priceTable(c, "r")));
  });

  it("sees a change only in the prices, not in the revision they came from", () => {
    const table = priceTable(catalogue(), "one");
    expect(pricesChanged(undefined, table)).toBe(true);
    expect(pricesChanged(table, priceTable(catalogue(), "two"))).toBe(false);
    const moved = catalogue();
    moved.modelMetadata.endpoints[1] = {
      endpointId: "beta-chat--m2",
      schedule: [{ prices: { input: "1.5", output: "4" }, start: { kind: "unknown" } }],
    } as never;
    expect(pricesChanged(table, priceTable(moved, "two"))).toBe(true);
  });

  it("writes valid JSON, one model a line", () => {
    const text = priceJson(priceTable(catalogue(), "deadbeef"));
    expect(JSON.parse(text).models).toHaveLength(2);
    expect(text.split("\n").filter((l) => l.startsWith('    {"provider"'))).toHaveLength(2);
  });
});
