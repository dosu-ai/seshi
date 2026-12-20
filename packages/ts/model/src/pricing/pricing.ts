/** What a model call cost, in USD, from the tokens it records and the price table
 * (`prices.json`, written by `bun run prices` from Artificial Analysis's Tokedex catalogue).
 *
 * The cost is derived, never stored in a trace: a newer table prices the same calls again.
 * A call is priced when its model is in the table and it records input or output tokens;
 * otherwise `callCost` answers `undefined`, never a guess. */

import type { LlmCall, TokenUsage } from "../generated/trace";
import PRICES from "./prices.json" with { type: "json" };

interface Rates {
  input: number;
  output: number;
  cached_input?: number;
  /** The 5-minute cache write. */
  cache_write?: number;
  /** The 1-hour cache write. */
  cache_write_1h?: number;
}

interface Tier extends Partial<Rates> {
  above_input_tokens: number;
}

interface Period extends Rates {
  from?: string;
  tiers?: Tier[];
}

interface ModelPrices {
  provider: string;
  model: string;
  periods: Period[];
}

export interface PriceSource {
  repository: string;
  revision: string;
  catalogue_digest?: string;
}

/** Where the table came from. */
export const PRICE_SOURCE: PriceSource = PRICES.source;

/** The providers whose own APIs serve a model family, most first: the price a call is given
 * when its provider is unknown or not in the table (a coding agent's own name for itself, say). */
const FIRST_PARTY = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "deepseek",
  "mistral",
  "kimi",
  "zai",
  "minimax",
  "alibaba",
  "meta",
  "cohere",
];

/** The provider names sources use, as the table names them: OpenTelemetry's `gen_ai.system` and
 * `gen_ai.provider.name` values, and the names agents record. */
const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  "aws.bedrock": "amazon-bedrock",
  bedrock: "amazon-bedrock",
  aws: "amazon-bedrock",
  "gcp.gemini": "google",
  gemini: "google",
  "google-genai": "google",
  "gcp.vertex_ai": "vertex",
  vertex_ai: "vertex",
  "vertex-ai": "vertex",
  "google-vertex": "vertex",
  "azure.ai.openai": "azure",
  "azure.ai.inference": "azure",
  "azure-openai": "azure",
  "x.ai": "xai",
  "x-ai": "xai",
  moonshot: "kimi",
  moonshotai: "kimi",
  "z.ai": "zai",
  zhipu: "zai",
  mistral_ai: "mistral",
  mistralai: "mistral",
  "together-ai": "togetherai",
  together: "togetherai",
};

/** A model id reduced to what names the model across providers and versions of an id: lower
 * case, without a provider prefix (`anthropic/…`, Bedrock's `us.anthropic.…`), a release date
 * (`-20251001`, `-2025-04-14`, Vertex's `@20250805`), a Bedrock version (`-v1:0`), a context
 * suffix (Claude Code's `[1m]`), and with `.` read as `-` (`claude-sonnet-4.6` is
 * `claude-sonnet-4-6`). */
export function modelKey(model: string): string {
  let m = model.trim().toLowerCase();
  m = m.replace(/\[[^\]]*\]$/, "");
  m = m.slice(m.lastIndexOf("/") + 1);
  const bedrock =
    /^(?:(?:us|eu|apac|global|jp|au|ca|us-gov)\.)?(?:anthropic|meta|amazon|mistral|cohere|deepseek|openai|qwen)\./;
  if (bedrock.test(m)) {
    // Only a Bedrock id carries a version (`-v1:0`, `-v1`): elsewhere `-v3` names the model.
    m = m.replace(bedrock, "").replace(/-v\d+(?::\d+)?$/, "");
  } else {
    m = m.replace(/-v\d+:\d+$/, "");
  }
  m = m.replace(/@.*$/, "");
  m = m.replace(/-20\d\d-?\d\d-?\d\d$/, "");
  return m.replaceAll(".", "-");
}

