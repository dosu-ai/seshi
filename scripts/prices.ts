/** Write seshi's model price table (`packages/ts/model/src/pricing/prices.json`) from a Tokedex
 * model catalogue: Artificial Analysis's open-source (MIT) gateway, whose compiled catalogue
 * holds each provider endpoint's USD prices per million tokens, with the dates each price took
 * effect and where it was read.
 *
 *   bun run prices                           # the catalogue at PINNED_REVISION, from GitHub
 *   bun run prices --revision <commit>       # another revision
 *   bun run prices --catalogue <path>        # a compiled.v1.json on disk
 *
 * Only what costing a call needs is kept: each endpoint's provider, the model id the provider
 * takes (`upstreamModelId`), and its price schedule. Endpoints with the same provider, model and
 * schedule are kept once. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PRICES_PATH = "packages/ts/model/src/pricing/prices.json";
export const TOKEDEX_REPOSITORY = "https://github.com/ArtificialAnalysis/Tokedex";
export const CATALOGUE_PATH = "typescript/catalogue/production/expected/compiled.v1.json";
/** The Tokedex commit the checked-in table was written from. */
export const PINNED_REVISION = "eecd7a262da5648fe90f45c458d329eb8f5d01fd";

type Decimal = string | null | undefined;

interface CatalogueRates {
  input?: Decimal;
  output?: Decimal;
  cachedInput?: Decimal;
  cacheWrite?: Decimal;
  tiers?: (CatalogueRates & { aboveInputTokens: number })[];
}

interface Catalogue {
  compiled: {
    deployments: { endpointId: string; providerId: string; upstreamModelId: string }[];
  };
  modelMetadata: {
    priceUnit: string;
    rankingAsOf?: string;
    contentDigest?: string;
    endpoints: {
      endpointId: string;
      prices?: CatalogueRates;
      schedule?: { prices: CatalogueRates; start: { at?: string; kind: string } }[];
    }[];
  };
}

/** Prices in USD per million tokens. A rate the provider does not charge separately (no cache
 * write price, say) is left out. */
export interface Rates {
  input: number;
  output: number;
  cached_input?: number;
  cache_write?: number;
}

/** The rates from `from` on (from the start when the catalogue does not know when they took
 * effect), with the rates for requests whose prompt is larger than a tier's `above_input_tokens`
 * (long-context pricing). The catalogue dates a price by when it first observed it, so a call
 * older than a model's first period is priced at that first period's rates. */
export interface PricePeriod extends Rates {
  from?: string;
  tiers?: (Partial<Rates> & { above_input_tokens: number })[];
}

export interface ModelPrices {
  provider: string;
  model: string;
  periods: PricePeriod[];
}

export interface PriceTable {
  source: { repository: string; revision: string; catalogue_digest?: string };
  unit: "usd-per-million-tokens";
  models: ModelPrices[];
}

function decimal(value: Decimal): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`not a price: ${JSON.stringify(value)}`);
  return n;
}

function ratesOf(r: CatalogueRates): Partial<Rates> {
  const out: Partial<Rates> = {};
  const set = (key: keyof Rates, value: Decimal) => {
    const n = decimal(value);
    if (n !== undefined) out[key] = n;
  };
  set("input", r.input);
  set("output", r.output);
  set("cached_input", r.cachedInput);
  set("cache_write", r.cacheWrite);
  return out;
}

function periodOf(from: string | undefined, r: CatalogueRates): PricePeriod | undefined {
  const base = ratesOf(r);
  if (base.input === undefined || base.output === undefined) return undefined;
  const tiers = (r.tiers ?? [])
    .map((t) => ({ above_input_tokens: t.aboveInputTokens, ...ratesOf(t) }))
    .sort((a, b) => a.above_input_tokens - b.above_input_tokens);
  return {
    ...(from !== undefined ? { from: new Date(from).toISOString() } : {}),
    ...(base as Rates),
    ...(tiers.length > 0 ? { tiers } : {}),
  };
}

export function priceTable(catalogue: Catalogue, revision: string): PriceTable {
  const meta = catalogue.modelMetadata;
  if (meta.priceUnit !== "usd-per-million-tokens") {
    throw new Error(`the catalogue's prices are in ${meta.priceUnit}, not USD per million tokens`);
  }
  const endpoints = new Map(meta.endpoints.map((e) => [e.endpointId, e]));
  const seen = new Set<string>();
  const models: ModelPrices[] = [];
  for (const d of catalogue.compiled.deployments) {
    const endpoint = endpoints.get(d.endpointId);
    if (endpoint === undefined) continue;
    const periods = (endpoint.schedule ?? [])
      .map((s) => periodOf(s.start.at, s.prices))
      .filter((p): p is PricePeriod => p !== undefined)
      .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
    if (periods.length === 0) continue;
    const entry = { provider: d.providerId, model: d.upstreamModelId, periods };
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(entry);
  }
  models.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  return {
    source: {
      repository: TOKEDEX_REPOSITORY,
      revision,
      ...(meta.contentDigest ? { catalogue_digest: meta.contentDigest } : {}),
    },
    unit: "usd-per-million-tokens",
    models,
  };
}

/** The table as written: one model a line, so a catalogue update's diff names the models whose
 * prices moved. */
export function priceJson(table: PriceTable): string {
  const models = table.models.map((m) => `    ${JSON.stringify(m)}`).join(",\n");
  return `{
  "source": ${JSON.stringify(table.source)},
  "unit": ${JSON.stringify(table.unit)},
  "models": [
${models}
  ]
}
`;
}

async function readCatalogue(args: string[]): Promise<{ catalogue: Catalogue; revision: string }> {
  const at = (flag: string) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1];
  };
  const path = at("--catalogue");
  const revision = at("--revision") ?? (path ? "local" : PINNED_REVISION);
  if (path !== undefined) {
    return { catalogue: JSON.parse(readFileSync(path, "utf8")) as Catalogue, revision };
  }
  const url = `${TOKEDEX_REPOSITORY.replace("github.com", "raw.githubusercontent.com")}/${revision}/${CATALOGUE_PATH}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return { catalogue: (await res.json()) as Catalogue, revision };
}

if (import.meta.main) {
  const { catalogue, revision } = await readCatalogue(process.argv.slice(2));
  const table = priceTable(catalogue, revision);
  writeFileSync(join(import.meta.dirname, "..", PRICES_PATH), priceJson(table));
  console.log(`${PRICES_PATH}: ${table.models.length} models from Tokedex ${revision}`);
}
