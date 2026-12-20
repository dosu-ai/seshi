import { describe, expect, it } from "vitest";
import PRICES from "./prices.json" with { type: "json" };
import {
  callCost,
  FAST_MODE_MULTIPLIERS,
  findPrices,
  inputHoldsCache,
  modelKey,
  PRICE_SOURCE,
  usageCost,
} from "./pricing";

/** An invented model, so the arithmetic does not move with the catalogue. */
const MODEL = {
  provider: "acme",
  model: "claude-test-1",
  periods: [
    {
      from: "2026-01-01T00:00:00.000Z",
      input: 2,
      output: 10,
      cached_input: 0.2,
      cache_write: 2.5,
      cache_write_1h: 4,
    },
    {
      from: "2026-06-01T00:00:00.000Z",
      input: 1,
      output: 5,
      cached_input: 0.1,
      cache_write: 1.25,
      tiers: [{ above_input_tokens: 200_000, input: 2, output: 7.5 }],
    },
  ],
};
const at = (iso: string) => Date.parse(iso);

describe("modelKey", () => {
  it.each([
    ["claude-sonnet-5", "claude-sonnet-5"],
    ["Claude-Sonnet-5", "claude-sonnet-5"],
    ["anthropic/claude-sonnet-4.6", "claude-sonnet-4-6"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5"],
    ["us.anthropic.claude-sonnet-5-v1:0", "claude-sonnet-5"],
    ["global.anthropic.claude-opus-5", "claude-opus-5"],
    ["claude-opus-4-1@20250805", "claude-opus-4-1"],
    ["claude-opus-4-6[1m]", "claude-opus-4-6"],
    ["gpt-4.1-2025-04-14", "gpt-4-1"],
    ["openai/gpt-5.5", "gpt-5-5"],
    // Only a Bedrock id loses a `-vN`: elsewhere it names the model.
    ["deepseek-v3", "deepseek-v3"],
    ["global.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"],
    ["anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"],
  ])("%s is %s", (model, key) => {
    expect(modelKey(model)).toBe(key);
  });
});

describe("usageCost", () => {
  it("prices Claude's usage, whose input leaves out cache reads and writes", () => {
    const usd = usageCost(
      {
        input_tokens: 1_000,
        output_tokens: 500,
        cache_read_input_tokens: 20_000,
        cache_creation_input_tokens: 3_000,
      },
      MODEL,
      at("2026-02-01T00:00:00Z"),
    );
    // 1,000 × 2 + 20,000 × 0.2 + 3,000 × 2.5 + 500 × 10, per million.
    expect(usd).toBeCloseTo(0.0185, 10);
  });

  it("prices the 1-hour part of the cache writes at the 1-hour rate", () => {
    const usage = {
      input_tokens: 1_000,
      output_tokens: 500,
      cache_read_input_tokens: 20_000,
      cache_creation_input_tokens: 3_000,
      cache_creation_1h_input_tokens: 1_000,
    };
    // 1,000 × 2 + 20,000 × 0.2 + 2,000 × 2.5 + 1,000 × 4 + 500 × 10, per million.
    expect(usageCost(usage, MODEL, at("2026-02-01T00:00:00Z"))).toBeCloseTo(0.02, 10);
    // More 1-hour writes than writes cannot be: the writes are all 1-hour ones.
    const over = { ...usage, cache_creation_1h_input_tokens: 9_000 };
    // 1,000 × 2 + 20,000 × 0.2 + 3,000 × 4 + 500 × 10, per million.
    expect(usageCost(over, MODEL, at("2026-02-01T00:00:00Z"))).toBeCloseTo(0.023, 10);
    // No 1-hour rate (the later period): a Claude model's is twice its input rate,
    // 1,000 × 1 + 20,000 × 0.1 + 2,000 × 1.25 + 1,000 × 2 + 500 × 5, per million.
    expect(usageCost(usage, MODEL, at("2026-07-01T00:00:00Z"))).toBeCloseTo(0.01, 10);
    // and any other model's is not known.
    const other = { ...MODEL, model: "acme-test-1" };
    expect(usageCost(usage, other, at("2026-07-01T00:00:00Z"))).toBeUndefined();
    const fiveMinutes = { ...usage, cache_creation_1h_input_tokens: 0 };
    expect(usageCost(fiveMinutes, other, at("2026-07-01T00:00:00Z"))).toBeGreaterThan(0);
  });

  it("takes cached tokens out of input for a model whose usage counts them in it", () => {
    const usd = usageCost(
      { input_tokens: 21_000, cache_read_input_tokens: 20_000, output_tokens: 500 },
      { ...MODEL, model: "gpt-test" },
      at("2026-02-01T00:00:00Z"),
    );
    // 1,000 uncached × 2 + 20,000 × 0.2 + 500 × 10.
    expect(usd).toBeCloseTo(0.011, 10);
  });

  it("uses the period in effect when the call started, and the first before any", () => {
    // Under the June period's 200,000-token tier.
    const usage = { input_tokens: 100_000 };
    expect(usageCost(usage, MODEL, at("2026-07-01T00:00:00Z"))).toBeCloseTo(0.1, 10);
    expect(usageCost(usage, MODEL, at("2026-02-01T00:00:00Z"))).toBeCloseTo(0.2, 10);
    expect(usageCost(usage, MODEL, at("2025-01-01T00:00:00Z"))).toBeCloseTo(0.2, 10);
    expect(usageCost(usage, MODEL)).toBeCloseTo(0.1, 10);
  });

  it("prices the whole request at a tier's rates once its prompt is over the tier", () => {
    const july = at("2026-07-01T00:00:00Z");
    // 150,000 + 60,000 read = 210,000 prompt tokens: over the 200,000 tier.
    const usd = usageCost(
      { input_tokens: 150_000, cache_read_input_tokens: 60_000, output_tokens: 1_000 },
      MODEL,
      july,
    );
    // The tier sets input and output; cached input falls back to the period's 0.1.
    expect(usd).toBeCloseTo((150_000 * 2 + 60_000 * 0.1 + 1_000 * 7.5) / 1e6, 10);
    expect(usageCost({ input_tokens: 200_000 }, MODEL, july)).toBeCloseTo(0.2, 10);
  });

  it("charges cached tokens at the input rate when there is no separate rate", () => {
    const plain = {
      provider: "acme",
      model: "plain-1",
      periods: [{ input: 1, output: 1 }],
    };
    expect(
      usageCost({ input_tokens: 1_000_000, cache_read_input_tokens: 400_000 }, plain),
    ).toBeCloseTo(1, 10);
  });

  it("answers nothing for usage with neither input nor output tokens", () => {
    expect(usageCost({ reasoning_tokens: 10 }, MODEL)).toBeUndefined();
  });
});

describe("inputHoldsCache", () => {
  const usage = { input_tokens: 21_000, cache_read_input_tokens: 20_000, output_tokens: 10 };

  it("goes by the format: Claude Code's and pi's usage is Anthropic's, the others count cache in input", () => {
    expect(inputHoldsCache(usage, "claude-code")).toBe(false);
    // pi and its fork Oh My Pi take cached tokens out of every provider's input, OpenAI's included.
    expect(inputHoldsCache(usage, "pi", "gpt-5.5")).toBe(false);
    expect(inputHoldsCache(usage, "omp", "gpt-5.5")).toBe(false);
    // Cursor's Cloud Agents API leaves the cache out of a run's `inputTokens`; its hooks do not.
    expect(inputHoldsCache(usage, "cursor-cloud-api")).toBe(false);
    for (const format of ["cursor", "codex", "datadog-trajectory", "claude-platform", "otlp"]) {
      expect(inputHoldsCache(usage, format)).toBe(true);
    }
  });

  it("knows input smaller than the cache tokens cannot hold them, whatever the format", () => {
    const apart = { input_tokens: 1_000, cache_read_input_tokens: 20_000 };
    expect(inputHoldsCache(apart, "datadog-trajectory")).toBe(false);
  });

  it("with no format, takes Claude models to report as Anthropic's API does", () => {
    expect(inputHoldsCache(usage, undefined, "claude-sonnet-5")).toBe(false);
    expect(inputHoldsCache(usage, undefined, "gpt-5.5")).toBe(true);
  });

  it("prices a Claude call from Datadog without charging its cache reads twice", () => {
    const july = Date.parse("2026-07-01T00:00:00Z");
    const fromDatadog = usageCost(usage, MODEL, july, inputHoldsCache(usage, "datadog-trajectory"));
    // 1,000 uncached × 1 + 20,000 × 0.1 + 10 × 5.
    expect(fromDatadog).toBeCloseTo((1_000 * 1 + 20_000 * 0.1 + 10 * 5) / 1e6, 10);
    const fromClaudeCode = usageCost(usage, MODEL, july, inputHoldsCache(usage, "claude-code"));
    expect(fromClaudeCode).toBeCloseTo((21_000 * 1 + 20_000 * 0.1 + 10 * 5) / 1e6, 10);
  });
});

describe("findPrices", () => {
  const claude = PRICES.models.find((m) => m.provider === "anthropic") as { model: string };

  it("finds a model under the names sources give it", () => {
    const key = modelKey(claude.model);
    for (const name of [claude.model, `anthropic/${claude.model}`, `${key}[1m]`]) {
      expect(findPrices(name)?.provider).toBe("anthropic");
    }
  });

  it("prefers the call's own provider, then the model maker's", () => {
    const bedrock = PRICES.models.find(
      (m) =>
        m.provider === "amazon-bedrock" &&
        PRICES.models.some(
          (o) => o.provider === "anthropic" && modelKey(o.model) === modelKey(m.model),
        ),
    );
    if (bedrock === undefined) return;
    expect(findPrices(bedrock.model, "aws.bedrock")?.provider).toBe("amazon-bedrock");
    expect(findPrices(bedrock.model, "bedrock")?.provider).toBe("amazon-bedrock");
    expect(findPrices(bedrock.model)?.provider).toBe("anthropic");
    expect(findPrices(bedrock.model, "some-agent")?.provider).toBe("anthropic");
  });

  it("finds nothing for a model the table does not list", () => {
    expect(findPrices("no-such-model-1")).toBeUndefined();
  });
});

describe("callCost", () => {
  const claude = PRICES.models.find((m) => m.provider === "anthropic") as { model: string };

  it("prices a call at its model's prices when it started", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    const started_at = "2026-12-01T00:00:00.000Z";
    const cost = callCost({ id: "c", model: claude.model, usage, started_at });
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBe(usageCost(usage, findPrices(claude.model) as never, Date.parse(started_at)));
  });

  it("takes the cost the source reported over the price table's", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    expect(callCost({ id: "c", model: claude.model, usage, cost_usd: 0.5 })).toBe(0.5);
    expect(callCost({ id: "c", model: "unknown-model", cost_usd: 0 })).toBe(0);
    expect(callCost({ id: "c", cost_usd: 0.125 })).toBe(0.125);
  });

  it("leaves a call with no model, no usage or an unknown model unpriced", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    expect(callCost({ id: "c", usage })).toBeUndefined();
    expect(callCost({ id: "c", model: claude.model })).toBeUndefined();
    expect(callCost({ id: "c", model: "no-such-model-1", usage })).toBeUndefined();
  });

  it("prices a fast-mode call at its model's fast-mode multiple, cache tokens included", () => {
    const model = "claude-opus-5-5";
    expect(findPrices(model)).toBeDefined();
    const usage = {
      input_tokens: 1_000,
      output_tokens: 100,
      cache_read_input_tokens: 50_000,
      cache_creation_input_tokens: 2_000,
    };
    const standard = callCost({ id: "c", model, usage }, "claude-code") as number;
    const fast = callCost({ id: "c", model, usage, parameters: { speed: "fast" } }, "claude-code");
    expect(FAST_MODE_MULTIPLIERS[model]).toBe(2);
    expect(fast).toBeCloseTo(standard * 2, 12);
    const served = { id: "c", model, usage, parameters: { speed: "standard" } };
    expect(callCost(served, "claude-code")).toBe(standard);
  });

  it("reads a dated or prefixed id of a fast-mode model as that model", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    const fast = { speed: "fast" };
    const plain = callCost({ id: "c", model: "claude-opus-5-5", usage, parameters: fast });
    const prefixed = callCost({
      id: "c",
      model: "anthropic/claude-opus-5-5",
      usage,
      parameters: fast,
    });
    expect(prefixed).toBe(plain);
  });

  it("leaves a call unpriced at a speed whose price it does not know", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    const sonnet = "claude-sonnet-5-5";
    expect(callCost({ id: "c", model: sonnet, usage })).toBeGreaterThan(0);
    // A model with no fast-mode price.
    expect(
      callCost({ id: "c", model: sonnet, usage, parameters: { speed: "fast" } }),
    ).toBeUndefined();
    // A speed seshi does not know.
    const opus = "claude-opus-5-5";
    expect(
      callCost({ id: "c", model: opus, usage, parameters: { speed: "turbo" } }),
    ).toBeUndefined();
  });

  it("leaves a fast call through another provider unpriced, whatever rates it falls back to", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    const call = { id: "c", model: "claude-opus-5-5", usage, parameters: { speed: "fast" } };
    expect(callCost({ ...call, provider: "anthropic" })).toBeGreaterThan(0);
    expect(callCost({ ...call, provider: "vertex_ai" })).toBeUndefined();
  });

  it("applies the fast-mode multiple to Anthropic's own rates only", () => {
    const usage = { input_tokens: 1_000, output_tokens: 100 };
    const model = "global.anthropic.claude-sonnet-5-v1:0";
    const bedrock = { id: "c", model, provider: "bedrock", usage };
    expect(findPrices(model, "bedrock")?.provider).toBe("amazon-bedrock");
    expect(callCost(bedrock)).toBeGreaterThan(0);
    const fast = {
      ...bedrock,
      model: "global.anthropic.claude-opus-5-5",
      parameters: { speed: "fast" },
    };
    expect(callCost(fast)).toBeUndefined();
  });

  it("prices Claude's 1-hour cache writes at the catalogue's 1-hour rate", () => {
    const model = "claude-opus-5-5";
    const period = findPrices(model)?.periods.at(-1);
    expect(period?.cache_write_1h).toBeGreaterThan(period?.cache_write ?? Infinity);
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 };
    const hour = { ...usage, cache_creation_1h_input_tokens: 1_000_000 };
    expect(callCost({ id: "c", model, usage }, "claude-code")).toBeCloseTo(
      period?.cache_write ?? 0,
    );
    expect(callCost({ id: "c", model, usage: hour }, "claude-code")).toBeCloseTo(
      period?.cache_write_1h ?? 0,
    );
  });
});

it("names the Tokedex commit the table came from", () => {
  expect(PRICE_SOURCE.repository).toBe("https://github.com/ArtificialAnalysis/Tokedex");
  expect(PRICE_SOURCE.revision).toMatch(/^[0-9a-f]{40}$/);
});
