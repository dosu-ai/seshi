import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildCommand,
  checkLanceNative,
  type DuckdbFile,
  duckdbBindings,
  duckdbFiles,
  extensionCache,
  runBuild,
  stripLanceNative,
} from "../build-binary";
import {
  type ArchiveEntry,
  checksumFile,
  RELEASE_COMPRESSION,
  readArchive,
  sha256,
  tarGz,
  zip,
} from "./archive";
import { adhocSign } from "./macho-sign";
import {
  CHECKSUMS,
  extensionAsset,
  hostTarget,
  INSTALL_SCRIPTS,
  serverAsset,
  serverSqlAsset,
  TARGETS,
  type Target,
  targetById,
} from "./targets";

export const ROOT = resolve(import.meta.dirname, "../..");

export interface ReleaseAsset {
  name: string;
  sha256: string;
  size: number;
  target?: string;
}

export interface BuildReleaseOptions {
  root?: string;
  out: string;
  targets?: readonly Target[];
  version?: string;
  mtime?: number;
  /** Compiles `target` as `variant`: the laptop build, the server build (`main-server.ts`,
   * with LanceDB), or the `-sql` server build (`main-server-sql.ts`, with DuckDB too). */
  compile?: (target: Target, outfile: string, variant: Variant) => Promise<void>;
  /** What a `-sql` binary for `target` needs beside it: DuckDB's library and its extensions,
   * fetched and checked against scripts/duckdb-extensions.json (`duckdbFiles`). */
  duckdb?: (target: Target) => Promise<DuckdbFile[]>;
  /** Build the `-sql` server archives (true): false leaves them out, for a test of the rest. */
  sql?: boolean;
  /** Packages the Cursor extension into `outfile` (a .vsix). */
  packageExtension?: (outfile: string) => Promise<void>;
  /** Package the Cursor extension (true). It is the same file on every platform, and vsce comes
   * from npm each time, which takes Windows half a minute: CI's Windows builds leave it out. */
  extension?: boolean;
  /** zlib's level for the archives (`RELEASE_COMPRESSION`). Level 1 takes a fifth of the time
   * and makes files a quarter larger: for builds that are tested and thrown away. */
  compression?: number;
  log?: (line: string) => void;
}

export async function packageCursorExtension(outfile: string, root = ROOT): Promise<void> {
  const proc = Bun.spawn(
    ["bun", "run", join(root, "integrations/cursor/extension/build.ts"), "--vsix", outfile],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`packaging the Cursor extension failed (${code}):\n${out}${err}`);
}

export function repositoryVersion(root = ROOT): string {
  const manifest = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
  return manifest.version as string;
}

/** What a compiled binary needs before it ships: a darwin binary gets a fresh ad-hoc signature,
 * because Bun leaves its own, no longer valid, Developer ID signature on the x64 build
 * (`macho-sign.ts`). Both darwin targets are signed the same way, on any build machine. */
/** Which build of seshi a binary is. */
export type Variant = "plain" | "server" | "sql";

export function finishBinary(target: Target, outfile: string): void {
  if (target.os !== "darwin") return;
  writeFileSync(outfile, adhocSign(readFileSync(outfile), "seshi"));
}

export async function compileTarget(
  target: Target,
  outfile: string,
  root = ROOT,
  variant: Variant = "plain",
): Promise<void> {
  if (variant !== "plain") {
    checkLanceNative(root, target.bun);
    stripLanceNative(root, target.bun);
  }
  const { argv } = buildCommand({
    root,
    target: target.bun,
    outfile,
    server: variant !== "plain",
    ...(variant === "sql" ? { sql: true, duckdbBindings: duckdbBindings(root) } : {}),
  });
  mkdirSync(dirname(outfile), { recursive: true });
  const { code, out, err } = await runBuild(argv, "pipe");
  if (code !== 0) throw new Error(`compiling ${target.id} failed (${code}):\n${out}${err}`);
  finishBinary(target, outfile);
}

export function archiveFor(
  target: Target,
  binary: Uint8Array,
  license: Uint8Array,
  mtime = 0,
  beside: readonly DuckdbFile[] = [],
  compression = RELEASE_COMPRESSION,
) {
  const entries: ArchiveEntry[] = [
    { name: target.binary, data: binary, mode: 0o755 },
    { name: "LICENSE", data: license, mode: 0o644 },
    ...beside.map((f) => ({ name: f.name, data: f.data, mode: 0o644 })),
  ];
  return target.os === "windows"
    ? zip(entries, mtime, compression)
    : tarGz(entries, mtime, compression);
}