function providerKey(provider: string | undefined): string | undefined {
  if (provider === undefined) return undefined;
  const p = provider.trim().toLowerCase();
  return PROVIDER_ALIASES[p] ?? p;
}

const BY_MODEL = (() => {
  const out = new Map<string, ModelPrices[]>();
  for (const entry of PRICES.models as ModelPrices[]) {
    const key = modelKey(entry.model);
    const list = out.get(key) ?? [];
    list.push(entry);
    out.set(key, list);
  }
  for (const list of out.values()) {
    const rank = (p: string) => {
      const i = FIRST_PARTY.indexOf(p);
      return i < 0 ? FIRST_PARTY.length : i;
    };
    list.sort((a, b) => rank(a.provider) - rank(b.provider));
  }
  return out;
})();

/** The table's entry for a model as a source names it: the provider's own when the table has
 * it, else the first-party one. */
export function findPrices(model: string, provider?: string): ModelPrices | undefined {
  const list = BY_MODEL.get(modelKey(model));
  if (list === undefined) return undefined;
  const p = providerKey(provider);
  return list.find((e) => e.provider === p) ?? list[0];
}

/** The model ids the table prices, as their providers name them. */
export function pricedModels(): string[] {
  return (PRICES.models as ModelPrices[]).map((m) => m.model);
}

/** The period in effect at `at` (epoch ms): the latest that started by then, else the first. */
function periodAt(periods: readonly Period[], at: number | undefined): Period {
  let chosen = periods[0] as Period;
  if (at === undefined) return periods.at(-1) as Period;
  for (const period of periods) {
    if (period.from === undefined || Date.parse(period.from) <= at) chosen = period;
  }
  return chosen;
}

function count(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** The formats whose usage is Anthropic's own: `input_tokens` leaves out the tokens read from and
 * written to the cache (pi and its fork Oh My Pi count every provider's calls that way, and so does
 * Cursor's Cloud Agents API). OpenAI's
 * (Codex), the OpenTelemetry GenAI conventions' (OTLP sources, the Claude Console) and Datadog's
 * count them inside `input_tokens`. */
const CACHE_APART_FORMATS: ReadonlySet<string> = new Set([
  "claude-code",
  "pi",
  "omp",
  "cursor-cloud-api",
]);

/** Whether `usage`'s `input_tokens` counts its cache reads and writes, for a call recorded in
 * `format`. Input smaller than the cache tokens cannot hold them, whatever the format says; with
 * no format, Claude models are taken to report as Anthropic's API does. */
export function inputHoldsCache(usage: TokenUsage, format?: string, model?: string): boolean {
  const cached = count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens);
  if (cached > 0 && count(usage.input_tokens) < cached) return false;
  if (format !== undefined) return !CACHE_APART_FORMATS.has(format);
  return !(model !== undefined && modelKey(model).startsWith("claude"));
}

/** A Claude 1-hour cache write's price, as a multiple of the input rate
 * (https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching). */
const CLAUDE_HOUR_WRITE = 2;

/** What `usage` costs under `prices` at `at` (epoch ms), in USD. `holdsCache` says whether
 * `input_tokens` counts the cache reads and writes (`inputHoldsCache`). Reasoning tokens are part
 * of `output_tokens`, as providers bill them. Cache writes are priced at the 5-minute rate except
 * `cache_creation_1h_input_tokens`, their 1-hour part, at the 1-hour rate. Where the catalogue
 * has no 1-hour rate for a Claude model, it is Anthropic's rule for every Claude model and
 * platform: twice the input rate. Other models with 1-hour writes and no such rate are
 * `undefined`. */
export function usageCost(
  usage: TokenUsage,
  prices: ModelPrices,
  at?: number,
  holdsCache = inputHoldsCache(usage, undefined, prices.model),
): number | undefined {
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return undefined;
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const cacheWriteHour = Math.min(count(usage.cache_creation_1h_input_tokens), cacheWrite);
  const input = holdsCache
    ? Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite)
    : count(usage.input_tokens);
  const prompt = input + cacheRead + cacheWrite;
  const period = periodAt(prices.periods, at);
  // The highest tier the prompt is over prices the whole request.
  const tier = (period.tiers ?? []).filter((t) => prompt > t.above_input_tokens).at(-1);
  const rate = (key: keyof Rates): number | undefined => tier?.[key] ?? period[key];
  const inputRate = rate("input") as number;
  const hourRate =
    rate("cache_write_1h") ??
    (modelKey(prices.model).startsWith("claude") ? CLAUDE_HOUR_WRITE * inputRate : undefined);
  if (cacheWriteHour > 0 && hourRate === undefined) return undefined;
  const usd =
    input * inputRate +
    cacheRead * (rate("cached_input") ?? inputRate) +
    (cacheWrite - cacheWriteHour) * (rate("cache_write") ?? inputRate) +
    cacheWriteHour * (hourRate ?? 0) +
    count(usage.output_tokens) * (rate("output") as number);
  return usd / 1_000_000;
}

