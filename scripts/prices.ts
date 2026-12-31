/** Write seshi's model price table (`packages/ts/model/src/pricing/prices.json`) from a Tokedex
 * model catalogue: Artificial Analysis's open source (MIT) gateway, whose compiled catalogue
 * holds each provider endpoint's USD prices per million tokens, with the dates each price took
 * effect and where it was read.
 *
 *   bun run prices                           # the catalogue at the revision prices.json names
 *   bun run prices --revision latest         # Tokedex's main branch now (the daily refresh)
 *   bun run prices --revision <commit>       # another revision
 *   bun run prices --catalogue <path>        # a compiled.v1.json on disk
 *
 * Only what costing a call needs is kept: each endpoint's provider, the model id the provider
 * takes (`upstreamModelId`), and its price schedule. Endpoints with the same provider, model and
 * schedule are kept once. A model the catalogue no longer lists keeps the prices the file has for
 * it, so past sessions that used it still have a cost. The output is a function of the catalogue
 * and those entries alone (sorted by code point, never by locale), and the file is left as it is
 * when the prices are the same: a newer Tokedex commit that moves no price changes nothing. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelKey } from "@seshi/model/pricing";

export const PRICES_PATH = "packages/ts/model/src/pricing/prices.json";
export const TOKEDEX_REPOSITORY = "https://github.com/ArtificialAnalysis/Tokedex";
export const CATALOGUE_PATH = "typescript/catalogue/production/expected/compiled.v1.json";
const BRANCH = "main";

/** Order by code point: the same on every machine, whatever its locale. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type Decimal = string | null | undefined;

interface CatalogueRates {
  input?: Decimal;
  output?: Decimal;
  cachedInput?: Decimal;
  cacheWrite?: Decimal;
  cacheWriteLong?: Decimal;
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
 * write price, say) is left out. `cache_write` is the 5-minute write, `cache_write_1h` the
 * 1-hour one (Tokedex's `cacheWriteLong`). */
export interface Rates {
  input: number;
  output: number;
  cached_input?: number;
  cache_write?: number;
  cache_write_1h?: number;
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
  set("cache_write_1h", r.cacheWriteLong);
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

/** Two endpoints of one provider model (chat and responses, say) can price it apart: the whole
 * entry breaks the tie, so the catalogue's own order never shows through. */
function byEntry(a: ModelPrices, b: ModelPrices): number {
  return (
    byCodePoint(a.provider, b.provider) ||
    byCodePoint(a.model, b.model) ||
    byCodePoint(JSON.stringify(a), JSON.stringify(b))
  );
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
      .sort((a, b) => byCodePoint(a.from ?? "", b.from ?? ""));
    if (periods.length === 0) continue;
    const entry = { provider: d.providerId, model: d.upstreamModelId, periods };
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(entry);
  }
  models.sort(byEntry);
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

/** `next` with the entries of `current` whose provider and model it no longer lists. Tokedex drops
 * a model its provider retires or renames, but stored sessions still name it. Models are compared
 * as pricing looks them up (`modelKey`): one listed under a new date is still listed, and its old
 * entry would hide the new prices. */
export function keepDropped(current: PriceTable | undefined, next: PriceTable): PriceTable {
  if (current === undefined) return next;
  const id = (m: ModelPrices) => JSON.stringify([m.provider, modelKey(m.model)]);
  const listed = new Set(next.models.map(id));
  const dropped = current.models.filter((m) => !listed.has(id(m)));
  return { ...next, models: [...next.models, ...dropped].sort(byEntry) };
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

/** Whether `next` would change what seshi charges: its models' prices, not where they came from. */
export function pricesChanged(current: PriceTable | undefined, next: PriceTable): boolean {
  return current === undefined || JSON.stringify(current.models) !== JSON.stringify(next.models);
}

async function get(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return res;
}

/** The commit `main` of Tokedex is at now, from git itself: no API call, so no token or rate
 * limit. */
async function latestRevision(): Promise<string> {
  const proc = Bun.spawn(
    ["git", "ls-remote", `${TOKEDEX_REPOSITORY}.git`, `refs/heads/${BRANCH}`],
    {
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const out = await new Response(proc.stdout).text();
  const sha = out.split(/\s/)[0] ?? "";
  if ((await proc.exited) !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`no commit for ${TOKEDEX_REPOSITORY} ${BRANCH}`);
  }
  return sha;
}

async function readCatalogue(
  args: string[],
  current: PriceTable | undefined,
): Promise<{ catalogue: Catalogue; revision: string }> {
  const at = (flag: string) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1];
  };
  const path = at("--catalogue");
  if (path !== undefined) {
    const catalogue = JSON.parse(readFileSync(path, "utf8")) as Catalogue;
    return { catalogue, revision: at("--revision") ?? "local" };
  }
  let revision = at("--revision") ?? current?.source.revision;
  if (revision === undefined) throw new Error("no revision: pass --revision latest or a commit");
  if (revision === "latest") revision = await latestRevision();
  const raw = TOKEDEX_REPOSITORY.replace("github.com", "raw.githubusercontent.com");
  const catalogue = (await (await get(`${raw}/${revision}/${CATALOGUE_PATH}`)).json()) as Catalogue;
  return { catalogue, revision };
}

if (import.meta.main) {
  const file = join(import.meta.dirname, "..", PRICES_PATH);
  let current: PriceTable | undefined;
  try {
    current = JSON.parse(readFileSync(file, "utf8")) as PriceTable;
  } catch {
    current = undefined;
  }
  const { catalogue, revision } = await readCatalogue(process.argv.slice(2), current);
  const table = keepDropped(current, priceTable(catalogue, revision));
  if (!pricesChanged(current, table)) {
    console.log(`${PRICES_PATH}: no price changed at Tokedex ${revision}`);
  } else {
    writeFileSync(file, priceJson(table));
    console.log(`${PRICES_PATH}: ${table.models.length} models from Tokedex ${revision}`);
  }
}