export async function buildRelease(options: BuildReleaseOptions): Promise<ReleaseAsset[]> {
  const root = options.root ?? ROOT;
  const log = options.log ?? (() => {});
  const version = repositoryVersion(root);
  if (options.version !== undefined && options.version !== version) {
    throw new Error(
      `--version ${options.version} but packages/ts/model/package.json says ${version}; run scripts/release-version.ts first`,
    );
  }
  const targets = options.targets ?? TARGETS;
  const mtime = options.mtime ?? Date.now();
  const compile =
    options.compile ??
    ((t: Target, outfile: string, variant: Variant) => compileTarget(t, outfile, root, variant));
  const duckdb =
    options.duckdb ?? ((t: Target) => duckdbFiles(root, t.bun, { cache: extensionCache(root) }));
  const license = readFileSync(join(root, "LICENSE"));
  mkdirSync(options.out, { recursive: true });

  const files = new Map<string, Uint8Array>();
  const assets: ReleaseAsset[] = [];
  const builds = targets.flatMap((target) => {
    const server = serverAsset(target);
    const sql = options.sql === false ? undefined : serverSqlAsset(target);
    return [
      { target, asset: target.asset, dir: target.id, variant: "plain" as Variant },
      ...(server
        ? [{ target, asset: server, dir: `${target.id}-server`, variant: "server" as Variant }]
        : []),
      ...(sql
        ? [{ target, asset: sql, dir: `${target.id}-server-sql`, variant: "sql" as Variant }]
        : []),
    ];
  });
  for (const { target, asset, dir, variant } of builds) {
    const outfile = join(options.out, "bin", dir, target.binary);
    rmSync(join(options.out, "bin", dir), { recursive: true, force: true });
    // The extension is fetched and checked first: a version without pins fails before any
    // compile of this target's -sql build.
    const beside = variant === "sql" ? await duckdb(target) : [];
    log(`compile ${dir} (${target.bun})`);
    await compile(target, outfile, variant);
    // The binary as the archive lays it out, so a smoke test can run it from here.
    for (const file of beside) {
      mkdirSync(dirname(join(options.out, "bin", dir, file.name)), { recursive: true });
      writeFileSync(join(options.out, "bin", dir, file.name), file.data);
    }
    const binary = readFileSync(outfile);
    const archive = archiveFor(target, binary, license, mtime, beside, options.compression);
    const back = readArchive(asset, archive);
    const archived = back.find((e) => e.name === target.binary);
    if (!archived || sha256(archived.data) !== sha256(binary)) {
      throw new Error(`${asset}: the archived binary differs from the compiled one`);
    }
    for (const file of beside) {
      const entry = back.find((e) => e.name === file.name);
      if (!entry || sha256(entry.data) !== sha256(file.data)) {
        throw new Error(`${asset}: the archived ${file.name} differs from the fetched one`);
      }
    }
    writeFileSync(join(options.out, asset), archive);
    files.set(asset, archive);
    assets.push({
      name: asset,
      sha256: sha256(archive),
      size: archive.byteLength,
      ...(variant === "plain" ? { target: target.id } : {}),
    });
    if (target.id === hostTargetId()) await checkRuns(outfile, version);
  }
  for (const script of INSTALL_SCRIPTS) {
    const data = readFileSync(join(root, "scripts/install", script));
    writeFileSync(join(options.out, script), data);
    files.set(script, data);
    assets.push({ name: script, sha256: sha256(data), size: data.byteLength });
  }
  const vsix = extensionAsset(version);
  const manifest = JSON.parse(
    readFileSync(join(root, "integrations/cursor/extension/package.json"), "utf8"),
  ) as { version: string };
  if (manifest.version !== version) {
    throw new Error(
      `integrations/cursor/extension/package.json says ${manifest.version}, not ${version}; run scripts/release-version.ts first`,
    );
  }
  if (options.extension !== false) {
    log(`package ${vsix}`);
    await (options.packageExtension ?? ((outfile) => packageCursorExtension(outfile, root)))(
      join(options.out, vsix),
    );
    const extension = readFileSync(join(options.out, vsix));
    files.set(vsix, extension);
    assets.push({ name: vsix, sha256: sha256(extension), size: extension.byteLength });
  }
  writeFileSync(join(options.out, CHECKSUMS), checksumFile(files));
  log(`${CHECKSUMS}: ${files.size} assets`);
  return assets;
}

function hostTargetId(): string | undefined {
  try {
    return hostTarget().id;
  } catch {
    return undefined;
  }
}

/** The caller's environment without its seshi settings: the binary must not read them, and
 * an empty environment breaks Windows programs (no SYSTEMROOT). */
export function binaryEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !name.toUpperCase().startsWith("SESHI_")) env[name] = value;
  }
  return env;
}

async function checkRuns(binary: string, version: string): Promise<void> {
  const proc = Bun.spawn([binary, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    env: binaryEnv(process.env),
  });
  const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (code !== 0 || out.trim() !== `seshi ${version}`) {
    throw new Error(`${binary} --version printed ${JSON.stringify(out.trim())} (exit ${code})`);
  }
}

export function selectTargets(names: readonly string[]): Target[] {
  if (names.length === 0) return [...TARGETS];
  const picked = names.map((name) => (name === "host" ? hostTarget() : targetById(name)));
  return TARGETS.filter((t) => picked.includes(t));
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      target: { type: "string", multiple: true },
      out: { type: "string" },
      compression: { type: "string" },
      "no-extension": { type: "boolean" },
    },
    strict: true,
  });
  try {
    const compression = Number(values.compression ?? RELEASE_COMPRESSION);
    if (!Number.isInteger(compression) || compression < 1 || compression > 9) {
      throw new Error(`--compression is 1 to 9, not ${values.compression}`);
    }
    const assets = await buildRelease({
      out: resolve(values.out ?? join(ROOT, "dist/release")),
      targets: selectTargets(values.target ?? []),
      ...(values.version ? { version: values.version } : {}),
      compression,
      extension: values["no-extension"] !== true,
      log: (line) => console.log(`release: ${line}`),
    });
    for (const asset of assets) {
      console.log(`${asset.sha256}  ${asset.name}  (${(asset.size / 1e6).toFixed(1)} MB)`);
    }
  } catch (err) {
    console.error(`release: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
