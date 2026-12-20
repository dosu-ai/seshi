import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Fetch, REGISTRY, readOrigin, waitForNpm } from "./wait-npm";

export type Exec = (argv: string[]) => Promise<{ code: number; out: string; err: string }>;

export interface PublishOptions {
  dir: string;
  provenance?: boolean;
  dryRun?: boolean;
  exec?: Exec;
  /** Reads the registry origin; global fetch by default. */
  fetch?: Fetch;
  registry?: string;
  /** Waits for a package's optional dependencies before it is published; `waitForNpm` by default. */
  waitFor?: (names: string[], version: string) => Promise<void>;
  log?: (line: string) => void;
  /** Tries per package when `npm publish` fails for a reason a retry can fix (3). */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Published {
  name: string;
  version: string;
  action: "published" | "skipped" | "failed";
}

export const spawnNpm: Exec = async (argv) => {
  const proc = Bun.spawn(["npm", ...argv], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
};

export function distTag(version: string): string {
  return version.includes("-") ? "next" : "latest";
}

/** Whether `name@version` is on the registry, read from its origin: `npm view` reads the CDN,
 * whose copy can be minutes old, and a re-run that took a published package for unpublished
 * would fail on `npm publish`. */
export async function isPublished(
  fetch: Fetch,
  registry: string,
  name: string,
  version: string,
): Promise<boolean> {
  return (await readOrigin(fetch, registry, name, version)).listed;
}

/** Failures of the registry or of Sigstore, not of the package. `TLOG_CREATE_ENTRY_ERROR`
 * is npm's Sigstore client timing out on its write to the transparency log, retrying it, and
 * being told the first write had landed (409): the package was never uploaded, and a new
 * `npm publish` signs afresh. */
const TRANSIENT =
  /TLOG_CREATE_ENTRY_ERROR|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|\bE?50[0234]\b/;

export function isTransient(output: string): boolean {
  return TRANSIENT.test(output);
}

export async function publishAll(options: PublishOptions): Promise<Published[]> {
  const exec = options.exec ?? spawnNpm;
  const fetch = options.fetch ?? (globalThis.fetch as unknown as Fetch);
  const registry = options.registry ?? REGISTRY;
  const log = options.log ?? (() => {});
  const waitFor =
    options.waitFor ??
    ((names: string[], version: string) => waitForNpm({ names, version, registry, fetch, log }));
  const attempts = options.attempts ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const order = JSON.parse(readFileSync(join(options.dir, "packages.json"), "utf8")) as {
    name: string;
    dir: string;
    optional?: boolean;
  }[];
  const results: Published[] = [];
  /** Packages every npm install is known to see, so the second launcher waits for nothing. */
  const served = new Set<string>();
  for (const entry of order) {
    const dir = resolve(options.dir, entry.dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.name !== entry.name) {
      throw new Error(`${dir}/package.json is ${manifest.name}, expected ${entry.name}`);
    }
    if (manifest.private) throw new Error(`${entry.name} is private; refusing to publish it`);
    const version = manifest.version as string;
    if (await isPublished(fetch, registry, entry.name, version)) {
      log(`${entry.name}@${version}: already published`);
      results.push({ name: entry.name, version, action: "skipped" });
      continue;
    }
    // A launcher published before npm serves its platform packages everywhere would install
    // without a binary: npm skips an optional dependency it cannot find.
    const pins = Object.entries((manifest.optionalDependencies ?? {}) as Record<string, string>);
    for (const [dep, pinned] of pins) {
      if (pinned !== version)
        throw new Error(`${entry.name} pins ${dep}@${pinned}, not ${version}`);
    }
    const unserved = pins.map(([dep]) => dep).filter((dep) => !served.has(dep));
    if (unserved.length > 0 && !options.dryRun) {
      await waitFor(unserved, version);
      for (const dep of unserved) served.add(dep);
    }
    const argv = ["publish", dir, "--access", "public", "--tag", distTag(version)];
    if (options.provenance) argv.push("--provenance");
    if (options.dryRun) argv.push("--dry-run");
    let failed: string | undefined;
    for (let attempt = 1; ; attempt++) {
      const { code, out, err } = await exec(argv);
      if (code === 0) break;
      const failure = `npm publish ${entry.name}@${version} failed (${code}):\n${out}${err}`;
      if (attempt >= attempts || !isTransient(out + err)) {
        if (!entry.optional) throw new Error(failure);
        failed = failure;
        break;
      }
      log(`${entry.name}@${version}: try ${attempt} of ${attempts} failed, retrying`);
      await sleep(attempt * 10_000);
      if (!options.dryRun && (await isPublished(fetch, registry, entry.name, version))) break;
    }
    if (failed) {
      log(
        `${entry.name}@${version}: not published, and optional, so the release goes on. ${failed}`,
      );
      results.push({ name: entry.name, version, action: "failed" });
      continue;
    }
    log(`${entry.name}@${version}: ${options.dryRun ? "dry run" : "published"}`);
    results.push({ name: entry.name, version, action: "published" });
  }
  return results;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      dir: { type: "string" },
      provenance: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
  });
  try {
    await publishAll({
      dir: resolve(values.dir ?? join(import.meta.dirname, "../../dist/npm")),
      provenance: values.provenance === true,
      dryRun: values["dry-run"] === true,
      log: (line) => console.log(`npm: ${line}`),
    });
  } catch (err) {
    console.error(`npm: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
