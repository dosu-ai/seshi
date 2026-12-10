import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readState, sessionKey, updateState } from "@seshi/capture";
import { type SessionMetadata, VERSION } from "@seshi/model";
import { openAccount } from "../account/account";
import { writePrivateFile } from "../account/secrets";
import { openBackend } from "../backend";
import { EXIT, type ExitCode } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import { Cancelled } from "../cli/terminal";
import type { Assets } from "../explore/assets";
import {
  buildSampleTranscript,
  SAMPLE_AGENT,
  SAMPLE_PLANTED_SECRET,
  SAMPLE_SEARCH_TERM,
  SAMPLE_SESSION_ID,
} from "../local/sample";
import {
  AlreadyRunningError,
  acquireInstanceLock,
  assertSandboxPathsSafe,
  defaultRealStoreDir,
  deleteSandboxDir,
  ensureSandboxDirs,
  type InstanceLock,
  LOCAL_SCHEMA,
  type LocalMeta,
  localDataDir,
  localStoreDir,
  type ProtectedPath,
  resolveLocalOwner,
  type SandboxLayout,
  samePath,
  sandboxEnv,
  sandboxLayout,
  validateResetTarget,
  validateSandboxRootForStart,
  writeLocalMeta,
} from "../local/sandbox";
import { openServerless, serverlessBucketUrl } from "../serverless/open";
import { expandHome, serverlessOf, serverlessOwner, serverlessPaths } from "../serverless/settings";
import {
  type BackfillResult,
  backfillCommand,
  backfillSinceProblem,
  offerBackfill,
  SETUP_BACKFILL_SINCE,
} from "./backfill";
import {
  type CaptureAgentPlan,
  type CaptureInstallPlan,
  planCaptureInstall,
  publicPlan,
  run as runCaptureCmd,
} from "./capture";
import { pathsOf } from "./capture-host";
import {
  DEFAULT_SINCE_MS,
  type RunningExplore,
  run as runExploreCmd,
  startExplore,
} from "./explore";
import type { CommandContext } from "./index";
import { run as runInitCmd } from "./init";
import { whatsNextLines } from "./next-steps";
import { lastUploadOf } from "./search";
import { run as runUploadCmd } from "./upload";

const USAGE = [
  "usage: seshi local [--port <n>] [--dir <path>] [--no-open] [--json]",
  "       seshi local <command> [args…]          run a read/inspect command against the sandbox",
  "       seshi local capture [--yes] [--backfill <30d | all> | --no-backfill] [--json]",
  "                                              preview (default) or enable real agent capture; with --yes",
  "                                              on a terminal it then offers to make past sessions searchable",
  "       seshi local reset [--yes] [--dir <path>] [--json]",
  "",
  "Starts a private, loopback-only local sandbox with a synthetic redacted sample session.",
  "Nothing outside the sandbox directory is touched until you run `seshi local capture --yes`.",
  "",
  "Allowed sandbox commands: sessions, search, sql, doctor, explore, whoami, store, config,",
  "                          redact test, normalize, mcp",
  "Refused inside the sandbox: --server, --config, --set and sessions -o/--output (they would leave it).",
].join("\n");

export const PASSTHROUGH_COMMANDS: ReadonlySet<string> = new Set([
  "sessions",
  "search",
  "sql",
  "doctor",
  "explore",
  "whoami",
  "store",
  "config",
  "redact",
  "normalize",
  "mcp",
]);

/** Flags that point a command at another server, config or setting than the sandbox's. */
const ESCAPING_FLAGS = ["--server", "--config", "--set"];

/** Why a forwarded command could reach outside the sandbox, if it could. */
export function passthroughProblem(command: string, argv: readonly string[]): string | undefined {
  let seenDoubleDash = false;
  for (const word of argv) {
    if (word === "--") {
      seenDoubleDash = true;
      continue;
    }
    const flag = ESCAPING_FLAGS.find((f) => word === f || word.startsWith(`${f}=`));
    if (flag) return `${flag} is not available inside \`seshi local\` (it would leave the sandbox)`;
    if (
      !seenDoubleDash &&
      command === "sessions" &&
      (word === "--output" ||
        word.startsWith("--output=") ||
        word === "-o" ||
        (word.startsWith("-") && !word.startsWith("--") && word.includes("o")))
    ) {
      return `-o/--output is not available inside \`seshi local\` (omit it to write to stdout so nothing outside the sandbox is touched)`;
    }
  }
  if (command === "redact") {
    const sub = takeJson(argv).rest[0];
    if (sub !== "test") {
      return `only \`redact test\` is available inside \`seshi local\`${sub === undefined ? "" : `, not \`redact ${sub}\``}`;
    }
  }
  return undefined;
}

interface LocalStartArgs {
  kind: "start";
  dir?: string;
  port?: number;
  open: boolean;
  json: boolean;
}

interface LocalResetArgs {
  kind: "reset";
  dir?: string;
  yes: boolean;
  json: boolean;
}

interface LocalCaptureArgs {
  kind: "capture";
  dir?: string;
  yes: boolean;
  json: boolean;
  /** Backfill this far back once capture is on, without asking. */
  backfill?: string;
  /** Do not offer a backfill. */
  noBackfill?: boolean;
}

interface LocalPassthroughArgs {
  kind: "passthrough";
  dir?: string;
  command: string;
  argv: string[];
}

interface LocalHelpArgs {
  kind: "help";
}

type ParsedLocalArgs =
  | LocalStartArgs
  | LocalResetArgs
  | LocalCaptureArgs
  | LocalPassthroughArgs
  | LocalHelpArgs;

function parsePortValue(raw: string | undefined): number | string {
  if (raw === undefined || raw.startsWith("--")) return "--port needs a value";
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) {
    return `--port takes a port number (0–65535), not '${raw}'`;
  }
  return Number(raw);
}

export function parseLocalArgs(argv: readonly string[]): ParsedLocalArgs | string {
  let dir: string | undefined;
  let port: number | undefined;
  let open = true;
  let json = false;
  let yes = false;

  let i = 0;
  for (; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--help" || word === "-h") return { kind: "help" };
    if (word === "--no-open") {
      open = false;
      continue;
    }
    if (word === "--json") {
      json = true;
      continue;
    }
    if (word === "--yes" || word === "-y") {
      yes = true;
      continue;
    }
    if (word === "--dir") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return "--dir needs a path";
      dir = value;
      i++;
      continue;
    }
    if (word === "--port") {
      const parsed = parsePortValue(argv[i + 1]);
      if (typeof parsed === "string") return parsed;
      port = parsed;
      i++;
      continue;
    }
    if (word.startsWith("-")) return `unknown option ${word}`;
    // First positional token decides subcommand mode.
    break;
  }

  if (i >= argv.length) {
    if (yes) return "--yes is only used with `seshi local capture` or `seshi local reset`";
    return {
      kind: "start",
      ...(dir !== undefined ? { dir } : {}),
      ...(port !== undefined ? { port } : {}),
      open,
      json,
    };
  }

  const sub = argv[i] as string;
  const rest = argv.slice(i + 1);

  if (sub === "reset" || sub === "capture") {
    if (port !== undefined) return `--port cannot be used with \`seshi local ${sub}\``;
    if (!open) return `--no-open cannot be used with \`seshi local ${sub}\``;
    let backfill: string | undefined;
    let noBackfill = false;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--yes" || w === "-y") yes = true;
      else if (w === "--json") json = true;
      else if (w === "--dir") {
        const value = rest[j + 1];
        if (value === undefined || value.startsWith("--")) return "--dir needs a path";
        dir = value;
        j++;
      } else if (sub === "capture" && w === "--no-backfill") noBackfill = true;
      else if (sub === "capture" && (w === "--backfill" || w.startsWith("--backfill="))) {
        const value = w.includes("=") ? w.slice(w.indexOf("=") + 1) : rest[j + 1];
        if (value === undefined || value.startsWith("--"))
          return "--backfill needs a duration (30d) or all";
        const problem = backfillSinceProblem(value);
        if (problem) return problem;
        backfill = value;
        if (!w.includes("=")) j++;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    if (backfill !== undefined && noBackfill) return "--backfill and --no-backfill conflict";
    if (sub === "capture") {
      return {
        kind: sub,
        ...(dir !== undefined ? { dir } : {}),
        yes,
        json,
        ...(backfill !== undefined ? { backfill } : {}),
        ...(noBackfill ? { noBackfill } : {}),
      };
    }
    return { kind: sub, ...(dir !== undefined ? { dir } : {}), yes, json };
  }

  if (port !== undefined || !open || yes) {
    return `options before '${sub}' are limited to --dir`;
  }
  const forwarded = json ? [...rest, "--json"] : rest;
  return {
    kind: "passthrough",
    ...(dir !== undefined ? { dir } : {}),
    command: sub,
    argv: forwarded,
  };
}

function sandboxContext(
  ctx: CommandContext,
  layout: SandboxLayout,
  argv: string[],
  captureOutput?: { out: string[]; err: string[] },
): CommandContext {
  return {
    ...ctx,
    argv,
    env: sandboxEnv(ctx.env, layout),
    stdout: captureOutput ? (line) => captureOutput.out.push(line) : ctx.stdout,
    stderr: captureOutput ? (line) => captureOutput.err.push(line) : ctx.stderr,
    // Never inherit custom keychain/secrets backend from outer profile unless injected for tests.
    ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
  };
}

function recordCountOf(m: SessionMetadata): number {
  if (m.normalized) return m.normalized.records;
  return m.traces.find((t) => t.content_hash === m.head)?.records ?? 0;
}

function formatRedactionCounts(counts: Readonly<Record<string, number>>): string {
  return Object.entries(counts)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([rule, n]) =>
      rule === "sensitive-file" ? `${rule} ${n} (Read .env withheld)` : `${rule} ${n}`,
    )
    .join(", ");
}