/** Fast mode (`speed: "fast"`, recorded as the call's `parameters.speed`): Anthropic bills it as
 * a multiple of the model's standard rates over the whole context window, cache rates included.
 * Tokedex has no fast-mode prices, so the multiples are kept here, by model key, from
 * https://platform.claude.com/docs/en/build-with-claude/fast-mode#pricing (December 2026). */
export const FAST_MODE_MULTIPLIERS: Readonly<Record<string, number>> = {
  "claude-fable-5-2": 2,
  "claude-mythos-5-2": 2,
  "claude-opus-5": 2,
  "claude-opus-5-5": 2,
};

/** How many times the standard price `call` costs at `prices` (the entry `findPrices` chose):
 * 1 at standard speed, the model's fast-mode multiple for a fast call priced at Anthropic's own
 * rates, and `undefined`, never a guess, for any other speed, a model with no known multiple, or
 * another provider's rates (Google Cloud and Microsoft Foundry set their own fast-mode prices). */
export function speedMultiplier(call: LlmCall, prices: ModelPrices): number | undefined {
  const speed = call.parameters?.speed;
  if (speed === undefined || speed === null || speed === "standard") return 1;
  if (speed !== "fast" || prices.provider !== "anthropic") return undefined;
  // A call through another provider priced at Anthropic's rates only because the table has none
  // of that provider's.
  const provider = providerKey(call.provider);
  if (provider !== undefined && provider !== "anthropic") return undefined;
  if (typeof call.model !== "string") return undefined;
  return FAST_MODE_MULTIPLIERS[modelKey(call.model)];
}

function epoch(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** What `call` cost in USD: the cost its source reported (`cost_usd`) when there is one, else
 * worked out at the prices in effect when it started and the speed it ran at; `undefined` when
 * its model is not in the table, it records no tokens, or it ran at a speed with no known price
 * (`speedMultiplier`). `format` is the trace's: it says how its usage counts cached tokens. */
export function callCost(call: LlmCall, format?: string): number | undefined {
  if (typeof call.cost_usd === "number" && Number.isFinite(call.cost_usd) && call.cost_usd >= 0) {
    return call.cost_usd;
  }
  if (typeof call.model !== "string" || call.model === "" || call.usage === undefined) {
    return undefined;
  }
  const prices = findPrices(call.model, call.provider);
  if (prices === undefined) return undefined;
  const speed = speedMultiplier(call, prices);
  if (speed === undefined) return undefined;
  const usd = usageCost(
    call.usage,
    prices,
    epoch(call.started_at) ?? epoch(call.ended_at),
    inputHoldsCache(call.usage, format, call.model),
  );
  return usd === undefined ? undefined : usd * speed;
}
