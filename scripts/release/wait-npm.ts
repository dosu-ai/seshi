/** Waits until every npm install sees a release. `npm publish` returns before the registry lists
 * the new version, and the registry's CDN then keeps each package document for its max-age
 * (300 s) without purging it on publish. A copy cached before the version was listed, by anyone,
 * can still be served after it is, and npm skips an optional dependency it cannot find: the
 * launcher installs with no binary. So the wait reads the registry origin, which the CDN does
 * not cache, until it lists the version of every package, then lets one max-age pass, after
 * which no CDN node can hold a copy from before. Polling the CDN instead would cache the
 * pre-release document on the nodes it reaches, and one node showing the version says nothing
 * about the others. */

import { parseArgs } from "node:util";
import { LAUNCHER } from "./npm";
import { TARGETS } from "./targets";

export const REGISTRY = "https://registry.npmjs.org";

/** How long the CDN keeps a package document when the origin's Cache-Control gives no max-age. */
export const DEFAULT_CDN_MAX_AGE_MS = 300_000;

/** Added to the max-age: Cloudflare counts it from when its node fetched the copy, a moment
 * after the origin answered. */
export const SETTLE_MARGIN_MS = 30_000;

export type Fetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface OriginListing {
  listed: boolean;
  /** How long the CDN may keep this document, from the origin's Cache-Control. */
  maxAgeMs: number;
}

/** The registry origin's document for `name`: `?write=true` is the route `npm publish` reads
 * back, and the CDN never caches it (cf-cache-status: DYNAMIC). */
export function originUrl(registry: string, name: string): string {
  return `${registry.replace(/\/$/, "")}/${name.replace("/", "%2f")}?write=true`;
}

export function maxAgeMs(cacheControl: string | null): number {
  const match = cacheControl?.match(/(?:^|,)\s*max-age=(\d+)/i);
  return match ? Number(match[1]) * 1000 : DEFAULT_CDN_MAX_AGE_MS;
}

/** Whether the origin lists `name@version`. A 404 is a package never published; any other
 * failure throws, so an outage never reads as "not published". */
export async function readOrigin(
  fetch: Fetch,
  registry: string,
  name: string,
  version: string,
): Promise<OriginListing> {
  const res = await fetch(originUrl(registry, name), { headers: { accept: "application/json" } });
  const maxAge = maxAgeMs(res.headers.get("cache-control"));
  if (res.status === 404) return { listed: false, maxAgeMs: maxAge };
  if (res.status !== 200) throw new Error(`${name}: the registry answered HTTP ${res.status}`);
  const doc = (await res.json().catch(() => null)) as { versions?: unknown } | null;
  if (!doc || typeof doc.versions !== "object" || doc.versions === null) {
    throw new Error(`${name}: the registry's answer is not a package document`);
  }
  return { listed: version in doc.versions, maxAgeMs: maxAge };
}

export interface WaitOptions {
  names: readonly string[];
  version: string;
  registry?: string;
  /** How long the origin may take to list every package. */
  timeoutMs?: number;
  intervalMs?: number;
  /** Also wait out the CDN's max-age once the origin lists them all (true). */
  settle?: boolean;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

/** The names `npm i -g @dosu/seshi` resolves: the launcher and its platform packages. */
export function installedNames(): string[] {
  return [LAUNCHER, ...TARGETS.map((t) => t.npm)];
}

/** Polls the origin until it lists `version` of every package, then, with `settle`, waits until
 * no CDN copy from before can be left. Throws, naming the packages, once `timeoutMs` has
 * passed without the origin listing them. */
export async function waitForNpm(options: WaitOptions): Promise<void> {
  const registry = options.registry ?? REGISTRY;
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const intervalMs = options.intervalMs ?? 10_000;
  const fetch = options.fetch ?? (globalThis.fetch as unknown as Fetch);
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const start = now();
  let maxAge = 0;
  let pending = [...options.names];
  for (;;) {
    const reasons = new Map<string, string>();
    for (const name of pending) {
      try {
        const listing = await readOrigin(fetch, registry, name, options.version);
        maxAge = Math.max(maxAge, listing.maxAgeMs);
        if (listing.listed) log(`${name}@${options.version}: listed by the registry`);
        else reasons.set(name, `${options.version} not listed yet`);
      } catch (err) {
        reasons.set(name, err instanceof Error ? err.message : String(err));
      }
    }
    pending = [...reasons.keys()];
    if (pending.length === 0) break;
    const waited = now() - start;
    const list = [...reasons].map(([name, why]) => `${name} (${why})`).join(", ");
    if (waited >= timeoutMs) {
      throw new Error(
        `after ${Math.round(waited / 1000)}s the registry still does not list ${options.version} of ${list}`,
      );
    }
    log(`waiting ${Math.round(intervalMs / 1000)}s for ${list}`);
    await sleep(intervalMs);
  }
  if (options.settle === false) return;
  const settleMs = maxAge + SETTLE_MARGIN_MS;
  log(
    `waiting ${Math.round(settleMs / 1000)}s for the CDN's copies from before ${options.version} to expire`,
  );
  await sleep(settleMs);
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      timeout: { type: "string", default: "900" },
      interval: { type: "string", default: "10" },
    },
    strict: true,
  });
  if (!values.version) {
    console.error("usage: wait-npm.ts --version X.Y.Z [--timeout seconds] [--interval seconds]");
    process.exit(2);
  }
  try {
    await waitForNpm({
      names: installedNames(),
      version: values.version,
      timeoutMs: Number(values.timeout) * 1000,
      intervalMs: Number(values.interval) * 1000,
      log: (line) => console.log(`npm: ${line}`),
    });
  } catch (err) {
    console.error(`npm: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