function shortenPath(path: string, home: string): string {
  if (path === home) return "~";
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

function firstErrorLine(lines: readonly string[]): string {
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  return nonEmpty[0] ?? "command failed";
}

function formatDirFlag(dir: string | undefined): string {
  return dir !== undefined ? ` --dir ${JSON.stringify(dir)}` : "";
}

type RealDestinationResult =
  | {
      ok: true;
      account: ReturnType<typeof openAccount>;
      server?: string;
      serverlessUrl?: string;
      /** The real profile's files and folders a reset must never delete. */
      protectedPaths: ProtectedPath[];
    }
  | { ok: false; error: unknown; message: string };

/** Inspect the user's real CLI config without writing anything, resolving both direct
 * `[serverless] url`, `[serverless] config = ...`, and legacy `[local]` destinations, and a local
 * store's folder the way `FsStore` does. Fails closed whenever config loading or destination
 * resolution throws. */
function resolveRealDestination(ctx: CommandContext): RealDestinationResult {
  try {
    const account = openAccount(ctx);
    const server = account.cli.server;
    const protectedPaths: ProtectedPath[] = [
      { label: "CLI config", path: account.cliFile },
      { label: "CLI config folder", path: account.dir },
      { label: "capture state", path: pathsOf(ctx).paths.dir },
    ];
    let serverlessUrl: string | undefined;
    const settings = serverlessOf(account.cli);
    if (settings) {
      if (settings.config !== undefined) {
        protectedPaths.push({
          label: "store config",
          path: expandHome(settings.config, account.home),
        });
      }
      serverlessUrl = serverlessBucketUrl(account.cli, ctx.env, account.home);
      const storeDir = localStoreDir(serverlessUrl);
      if (storeDir !== undefined) protectedPaths.push({ label: "store", path: storeDir });
    }
    return {
      ok: true,
      account,
      ...(server !== undefined ? { server } : {}),
      ...(serverlessUrl !== undefined ? { serverlessUrl } : {}),
      protectedPaths,
    };
  } catch (err) {
    return {
      ok: false,
      error: err,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Why the sandbox's own CLI config would send commands anywhere but the sandbox bucket, if it
 * would: a `server`, a layered store config, or a `[serverless] url` naming another bucket. */
function sandboxConfigProblem(ctx: CommandContext, layout: SandboxLayout): string | undefined {
  const quiet = { out: [] as string[], err: [] as string[] };
  let account: ReturnType<typeof openAccount>;
  try {
    account = openAccount(sandboxContext(ctx, layout, [], quiet));
  } catch (err) {
    return `cannot read the sandbox CLI config: ${err instanceof Error ? err.message : String(err)}`;
  }
  const file = account.cliFile;
  const expected = `it must only set [serverless] url = "${layout.bucketUrl}"`;
  if (account.cli.server !== undefined) {
    return `${file} names the server ${account.cli.server}; ${expected}`;
  }
  const settings = serverlessOf(account.cli);
  if (!settings || settings.oldName || settings.url === undefined) {
    return `${file} has no [serverless] url; ${expected}`;
  }
  if (settings.config !== undefined) {
    return `${file} layers the store config ${settings.config}; ${expected}`;
  }
  let dir: string | undefined;
  try {
    dir = localStoreDir(settings.url);
  } catch {
    dir = undefined;
  }
  if (dir === undefined || !samePath(dir, layout.bucket)) {
    return `${file} points at ${settings.url}, not the sandbox bucket; ${expected}`;
  }
  return undefined;
}

export interface SampleStatus {
  state: "stored" | "removed";
  session_id: string;
  agent: string;
  records?: number;
  events?: number;
  redaction_total?: number;
  redaction_counts?: Record<string, number>;
  search_hits?: number;
}

export interface RunningLocal {
  layout: SandboxLayout;
  meta: LocalMeta;
  resumed: boolean;
  sample: SampleStatus;
  sessionsCount: number;
  explore: RunningExplore;
  url: string;
  close(): Promise<void>;
}

export interface StartLocalError {
  step: 1 | 2 | 3;
  stepName: string;
  completed: string[];
  notStarted: string[];
  code: ExitCode;
  reason: string;
  causeCode?: string;
}

export type StartLocalOutcome =
  | { ok: true; running: RunningLocal }
  | { ok: false; alreadyRunning: { pid: number; root: string } }
  | { ok: false; portBusy: { port: number; root: string; sessionsCount: number; code: string } }
  | { ok: false; failed: StartLocalError; root: string };

/** Execute the 3-step `seshi local` boot sequence (bucket init -> sample ingest/verify + search
 * index -> read-only Explore listener). Leaves no leaked locks or backends on failure. */
export async function startLocalInstance(
  ctx: CommandContext,
  options: { dir?: string; port?: number; assets?: Assets } = {},
): Promise<StartLocalOutcome> {
  const root = resolve(options.dir ?? localDataDir(ctx.env));
  const layout = sandboxLayout(root);

  const rootCheck = validateSandboxRootForStart(root);
  if (!rootCheck.ok) {
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local bucket",
        completed: [],
        notStarted: ["local bucket", "sample session", "local browser page"],
        code: EXIT.config,
        reason: rootCheck.reason,
      },
    };
  }

  try {
    assertSandboxPathsSafe(layout);
  } catch (err) {
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local bucket",
        completed: [],
        notStarted: ["local bucket", "sample session", "local browser page"],
        code: EXIT.config,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  let lock: InstanceLock;
  try {
    lock = acquireInstanceLock(layout);
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      return { ok: false, alreadyRunning: { pid: err.info.pid, root } };
    }
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local bucket",
        completed: [],
        notStarted: ["local bucket", "sample session", "local browser page"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  const completed: string[] = [];
  let meta: LocalMeta;
  let resumed = false;

  // Step 1: Initialize sandbox directories, local.json, and file:// bucket.
  try {
    // Another process may have initialized (or half-initialized) the root before we held the lock.
    const lockedCheck = validateSandboxRootForStart(root);
    if (!lockedCheck.ok) {
      lock.release();
      return {
        ok: false,
        root,
        failed: {
          step: 1,
          stepName: "initialize local bucket",
          completed,
          notStarted: ["local bucket", "sample session", "local browser page"],
          code: EXIT.config,
          reason: lockedCheck.reason,
        },
      };
    }
    assertSandboxPathsSafe(layout);
    const existing = lockedCheck.existingMeta;
    const owner = existing?.owner ?? resolveLocalOwner(ctx.env);
    resumed = existing?.sample_seeded === true;
    meta = existing ?? {
      schema: LOCAL_SCHEMA,
      created_at: new Date().toISOString(),
      seshi_version: VERSION,
      owner,
      sample_session_id: SAMPLE_SESSION_ID,
      sample_seeded: false,
    };
    // local.json goes in before any child folder, so an interrupted first start is recognized.
    if (!existing) writeLocalMeta(layout.metaFile, meta);
    ensureSandboxDirs(layout);

    const needsInit =
      !existsSync(join(layout.bucket, "seshi.json")) ||
      !existsSync(join(layout.configHome, "seshi", "config.toml"));
    if (needsInit) {
      const captured = { out: [] as string[], err: [] as string[] };
      const initCtx = sandboxContext(
        ctx,
        layout,
        ["--serverless", "--url", layout.bucketUrl, "--owner", owner, "--json"],
        captured,
      );
      const initCode = await runInitCmd(initCtx);
      if (initCode !== EXIT.ok) {
        lock.release();
        return {
          ok: false,
          root,
          failed: {
            step: 1,
            stepName: "initialize local bucket",
            completed,
            notStarted: ["sample session", "local browser page"],
            code: initCode as ExitCode,
            reason: firstErrorLine([...captured.err, ...captured.out]),
          },
        };
      }
    }
    const configProblem = sandboxConfigProblem(ctx, layout);
    if (configProblem) {
      lock.release();
      return {
        ok: false,
        root,
        failed: {
          step: 1,
          stepName: "initialize local bucket",
          completed,
          notStarted: ["sample session", "local browser page"],
          code: EXIT.config,
          reason: configProblem,
        },
      };
    }
    completed.push(`bucket initialized in ${layout.bucket}`);
  } catch (err) {
    lock.release();
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local bucket",
        completed,
        notStarted: ["sample session", "local browser page"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  // Step 2: Seed synthetic sample (first run only), verify capture state, stored metadata, and SQLite search.
  let sample: SampleStatus;
  let sessionsCount = 0;
  try {
    assertSandboxPathsSafe(layout);
    if (!meta.sample_seeded) {
      if (!existsSync(layout.sampleFile)) {
        writePrivateFile(layout.sampleFile, buildSampleTranscript(process.platform));
      }
      const captured = { out: [] as string[], err: [] as string[] };
      const uploadCtx = sandboxContext(
        ctx,
        layout,
        [layout.sampleFile, "--agent", SAMPLE_AGENT, "--json"],
        captured,
      );
      const uploadCode = await runUploadCmd(uploadCtx);
      if (uploadCode !== EXIT.ok) {
        lock.release();
        return {
          ok: false,
          root,
          failed: {
            step: 2,
            stepName: "ingest sample session",
            completed,
            notStarted: ["sample session", "local browser page"],
            code: uploadCode as ExitCode,
            reason: firstErrorLine([...captured.err, ...captured.out]),
          },
        };
      }
    }

    const inspectCtx = sandboxContext(ctx, layout, []);
    // Validate capture state before announcing readiness so corrupt state.json fails cleanly here.
    const { paths: sandboxCapturePaths } = pathsOf(inspectCtx);
    readState(sandboxCapturePaths);

    const account = openAccount(inspectCtx);
    const backend = await openBackend(inspectCtx, account, { purpose: "read" });
    try {
      const sampleMeta = await backend.getSession(SAMPLE_AGENT, SAMPLE_SESSION_ID);
      const listed = await backend.listSessions({ limit: 100 });
      sessionsCount = listed.sessions.filter((s) => s.status !== "redacted").length;

      // Always warm/catch up the SQLite search index synchronously before announcing readiness.
      const searchResult = await backend.search({ q: SAMPLE_SEARCH_TERM, limit: 5 });

      if (sampleMeta && sampleMeta.status !== "redacted") {
        const counts = sampleMeta.redaction?.counts ?? {};
        const totalRedactions = Object.values(counts).reduce((a, b) => a + b, 0);
        let eventCount: number | undefined;
        try {
          const ev = await backend.sessionEvents(
            { format: SAMPLE_AGENT, sessionId: SAMPLE_SESSION_ID },
            { from: 0, to: 1 },
          );
          eventCount = ev.session.events;
        } catch {
          eventCount = undefined;
        }
        sample = {
          state: "stored",
          session_id: SAMPLE_SESSION_ID,
          agent: SAMPLE_AGENT,
          records: recordCountOf(sampleMeta),
          ...(eventCount !== undefined ? { events: eventCount } : {}),
          redaction_total: totalRedactions,
          redaction_counts: counts,
          search_hits: searchResult.results.length,
        };
        if (!meta.sample_seeded) {
          meta = { ...meta, sample_seeded: true, seshi_version: VERSION };
          writeLocalMeta(layout.metaFile, meta);
        }
      } else if (meta.sample_seeded) {
        // User intentionally deleted the sample: remove the source transcript and its state entry
        // so Explore honors the tombstone and cannot reconstruct deleted records locally.
        rmSync(layout.sampleFile, { force: true });
        await updateState(sandboxCapturePaths, (state) => {
          const key = sessionKey(SAMPLE_AGENT, SAMPLE_SESSION_ID);
          if (!(key in state.sessions)) return false;
          delete state.sessions[key];
          return true;
        });
        sample = {
          state: "removed",
          session_id: SAMPLE_SESSION_ID,
          agent: SAMPLE_AGENT,
        };
      } else {
        throw new Error(
          `sample session ${SAMPLE_AGENT}/${SAMPLE_SESSION_ID} was not stored (it may have been filtered)`,
        );
      }
    } finally {
      await backend.close();
    }
    completed.push(
      sample.state === "stored"
        ? `sample session stored and indexed (${sessionsCount} session${sessionsCount === 1 ? "" : "s"})`
        : `bucket and search index verified (${sessionsCount} session${sessionsCount === 1 ? "" : "s"})`,
    );
  } catch (err) {
    lock.release();
    return {
      ok: false,
      root,
      failed: {
        step: 2,
        stepName: "ingest sample session",
        completed,
        notStarted: ["sample session", "local browser page"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  // Step 3: Start read-only Explore listener on loopback 127.0.0.1 (fresh ephemeral viewer token).
  let started: RunningExplore | undefined;
  try {
    const ageMs = Math.max(0, Date.now() - Date.parse(meta.created_at));
    const sinceMs = Math.max(DEFAULT_SINCE_MS, ageMs + 24 * 60 * 60 * 1000);
    const exploreCtx = sandboxContext(ctx, layout, []);
    const explore = await startExplore(
      exploreCtx,
      { ...(options.port !== undefined ? { port: options.port } : {}) },
      { ...(options.assets ? { assets: options.assets } : {}), sinceMs },
    );
    started = explore;
    lock.updatePort(explore.server.port);
    const url =
      sample.state === "stored"
        ? `${explore.server.url}#s/${encodeURIComponent(SAMPLE_AGENT)}/${encodeURIComponent(SAMPLE_SESSION_ID)}`
        : explore.server.url;

    let closed = false;
    return {
      ok: true,
      running: {
        layout,
        meta,
        resumed,
        sample,
        sessionsCount,
        explore,
        url,
        async close() {
          if (closed) return;
          closed = true;
          try {
            await explore.close();
          } finally {
            lock.release();
          }
        },
      },
    };
  } catch (err) {
    try {
      await started?.close();
    } catch {}
    lock.release();
    const code = (err as { code?: string }).code;
    if ((code === "EADDRINUSE" || code === "EACCES") && options.port !== undefined) {
      return {
        ok: false,
        portBusy: { port: options.port, root, sessionsCount, code },
      };
    }
    return {
      ok: false,
      root,
      failed: {
        step: 3,
        stepName: "start local browser page",
        completed,
        notStarted: ["local browser page"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
        ...(code ? { causeCode: code } : {}),
      },
    };
  }
}

async function runStart(ctx: CommandContext, args: LocalStartArgs): Promise<number | undefined> {
  const home = ctx.env.HOME || ctx.env.USERPROFILE || "";
  const showPath = (p: string) => (home ? shortenPath(p, home) : p);
  const dirFlag = formatDirFlag(args.dir);

  const outcome = await startLocalInstance(ctx, {
    ...(args.dir !== undefined ? { dir: args.dir } : {}),
    ...(args.port !== undefined ? { port: args.port } : {}),
  });

  if (!outcome.ok) {
    if ("alreadyRunning" in outcome) {
      const { pid, root } = outcome.alreadyRunning;
      const dirText = showPath(root);
      if (args.json) {
        return fail(
          ctx,
          true,
          EXIT.conflict,
          "already_running",
          `seshi local is already running for ${root} (pid ${pid})`,
        );
      }
      ctx.stderr(`seshi local is already running for ${dirText} (pid ${pid})`);
      ctx.stderr(`  Inspect:      seshi local${dirFlag} sessions ls`);
      ctx.stderr(`  Stop it:      press Ctrl-C in its terminal (or kill ${pid})`);
      ctx.stderr(`  Second copy:  seshi local --dir ${dirText}-2`);
      return EXIT.conflict;
    }

    if ("portBusy" in outcome) {
      const { port, root, sessionsCount, code } = outcome.portBusy;
      const dirText = showPath(root);
      if (args.json) {
        return fail(ctx, true, EXIT.config, "port", `cannot listen on 127.0.0.1:${port}: ${code}`);
      }
      ctx.stderr(
        `seshi: cannot listen on 127.0.0.1:${port} — port ${port} is ${code === "EACCES" ? "not permitted" : "already in use"}`,
      );
      ctx.stderr("");
      if (code === "EADDRINUSE") {
        ctx.stderr(
          process.platform === "win32"
            ? `  Check owner:  Get-NetTCPConnection -LocalPort ${port}`
            : `  Check owner:  lsof -nP -iTCP:${port} -sTCP:LISTEN`,
        );
      }
      ctx.stderr(
        `  Try instead:  seshi local${dirFlag} --port ${port === 65535 ? 0 : port + 1}  (or omit --port for a free port)`,
      );
      ctx.stderr(
        `  Your data is intact in ${dirText} (${sessionsCount} session${sessionsCount === 1 ? "" : "s"}).`,
      );
      return EXIT.config;
    }

    const { failed, root } = outcome;
    const dirText = showPath(root);
    if (args.json) {
      return fail(
        ctx,
        true,
        failed.code,
        "startup_failed",
        `step ${failed.step} of 3 (${failed.stepName}): ${failed.reason}`,
      );
    }
    ctx.stderr(`seshi: local startup failed at step ${failed.step} of 3 (${failed.stepName}):`);
    ctx.stderr(`  ${printable(failed.reason)}`);
    ctx.stderr("");
    if (failed.completed.length > 0) {
      ctx.stderr(`  Completed:    ${failed.completed.join("; ")}`);
    }
    ctx.stderr(`  Not started:  ${failed.notStarted.join(", ")}`);
    ctx.stderr("  Untouched:    ~/.config/seshi, agent configs, OS keychain");
    ctx.stderr("");
    ctx.stderr(`  Retry safely: seshi local${dirFlag}         (completed steps are reused)`);
    ctx.stderr(`  Start fresh:  seshi local reset${dirFlag}   (deletes ${dirText} only)`);
    return failed.code;
  }

  const { running } = outcome;
  const { layout, meta, resumed, sample, sessionsCount, explore, url } = running;
  const dirText = showPath(layout.root);
  const style = await styleFor(ctx, { json: args.json });

  if (args.json) {
    emit(
      ctx,
      true,
      {
        version: VERSION,
        resumed,
        dir: layout.root,
        bucket_url: layout.bucketUrl,
        owner: meta.owner,
        sessions_count: sessionsCount,
        sample,
        url,
        port: explore.server.port,
      },
      () => [],
    );
  } else if (!resumed) {
    const redactionLine =
      sample.state === "stored" && sample.redaction_counts
        ? `${sample.redaction_total ?? 0} match${sample.redaction_total === 1 ? "" : "es"} removed before write (0 raw secrets in bucket or search index):`
        : "";
    const countsText =
      sample.state === "stored" && sample.redaction_counts
        ? formatRedactionCounts(sample.redaction_counts)
        : "";
    const storedSummary =
      sample.state === "stored"
        ? `${sample.records ?? 0} records${sample.events !== undefined ? ` (${sample.events} events)` : ""} in 1 trace · owner ${printable(meta.owner)}`
        : "removed by user";
    const lines = [
      "",
      `${style.bold(`seshi local (${VERSION})`)} — private local sandbox, loopback only`,
      "",
      `  Data       ${dirText}  (created)`,
      `  Store      ${layout.bucketUrl}  (open local layout)`,
      "  Isolation  no agent hooks, no keychain, ~/.config/seshi untouched",
      "",
      "Sample session ingested through the real pipeline:",
      `  Session    ${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`,
      `  Stored     ${storedSummary}`,
      ...(redactionLine ? [`  Redacted   ${redactionLine}`, `             ${countsText}`] : []),
      "  Search     SQLite index ready",
      "",
      "Inspect it now:",
      "  Browser (read-only; fresh token per launch):",
      `    ${url}`,
      "",
      "  Or from another terminal (works even after Ctrl-C):",
      `    seshi local${dirFlag} sessions read ${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`,
      `    seshi local${dirFlag} search "${SAMPLE_SEARCH_TERM}"`,
      `    seshi local${dirFlag} search ${SAMPLE_PLANTED_SECRET}     # proves the secret was never indexed`,
      "",
      "Ready for real sessions later?",
      "  seshi local capture    preview agent hooks & storage before changing anything",
      "",
      `Press Ctrl-C to stop the page. Data stays in ${dirText} (\`seshi local reset${dirFlag}\` to wipe).`,
    ];
    for (const line of lines) ctx.stdout(line);
  } else {
    const createdDay = meta.created_at.slice(0, 10);
    const sampleLine =
      sample.state === "stored"
        ? `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}  (stored)`
        : `removed by user (not re-seeded; run \`seshi local reset${dirFlag}\` to restore the sample)`;
    const lines = [
      "",
      `${style.bold(`seshi local (${VERSION})`)} — resumed local sandbox`,
      "",
      `  Data       ${dirText}  (created ${createdDay})`,
      `  Store      ${layout.bucketUrl}  (${sessionsCount} session${sessionsCount === 1 ? "" : "s"} persisted, index caught up)`,
      `  Sample     ${sampleLine}`,
      `  Browser    ${url}`,
      "",
      `  seshi local${dirFlag} sessions ls   |   seshi local capture   |   seshi local reset${dirFlag}`,
      "",
      `Press Ctrl-C to stop the page. Data stays in ${dirText}.`,
    ];
    for (const line of lines) ctx.stdout(line);
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void running.close().finally(() => {
      if (!args.json) {
        ctx.stdout("");
        ctx.stdout(
          `Stopped local page. ${sessionsCount} session${sessionsCount === 1 ? "" : "s"} persisted in ${showPath(layout.bucket)}.`,
        );
        ctx.stdout(`CLI commands still work while stopped:  seshi local${dirFlag} sessions ls`);
        ctx.stdout(
          `Restart page: seshi local${dirFlag}  |  Start fresh: seshi local reset${dirFlag}`,
        );
      }
      process.exit(EXIT.ok);
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  if (args.open && !args.json) {
    const opened = ctx.terminal ? await (await ctx.terminal()).openUrl(url) : false;
    if (!opened) ctx.stderr("seshi: open the address above in a browser");
  }
  return undefined;
}

async function runPassthrough(
  ctx: CommandContext,
  args: LocalPassthroughArgs,
): Promise<number | undefined> {
  if (!PASSTHROUGH_COMMANDS.has(args.command)) {
    const hint =
      args.command === "capture"
        ? "use `seshi local capture` to preview or enable real capture"
        : args.command === "upload"
          ? "run `seshi upload` against your real profile, or `seshi local capture` to enable live capture"
          : `allowed sandbox commands: ${[...PASSTHROUGH_COMMANDS].join(", ")}`;
    return helpOrUsageError(
      ctx,
      false,
      `'${args.command}' is not available inside \`seshi local\` (${hint})`,
      USAGE,
    );
  }
  const problem = passthroughProblem(args.command, args.argv);
  if (problem) return helpOrUsageError(ctx, takeJson(args.argv).json, problem, USAGE);
  const root = resolve(args.dir ?? localDataDir(ctx.env));
  const layout = sandboxLayout(root);
  const { json } = takeJson(args.argv);
  if (!existsSync(layout.metaFile) || !existsSync(join(layout.bucket, "seshi.json"))) {
    return fail(
      ctx,
      json,
      EXIT.notFound,
      "not_initialized",
      `no local sandbox exists at ${root}; run \`seshi local${formatDirFlag(args.dir)}\` first`,
    );
  }
  try {
    assertSandboxPathsSafe(layout);
  } catch (err) {
    return fail(
      ctx,
      json,
      EXIT.config,
      "unsafe_sandbox",
      err instanceof Error ? err.message : String(err),
    );
  }
  const configProblem = sandboxConfigProblem(ctx, layout);
  if (configProblem) return fail(ctx, json, EXIT.config, "unsafe_sandbox", configProblem);
  const { main } = await import("../main");
  return main([args.command, ...args.argv], {
    env: sandboxEnv(ctx.env, layout),
    stdout: ctx.stdout,
    stderr: ctx.stderr,
    integrations: ctx.integrations,
    ...(ctx.stdin ? { stdin: ctx.stdin } : {}),
    ...(ctx.tty ? { tty: ctx.tty } : {}),
    ...(ctx.terminal ? { terminal: ctx.terminal } : {}),
    ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
    ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
    ...(ctx.exec ? { exec: ctx.exec } : {}),
  });
}

async function runReset(ctx: CommandContext, args: LocalResetArgs): Promise<number> {
  const root = resolve(args.dir ?? localDataDir(ctx.env));
  const layout = sandboxLayout(root);

  // Fail closed if the user's real CLI config cannot be loaded/resolved.
  const realDest = resolveRealDestination(ctx);
  if (!realDest.ok) {
    return fail(
      ctx,
      args.json,
      EXIT.config,
      "config",
      `cannot verify whether your real CLI config references ${root} (${realDest.message}); refusing to delete`,
    );
  }

  const initial = validateResetTarget(root, realDest.protectedPaths);
  if (!initial.ok) {
    const code =
      initial.reason === "running" || initial.reason === "in_use_by_config"
        ? EXIT.conflict
        : EXIT.config;
    return fail(ctx, args.json, code, initial.reason, initial.message);
  }
  if (!initial.exists) {
    emit(ctx, args.json, { reset: false, dir: root, reason: "not_found" }, () => [
      `Nothing to reset: ${root} does not exist.`,
    ]);
    return EXIT.ok;
  }

  if (!args.yes) {
    if (!ctx.terminal || !ctx.tty?.stdin || args.json) {
      return fail(
        ctx,
        args.json,
        EXIT.usage,
        "confirmation_required",
        `pass --yes to delete the local sandbox at ${root} (real config and agents are untouched)`,
      );
    }
    const terminal = await ctx.terminal();
    const answer = (
      await terminal.ask(
        `Delete local sandbox ${root}? (your real ~/.config/seshi and agents are untouched) [y/N] `,
      )
    )
      .trim()
      .toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      ctx.stdout("Cancelled; nothing was deleted.");
      return EXIT.ok;
    }
  }

  // Acquire the same exclusive lock startup uses, then revalidate target and real config before deleting.
  let lock: InstanceLock;
  try {
    lock = acquireInstanceLock(layout);
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "running",
        `seshi local is currently running for ${root} (pid ${err.info.pid}); stop it with Ctrl-C first`,
      );
    }
    return fail(
      ctx,
      args.json,
      EXIT.failure,
      "lock",
      err instanceof Error ? err.message : String(err),
    );
  }

  try {
    const recheckedDest = resolveRealDestination(ctx);
    if (!recheckedDest.ok) {
      return fail(
        ctx,
        args.json,
        EXIT.config,
        "config",
        `cannot verify whether your real CLI config references ${root} (${recheckedDest.message}); refusing to delete`,
      );
    }
    const finalCheck = validateResetTarget(root, recheckedDest.protectedPaths, {
      ignoreLockId: lock.instanceId,
    });
    if (!finalCheck.ok) {
      const code =
        finalCheck.reason === "running" || finalCheck.reason === "in_use_by_config"
          ? EXIT.conflict
          : EXIT.config;
      return fail(ctx, args.json, code, finalCheck.reason, finalCheck.message);
    }
    if (!finalCheck.exists) {
      emit(ctx, args.json, { reset: false, dir: root, reason: "not_found" }, () => [
        `Nothing to reset: ${root} does not exist.`,
      ]);
      return EXIT.ok;
    }

    deleteSandboxDir(finalCheck.canonical);
    emit(ctx, args.json, { reset: true, dir: finalCheck.canonical }, () => [
      `Removed local sandbox ${finalCheck.canonical}.`,
      "Your real ~/.config/seshi, agents, and keychain were not touched.",
      `Run \`seshi local${formatDirFlag(args.dir)}\` to create a fresh sandbox with the sample session.`,
    ]);
    return EXIT.ok;
  } finally {
    lock.release();
  }
}

function planErrorSummary(plan: CaptureInstallPlan): string[] {
  const errors = plan.agents
    .filter((a) => a.error !== undefined)
    .map((a) => `${a.agent}: ${a.error}`);
  if (plan.stateError) errors.push(`state: ${plan.stateError}`);
  return errors;
}

function isActionableAgent(agent: CaptureAgentPlan): boolean {
  return agent.error === undefined && agent.blocked !== true && agent.files.length > 0;
}

const STATE_ACTION_TEXT: Record<CaptureInstallPlan["stateAction"], string> = {
  create: "create capture state",
  modify: "update capture state",
  unchanged: "unchanged",
};

async function runCapture(
  ctx: CommandContext,
  args: LocalCaptureArgs,
): Promise<number | undefined> {
  const home = ctx.env.HOME || ctx.env.USERPROFILE || "";
  const showPath = (p: string) => (home ? shortenPath(p, home) : p);
  const style = await styleFor(ctx, { json: args.json });

  const realDest = resolveRealDestination(ctx);
  if (!realDest.ok) {
    return failWith(ctx, args.json, realDest.error);
  }
  const { account, server: existingServer, serverlessUrl: existingBucket } = realDest;

  const realStoreDir = defaultRealStoreDir(ctx.env);
  const realStoreUrl = pathToFileURL(realStoreDir).href.replace(/\/+$/, "");
  const owner = existingBucket ? serverlessOwner(account.cli, ctx.env) : resolveLocalOwner(ctx.env);
  const initPaths = serverlessPaths(ctx.env, account.home, realStoreUrl);
  const bucketMarkerPath = join(realStoreDir, "seshi.json");

  // Protect existing team server configs from silent overwrite.
  if (existingServer !== undefined) {
    if (args.yes) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "existing_server",
        `this machine already sends sessions to ${existingServer} (${account.cliFile}); refusing to overwrite it. Run \`seshi capture install\` to keep your server, or \`seshi logout\` first to switch to a local store.`,
      );
    }
    const plan = await planCaptureInstall(ctx);
    emit(
      ctx,
      args.json,
      {
        dry_run: true,
        existing_destination: { mode: "server", url: existingServer, config: account.cliFile },
        plan: publicPlan(plan),
      },
      () => [
        `This machine already sends sessions to ${printable(existingServer)} (${showPath(account.cliFile)}).`,
        "  seshi local stays a private sandbox and will not overwrite your server config.",
        "  To install agent hooks for your team server:  seshi capture install --dry-run",
        "  To switch to a local folder instead:          seshi logout, then seshi local capture",
      ],
    );
    return EXIT.ok;
  }

  // Compute the zero-write installer plan from the shared planner (includes state.json check).
  const plan = await planCaptureInstall(ctx);
  const planErrors = planErrorSummary(plan);
  const actionableAgents = plan.agents.filter(isActionableAgent);
  const blockedAgents = plan.agents.filter((a) => a.error === undefined && a.blocked === true);

  const destinationMode = existingBucket ? "existing_serverless" : "new_local_store";
  const targetUrl = existingBucket ?? realStoreUrl;

  if (!args.yes) {
    const detectedLines = plan.agents.flatMap((a) => {
      if (a.error) {
        return [
          `    ${a.agent.padEnd(12)} ${style.status("error", "error")}: ${printable(a.error)}`,
        ];
      }
      const fileLines = a.files.map(
        (f, idx) =>
          `    ${(idx === 0 ? a.agent : "").padEnd(12)} ${showPath(f.path)}  (${f.action}: ${f.summary})`,
      );
      const noteLines = a.notes.map(
        (n, idx) =>
          `    ${(fileLines.length === 0 && idx === 0 ? a.agent : "").padEnd(12)} ${style.warn("note")}: ${n}`,
      );
      return [...fileLines, ...noteLines];
    });

    emit(
      ctx,
      args.json,
      {
        dry_run: true,
        destination: {
          mode: destinationMode,
          url: targetUrl,
          owner,
          config: account.cliFile,
          config_exists: existsSync(account.cliFile),
          ...(existingBucket
            ? {}
            : {
                bucket_marker: bucketMarkerPath,
                storage_test: initPaths.storageTest,
              }),
        },
        state_file: plan.stateFile,
        state_exists: plan.stateExists,
        state_action: plan.stateAction,
        ...(plan.stateError ? { state_error: plan.stateError } : {}),
        agents: publicPlan(plan).agents,
        skipped: plan.skipped,
        // How `--yes` with these flags will treat past sessions: `run` (--backfill), `ask` (a
        // prompt, on a terminal and without --json; otherwise only the command is printed), or
        // `off` (--no-backfill).
        backfill: args.noBackfill
          ? { mode: "off" }
          : {
              mode: args.backfill !== undefined ? "run" : "ask",
              since: args.backfill ?? SETUP_BACKFILL_SINCE,
              visibility: "owner",
            },
      },
      () => [
        "",
        "Preview: enable live capture for your coding agents (dry run — nothing changed)",
        "",
        "  Where real sessions will go:",
        existingBucket
          ? `    Store       ${existingBucket}  (existing bucket preserved, owner ${owner})`
          : `    Store       ${realStoreUrl}  (new, separate from local sandbox)`,
        ...(existingBucket
          ? []
          : [
              `    Marker      ${showPath(bucketMarkerPath)}  (create layout marker)`,
              `    Receipt     ${showPath(initPaths.storageTest)}  (create storage-test receipt)`,
            ]),
        existingBucket
          ? `    Config      ${showPath(account.cliFile)}  (unchanged)`
          : `    Config      ${showPath(account.cliFile)}  (${existsSync(account.cliFile) ? "modify" : "create"} [serverless] + [search], owner ${owner})`,
        plan.stateError
          ? `    State       ${showPath(plan.stateFile)}  (${style.status("error", "error")}: ${printable(plan.stateError)})`
          : `    State       ${showPath(plan.stateFile)}  (${STATE_ACTION_TEXT[plan.stateAction]})`,
        "",
        "  Agent files that will change (existing hooks & settings preserved):",
        ...(detectedLines.length > 0
          ? detectedLines
          : ["    (no supported coding agents detected on this machine)"]),
        ...(plan.skipped.length > 0
          ? [`    not found    ${plan.skipped.join(", ")}  (skipped)`]
          : []),
        "",
        "  History & privacy:",
        "    - Installing reads and uploads no past transcripts: new sessions from install onward",
        "      are captured, redacted locally before write.",
        "    - To make past sessions searchable at once, the apply step offers an opt-in backfill:",
        `      it counts them here first (sessions, repos, dates), sends nothing unless you say yes,`,
        "      and stores them private to you. Scripts: --backfill 30d (or all), or --no-backfill.",
        "",
        "  How to pause, retract, or undo anytime:",
        "    Pause capture:           seshi capture pause 2h   (resume: seshi capture resume)",
        "    Exclude a repo/folder:   seshi capture off --path ~/work/private",
        "    Turn off & retract one:  /session-capture off     (inside the agent; removes stored copy)",
        "    Remove all hooks:        seshi capture uninstall  (stops new capture; already-stored sessions stay)",
        "",
        planErrors.length > 0
          ? "Fix the error(s) above before running `seshi local capture --yes`."
          : actionableAgents.length === 0
            ? blockedAgents.length > 0
              ? "No detected agent can be installed automatically (see notes above)."
              : "Install a supported agent (or name one with `seshi capture install <agent>`) when ready."
            : "To apply:  seshi local capture --yes",
      ],
    );
    return planErrors.length > 0 ? EXIT.config : EXIT.ok;
  }

  // Apply path (`--yes`): revalidate before mutating anything.
  if (planErrors.length > 0) {
    return fail(
      ctx,
      args.json,
      EXIT.config,
      "invalid_capture_state",
      `cannot install capture hooks: ${planErrors.join("; ")}`,
    );
  }
  if (plan.agents.length === 0) {
    return fail(
      ctx,
      args.json,
      EXIT.notFound,
      "no_agent",
      `no supported coding agents detected (${plan.skipped.join(", ")}); nothing changed`,
    );
  }
  if (actionableAgents.length === 0) {
    const reasons = blockedAgents.flatMap((a) => a.notes.map((n) => `${a.agent}: ${n}`)).join("; ");
    return fail(
      ctx,
      args.json,
      EXIT.conflict,
      "agents_blocked",
      `no detected agent can be installed (${reasons || "existing non-seshi files block install"}); nothing changed`,
    );
  }

  // An existing destination must be a seshi bucket this machine can write before hooks start
  // sending sessions to it.
  if (existingBucket) {
    try {
      const bucket = await openServerless({
        cli: account.cli,
        env: ctx.env,
        home: account.home,
        integrations: await ctx.integrations(),
        secrets: account.secrets,
        write: true,
        search: false,
      });
      await bucket.close();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return fail(
        ctx,
        args.json,
        EXIT.config,
        "destination_unusable",
        `cannot capture into ${existingBucket} (${account.cliFile}): ${why}; no agent hooks were installed`,
      );
    }
  }

  // Configure dedicated durable local store if no destination was configured yet.
  let configuredNewStore = false;
  if (!existingBucket) {
    const captured = { out: [] as string[], err: [] as string[] };
    const initCode = await runInitCmd({
      ...ctx,
      argv: ["--serverless", "--url", realStoreUrl, "--owner", owner, "--json"],
      stdout: (line) => captured.out.push(line),
      stderr: (line) => captured.err.push(line),
    });
    if (initCode !== EXIT.ok) {
      return fail(
        ctx,
        args.json,
        initCode as ExitCode,
        "init_failed",
        firstErrorLine([...captured.err, ...captured.out]),
      );
    }
    configuredNewStore = true;
  }

  // Install hooks using the standard `seshi capture install` path.
  const installOut: string[] = [];
  const installErr: string[] = [];
  const installCode = await runCaptureCmd({
    ...ctx,
    argv: ["install", "--json"],
    stdout: (line) => installOut.push(line),
    stderr: (line) => installErr.push(line),
  });
  let installDoc: {
    installed?: { agent: string; changed: string[]; notes: string[] }[];
    failed?: { agent: string; error: string }[];
  } = {};
  try {
    installDoc = JSON.parse(installOut.join("\n")) as typeof installDoc;
  } catch {
    installDoc = {};
  }

  const installed = installDoc.installed ?? [];
  const failedAgents = installDoc.failed ?? [];
  const activeInstalled = installed.filter((r) => r.changed.length > 0);
  const anyActive =
    activeInstalled.length > 0 || (installCode === EXIT.ok && actionableAgents.length > 0);

  const capturing = installCode === EXIT.ok && anyActive;
  const appliedDoc = {
    applied: true,
    destination: {
      mode: destinationMode,
      url: targetUrl,
      configured: configuredNewStore,
      config: account.cliFile,
    },
    installed,
    ...(failedAgents.length > 0 ? { failed: failedAgents } : {}),
  };
  const appliedLines = (): string[] => [
    "",
    ...(configuredNewStore
      ? [`  ${style.status("configured", "success")}  ${targetUrl} (${showPath(account.cliFile)})`]
      : [
          `  ${style.status("kept", "success")}        ${targetUrl} (${showPath(account.cliFile)})`,
        ]),
    ...installed.flatMap((r) => [
      `  ${style.status(r.changed.length > 0 ? "installed" : "skipped", r.changed.length > 0 ? "success" : "warn")}   ${r.agent}${r.changed.length > 0 ? `: ${r.changed.map(showPath).join(", ")}` : ""}`,
      ...r.notes.map((n) => `               ${style.warn("note")}: ${n}`),
    ]),
    ...failedAgents.map(
      (f) => `  ${style.status("failed", "error")}      ${f.agent}: ${printable(f.error)}`,
    ),
    "",
    ...(capturing
      ? ["Live capture is active for new sessions."]
      : [
          "Capture was not fully enabled (see errors or notes above).",
          ...installErr.map((line) => `  ${line}`),
        ]),
    ...(capturing && sandboxExists(ctx, args.dir) ? ["", SANDBOX_SEPARATE_NOTE] : []),
  ];
  if (!args.json) emit(ctx, false, appliedDoc, appliedLines);
  // Searchable at once: past sessions too, if the user opts in (a prompt, or --backfill).
  // Capture is on whatever happens here: a backfill that fails is reported, never setup failing.
  let backfill: BackfillResult | undefined;
  if (capturing) {
    try {
      backfill = await offerBackfill(ctx, {
        ...(args.backfill !== undefined ? { since: args.backfill } : {}),
        ...(args.noBackfill ? { skip: true } : {}),
        json: args.json,
        nextSteps: false,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      backfill = { state: "failed", since: args.backfill ?? SETUP_BACKFILL_SINCE, reason };
      if (!args.json) {
        ctx.stdout(`  The backfill stopped: ${printable(reason)}`);
        ctx.stdout(`  Make past sessions searchable later:  ${backfillCommand(backfill.since)}`);
      }
    }
  }
  if (args.json) {
    emit(ctx, true, { ...appliedDoc, ...(backfill ? { backfill } : {}) }, appliedLines);
    return installCode;
  }
  if (!capturing) return installCode;
  // One block, printed last, so the next step is what is on screen when setup finishes.
  const hasSessions = (backfill?.sent ?? 0) > 0 || storedSessionsSeen(ctx);
  // Agents capture is on for: changed now, or already wired in (unchanged, with nothing noted).
  const agents = installed
    .filter((r) => r.changed.length > 0 || r.notes.length === 0)
    .map((r) => r.agent);
  for (const line of whatsNextLines({ agents, hasSessions }, style)) ctx.stdout(line);
  if (hasSessions && (await askYes(ctx, "\nOpen seshi explore now? [Y/n] "))) {
    ctx.stdout("");
    // Explore keeps running until Ctrl-C (undefined keeps the process up). Capture is on
    // whatever happens: if explore cannot start, it says why and setup still succeeds.
    const explored = await runExploreCmd({ ...ctx, argv: [] });
    return explored === undefined ? undefined : installCode;
  }
  return installCode;
}

/** Whether this machine has stored any session yet, by its capture state (as `lastUploadOf`
 * reads it, older state included). */
function storedSessionsSeen(ctx: CommandContext): boolean {
  try {
    return lastUploadOf(readState(pathsOf(ctx).paths)) !== undefined;
  } catch {
    return false;
  }
}

/** A yes/no question on the terminal, yes by default; false without a terminal to ask on. */
async function askYes(ctx: CommandContext, question: string): Promise<boolean> {
  if (ctx.tty?.stdin !== true || ctx.terminal === undefined) return false;
  try {
    const answer = await (await ctx.terminal()).ask(question);
    return /^(y(es)?)?$/i.test(answer.trim());
  } catch (err) {
    if (err instanceof Cancelled) return false;
    throw err;
  }
}

/** Whether `seshi local` made a sandbox (with its sample session) at `dir` or the default. */
function sandboxExists(ctx: CommandContext, dir: string | undefined): boolean {
  return existsSync(sandboxLayout(resolve(dir ?? localDataDir(ctx.env))).metaFile);
}

/** After `local capture --yes`: the sample session is not in the store real sessions go to. */
export const SANDBOX_SEPARATE_NOTE =
  "The sample session stays in the sandbox (seshi local search …); seshi search covers your real sessions from now on.";

export async function run(ctx: CommandContext): Promise<number | undefined> {
  const parsed = parseLocalArgs(ctx.argv);
  if (typeof parsed === "string") return helpOrUsageError(ctx, false, parsed, USAGE);
  if (parsed.kind === "help") {
    ctx.stdout(USAGE);
    return EXIT.ok;
  }
  switch (parsed.kind) {
    case "start":
      return runStart(ctx, parsed);
    case "passthrough":
      return runPassthrough(ctx, parsed);
    case "reset":
      return runReset(ctx, parsed);
    case "capture":
      return runCapture(ctx, parsed);
  }
}
