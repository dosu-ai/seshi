import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readState, sessionKey, shellWord, updateState } from "@seshi/capture";
import { type SessionMetadata, VERSION } from "@seshi/model";
import { LOCAL_VIEWER, readSessionEvents } from "@seshi/search";
import { type Account, inspectAccount, openAccount } from "../account/account";
import { writePrivateFile } from "../account/secrets";
import { openBackend } from "../backend";
import { EXIT, type ExitCode } from "../cli/exit";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { selfCommand } from "../cli/spawn";
import { printable, styleFor } from "../cli/style";
import type { Assets } from "../explore/assets";
import { pushFilesToSandbox, seedSandbox } from "../local/ingest";
import {
  buildSampleTranscript,
  SAMPLE_AGENT,
  SAMPLE_REPO,
  SAMPLE_SEARCH_TERM,
  SAMPLE_SESSION_ID,
} from "../local/sample";
import {
  AlreadyRunningError,
  acquireInstanceLock,
  activeRuntime,
  assertSandboxLayoutSafe,
  assertSandboxPathsSafe,
  DEFAULT_LOCAL_PORT,
  deleteSandboxDir,
  ensureSandboxDirs,
  type InstanceLock,
  isPidAlive,
  isValidInstanceName,
  LOCAL_SCHEMA_V2,
  type LocalCredentials,
  type LocalMeta,
  type LocalRuntimeInfo,
  localStoreDir,
  readLocalCredentials,
  readLocalMeta,
  readLockInfo,
  resolveLocalOwner,
  resolveSandboxRoot,
  type SandboxLayout,
  samePath,
  sandboxEnv,
  sandboxLayout,
  validateResetTarget,
  validateSandboxRootForStart,
  writeLocalMeta,
  writeRuntimeInfo,
} from "../local/sandbox";
import { SEED_AGENTS, type SeedAgent } from "../local/seed";
import {
  ensureLocalCredentials,
  fileLogger,
  openLocalInstance,
  startLocalHttpServer,
  writeLocalCliConfig,
} from "../local/server";
import { serverlessOf } from "../serverless/settings";
import { backfillSinceProblem } from "./backfill";
import { pathsOf } from "./capture-host";
import { DEFAULT_SINCE_MS, type RunningExplore } from "./explore";
import type { CommandContext } from "./index";
import { resolveRealDestination, runLocalCaptureSetup, SANDBOX_SEPARATE_NOTE } from "./setup";

export { SANDBOX_SEPARATE_NOTE };

const USAGE = [
  "usage: seshi local [up] [-d|--detach] [--port <n>] [--ephemeral|--rm] [--seed sample|mixed|none] [--no-open] [--json]",
  "       seshi local down [--rm] [--json]               stop a detached sandbox (--rm also deletes data)",
  "       seshi local status [--json]                    show running state, URLs, dir and session count",
  "       seshi local open [--insights | <ref>]          reopen the sandbox UI in your browser",
  "       seshi local env [--otel] [--claude-code] [--shell sh|fish|pwsh|dotenv|json]",
  "                                                      print shell exports for SDKs, curl, OTLP and CLI",
  "       seshi local exec -- <command…>                 run a command wired to this sandbox",
  "       seshi local logs [-f|--follow] [-n <lines>]    inspect sandbox server logs",
  "       seshi local push <file|dir>… [--agent <a>] [--repo <r>] [--branch <b>] [--label k=v] [--dry-run] [--wait] [--json]",
  "                                                      ingest transcript files or folders (alias: upload)",
  "       seshi local seed [--count <n>] [--agents <a,b>] [--repos <n>] [--days <n>] [--secrets] [--errors <pct>]",
  "                        [--subagents] [--seed <n>] [--wait] [--json]",
  "                                                      generate deterministic realistic sessions in bulk",
  "       seshi local reset [--seed sample|mixed|none] [--yes] [--json]",
  "                                                      wipe data (with --seed, keeps config/port/tokens)",
  "       seshi local rm [--yes] [--json]                delete the sandbox directory",
  "       seshi local <command> [args…]                  run a CLI command against the sandbox",
  "",
  "Global target flags (accepted before or after subcommands): --dir <path>, --instance <name>",
  "Default port: 127.0.0.1:7300 (--port 0 for a free port). Persistent by default (--ephemeral or --rm for throwaway runs).",
  "Nothing outside the sandbox directory is ever touched.",
  "",
  "Examples:",
  "  seshi local                                         # start foreground sandbox + browser UI on :7300",
  "  seshi local up -d --ephemeral --seed none           # throwaway background sandbox for tests/CI",
  "  seshi local seed --count 200 --secrets --wait       # populate 200 priced multi-agent sessions",
  "  seshi local push ./fixtures/ --repo acme/app --wait # push local transcripts into the sandbox",
  '  eval "$(seshi local env --otel)"                    # point CLI, SDKs, curl and OTLP at the sandbox',
  "",
  "Allowed sandbox commands: sessions, search, sql, doctor, explore, whoami, store, config,",
  "                          redact test, normalize, mcp",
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

export function passthroughProblem(command: string, argv: readonly string[]): string | undefined {
  let seenDoubleDash = false;
  for (const word of argv) {
    if (word === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (seenDoubleDash) continue;
    const flag = ESCAPING_FLAGS.find((f) => word === f || word.startsWith(`${f}=`));
    if (flag) return `${flag} is not available inside \`seshi local\` (it would leave the sandbox)`;
    if (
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

export type SeedPreset = "sample" | "mixed" | "none";

interface TargetFlags {
  dir?: string;
  instance?: string;
}

interface LocalStartArgs extends TargetFlags {
  kind: "start";
  port?: number;
  open: boolean;
  json: boolean;
  detach?: boolean;
  ephemeral?: boolean;
  rm?: boolean;
  seed?: SeedPreset;
  detachedChild?: boolean;
}

interface LocalDownArgs extends TargetFlags {
  kind: "down";
  rm: boolean;
  json: boolean;
}

interface LocalStatusArgs extends TargetFlags {
  kind: "status";
  json: boolean;
}

interface LocalOpenArgs extends TargetFlags {
  kind: "open";
  insights: boolean;
  target?: string;
  noOpen: boolean;
  json: boolean;
}

interface LocalEnvArgs extends TargetFlags {
  kind: "env";
  otel: boolean;
  claudeCode: boolean;
  shell: "sh" | "fish" | "pwsh" | "dotenv" | "json";
}

interface LocalExecArgs extends TargetFlags {
  kind: "exec";
  command: string[];
}

interface LocalLogsArgs extends TargetFlags {
  kind: "logs";
  follow: boolean;
  lines: number;
}

interface LocalPushArgs extends TargetFlags {
  kind: "push";
  paths: string[];
  agent?: string;
  repo?: string;
  branch?: string;
  owner?: string;
  labels: Record<string, string>;
  private: boolean;
  dryRun: boolean;
  wait: boolean;
  json: boolean;
}

interface LocalSeedArgs extends TargetFlags {
  kind: "seed";
  count: number;
  agents: SeedAgent[];
  repos: number;
  days: number;
  turns: number;
  seed: number;
  secrets: boolean;
  errorRate: number;
  subagents: boolean;
  owner?: string;
  wait: boolean;
  json: boolean;
}

interface LocalResetArgs extends TargetFlags {
  kind: "reset";
  yes: boolean;
  json: boolean;
  seed?: SeedPreset;
}

interface LocalRmArgs extends TargetFlags {
  kind: "rm";
  yes: boolean;
  json: boolean;
}

interface LocalCaptureArgs extends TargetFlags {
  kind: "capture";
  yes: boolean;
  json: boolean;
  backfill?: string;
  noBackfill?: boolean;
}

interface LocalPassthroughArgs extends TargetFlags {
  kind: "passthrough";
  command: string;
  argv: string[];
}

interface LocalHelpArgs {
  kind: "help";
}

type ParsedLocalArgs =
  | LocalStartArgs
  | LocalDownArgs
  | LocalStatusArgs
  | LocalOpenArgs
  | LocalEnvArgs
  | LocalExecArgs
  | LocalLogsArgs
  | LocalPushArgs
  | LocalSeedArgs
  | LocalResetArgs
  | LocalRmArgs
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

function isSeedPreset(raw: string | undefined): raw is SeedPreset {
  return raw === "sample" || raw === "mixed" || raw === "none";
}

function seedPresetError(raw: string | undefined): string {
  return `--seed takes sample, mixed, or none, not '${raw ?? ""}'`;
}

function parsePositiveInt(raw: string | undefined, flag: string, max = 100_000): number | string {
  if (raw === undefined || !/^\d+$/.test(raw)) return `${flag} needs a whole number`;
  const n = Number(raw);
  if (n < 1 || n > max) return `${flag} must be between 1 and ${max}`;
  return n;
}

function stripTargetFlags(
  argv: readonly string[],
): { dir?: string; instance?: string; rest: string[] } | string {
  let dir: string | undefined;
  let instance: string | undefined;
  const rest: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i] as string;
    if (w === "--") {
      afterDoubleDash = true;
      rest.push(w);
      continue;
    }
    if (!afterDoubleDash && (w === "--dir" || w.startsWith("--dir="))) {
      const value = w.includes("=") ? w.slice("--dir=".length) : argv[i + 1];
      if (value === undefined || (!w.includes("=") && value.startsWith("--")) || value === "") {
        return "--dir needs a path";
      }
      dir = value;
      if (!w.includes("=")) i++;
      continue;
    }
    if (!afterDoubleDash && (w === "--instance" || w.startsWith("--instance="))) {
      const value = w.includes("=") ? w.slice("--instance=".length) : argv[i + 1];
      if (value === undefined || (!w.includes("=") && value.startsWith("--")) || value === "") {
        return "--instance needs a name";
      }
      if (!isValidInstanceName(value)) {
        return `--instance must match [a-z0-9][a-z0-9._-]{0,63}, not '${value}'`;
      }
      instance = value;
      if (!w.includes("=")) i++;
      continue;
    }
    rest.push(w);
  }
  return {
    ...(dir !== undefined ? { dir } : {}),
    ...(instance !== undefined ? { instance } : {}),
    rest,
  };
}

export function parseLocalArgs(argv: readonly string[]): ParsedLocalArgs | string {
  const stripped = stripTargetFlags(argv);
  if (typeof stripped === "string") return stripped;
  const { dir, instance, rest: args } = stripped;
  const target: TargetFlags = {
    ...(dir !== undefined ? { dir } : {}),
    ...(instance !== undefined ? { instance } : {}),
  };

  let port: number | undefined;
  let open = true;
  let json = false;
  let yes = false;
  let detach = false;
  let ephemeral = false;
  let rm = false;
  let seed: SeedPreset | undefined;
  let detachedChild = false;

  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i] as string;
    if (word === "--help" || word === "-h") return { kind: "help" };
    if (word === "--no-open") {
      open = false;
      continue;
    }
    if (word === "--open") {
      open = true;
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
    if (word === "-d" || word === "--detach") {
      detach = true;
      continue;
    }
    if (word === "--ephemeral") {
      ephemeral = true;
      continue;
    }
    if (word === "--rm") {
      rm = true;
      continue;
    }
    if (word === "--_detached-child") {
      detachedChild = true;
      continue;
    }
    if (word === "--port" || word.startsWith("--port=")) {
      const raw = word.includes("=") ? word.slice("--port=".length) : args[i + 1];
      const parsed = parsePortValue(raw);
      if (typeof parsed === "string") return parsed;
      port = parsed;
      if (!word.includes("=")) i++;
      continue;
    }
    if (word === "--seed" || word.startsWith("--seed=")) {
      const raw = word.includes("=") ? word.slice("--seed=".length) : args[i + 1];
      if (!isSeedPreset(raw)) return seedPresetError(raw);
      seed = raw;
      if (!word.includes("=")) i++;
      continue;
    }
    if (word.startsWith("-")) return `unknown option ${word}`;
    break;
  }

  if (i >= args.length) {
    if (yes) return "--yes is only used with `seshi local capture`, `reset`, or `rm`";
    return {
      kind: "start",
      ...target,
      ...(port !== undefined ? { port } : {}),
      open,
      json,
      ...(detach ? { detach } : {}),
      ...(ephemeral ? { ephemeral } : {}),
      ...(rm ? { rm } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(detachedChild ? { detachedChild } : {}),
    };
  }

  const sub = args[i] as string;
  const rest = args.slice(i + 1);

  if (sub === "up" || sub === "start") {
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "-d" || w === "--detach") detach = true;
      else if (w === "--ephemeral") ephemeral = true;
      else if (w === "--rm") rm = true;
      else if (w === "--no-open") open = false;
      else if (w === "--open") open = true;
      else if (w === "--json") json = true;
      else if (w === "--_detached-child") detachedChild = true;
      else if (w === "--port" || w.startsWith("--port=")) {
        const raw = w.includes("=") ? w.slice("--port=".length) : rest[j + 1];
        const parsed = parsePortValue(raw);
        if (typeof parsed === "string") return parsed;
        port = parsed;
        if (!w.includes("=")) j++;
      } else if (w === "--seed" || w.startsWith("--seed=")) {
        const raw = w.includes("=") ? w.slice("--seed=".length) : rest[j + 1];
        if (!isSeedPreset(raw)) return seedPresetError(raw);
        seed = raw;
        if (!w.includes("=")) j++;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    if (yes) return "--yes is only used with `seshi local capture`, `reset`, or `rm`";
    return {
      kind: "start",
      ...target,
      ...(port !== undefined ? { port } : {}),
      open: detach ? false : open,
      json,
      ...(detach ? { detach } : {}),
      ...(ephemeral ? { ephemeral } : {}),
      ...(rm ? { rm } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(detachedChild ? { detachedChild } : {}),
    };
  }

  if (sub === "down" || sub === "stop") {
    for (const w of rest) {
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--rm") rm = true;
      else if (w === "--json") json = true;
      else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return { kind: "down", ...target, rm, json };
  }

  if (sub === "status") {
    for (const w of rest) {
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--json") json = true;
      else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return { kind: "status", ...target, json };
  }

  if (sub === "open") {
    let insights = false;
    let noOpen = !open;
    let ref: string | undefined;
    for (const w of rest) {
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--insights") insights = true;
      else if (w === "--no-open") noOpen = true;
      else if (w === "--json") json = true;
      else if (w.startsWith("-")) return `unknown option ${w}`;
      else if (ref === undefined) ref = w;
      else return `unexpected argument '${w}'`;
    }
    return {
      kind: "open",
      ...target,
      insights,
      ...(ref !== undefined ? { target: ref } : {}),
      noOpen,
      json,
    };
  }

  if (sub === "env") {
    let otel = false;
    let claudeCode = false;
    let shell: LocalEnvArgs["shell"] = json ? "json" : "sh";
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--otel") otel = true;
      else if (w === "--claude-code") {
        claudeCode = true;
        otel = true;
      } else if (w === "--json") {
        shell = "json";
      } else if (
        w === "--shell" ||
        w === "--format" ||
        w.startsWith("--shell=") ||
        w.startsWith("--format=")
      ) {
        const eq = w.indexOf("=");
        const raw = eq >= 0 ? w.slice(eq + 1) : rest[j + 1];
        if (
          raw !== "sh" &&
          raw !== "fish" &&
          raw !== "pwsh" &&
          raw !== "dotenv" &&
          raw !== "json"
        ) {
          return `--shell takes sh, fish, pwsh, dotenv, or json, not '${raw ?? ""}'`;
        }
        shell = raw;
        if (eq < 0) j++;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return { kind: "env", ...target, otel, claudeCode, shell };
  }

  if (sub === "exec") {
    const cmd = rest[0] === "--" ? rest.slice(1) : rest;
    if (cmd.length === 0 || cmd[0] === "--help" || cmd[0] === "-h") {
      return cmd.length === 0
        ? "exec needs a command: seshi local exec -- <command…>"
        : { kind: "help" };
    }
    return { kind: "exec", ...target, command: cmd };
  }

  if (sub === "logs") {
    let follow = false;
    let lines = 100;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "-f" || w === "--follow") follow = true;
      else if (w === "-n" || w === "--lines" || w.startsWith("--lines=")) {
        const raw = w.includes("=") ? w.slice("--lines=".length) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--lines", 50_000);
        if (typeof parsed === "string") return parsed;
        lines = parsed;
        if (!w.includes("=")) j++;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return { kind: "logs", ...target, follow, lines };
  }

  if (sub === "push" || sub === "upload") {
    const paths: string[] = [];
    let agent: string | undefined;
    let repo: string | undefined;
    let branch: string | undefined;
    let owner: string | undefined;
    const labels: Record<string, string> = {};
    let isPrivate = false;
    let dryRun = false;
    let wait = false;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--json") json = true;
      else if (w === "--private") isPrivate = true;
      else if (w === "--dry-run") dryRun = true;
      else if (w === "--wait") wait = true;
      else if (w === "--agent" || w.startsWith("--agent=")) {
        const raw = w.includes("=") ? w.slice("--agent=".length) : rest[j + 1];
        if (!raw || (!w.includes("=") && raw.startsWith("--"))) return "--agent needs a value";
        agent = raw;
        if (!w.includes("=")) j++;
      } else if (w === "--repo" || w.startsWith("--repo=")) {
        const raw = w.includes("=") ? w.slice("--repo=".length) : rest[j + 1];
        if (!raw || (!w.includes("=") && raw.startsWith("--"))) return "--repo needs a value";
        repo = raw;
        if (!w.includes("=")) j++;
      } else if (w === "--branch" || w.startsWith("--branch=")) {
        const raw = w.includes("=") ? w.slice("--branch=".length) : rest[j + 1];
        if (!raw || (!w.includes("=") && raw.startsWith("--"))) return "--branch needs a value";
        branch = raw;
        if (!w.includes("=")) j++;
      } else if (w === "--owner" || w.startsWith("--owner=")) {
        const raw = w.includes("=") ? w.slice("--owner=".length) : rest[j + 1];
        if (!raw || (!w.includes("=") && raw.startsWith("--"))) return "--owner needs a value";
        owner = raw;
        if (!w.includes("=")) j++;
      } else if (w === "--label" || w.startsWith("--label=")) {
        const raw = w.includes("=") ? w.slice("--label=".length) : rest[j + 1];
        if (!raw?.includes("=")) return "--label takes key=value";
        const eq = raw.indexOf("=");
        labels[raw.slice(0, eq)] = raw.slice(eq + 1);
        if (!w.includes("=")) j++;
      } else if (w === "--since" || w === "--all") {
        return `${w} scans your real agent folders; pass explicit file/dir paths to \`seshi local push <path>…\`, or use \`seshi upload ${w}\` against your real profile`;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else paths.push(w);
    }
    if (paths.length === 0) return "push needs at least one transcript file or folder path";
    return {
      kind: "push",
      ...target,
      paths,
      ...(agent !== undefined ? { agent } : {}),
      ...(repo !== undefined ? { repo } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(owner !== undefined ? { owner } : {}),
      labels,
      private: isPrivate,
      dryRun,
      wait,
      json,
    };
  }

  if (sub === "seed") {
    let count = 25;
    let agents: SeedAgent[] = [...SEED_AGENTS];
    let repos = 4;
    let days = 14;
    let turns = 3;
    let rngSeed = 42;
    let secrets = false;
    let errorRate = 0.1;
    let subagents = false;
    let owner: string | undefined;
    let wait = false;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j] as string;
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--json") json = true;
      else if (w === "--secrets") secrets = true;
      else if (w === "--subagents") subagents = true;
      else if (w === "--wait") wait = true;
      else if (
        w === "--count" ||
        w === "--sessions" ||
        w.startsWith("--count=") ||
        w.startsWith("--sessions=")
      ) {
        const eq = w.indexOf("=");
        const raw = eq >= 0 ? w.slice(eq + 1) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--count", 10_000);
        if (typeof parsed === "string") return parsed;
        count = parsed;
        if (eq < 0) j++;
      } else if (w === "--agents" || w.startsWith("--agents=")) {
        const raw = w.includes("=") ? w.slice("--agents=".length) : rest[j + 1];
        if (!raw) return "--agents needs a comma-separated list (claude-code,codex)";
        const list = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const a of list) {
          if (!(SEED_AGENTS as readonly string[]).includes(a)) {
            return `--agents supports ${SEED_AGENTS.join(", ")}, not '${a}'`;
          }
        }
        agents = list as SeedAgent[];
        if (!w.includes("=")) j++;
      } else if (w === "--repos" || w.startsWith("--repos=")) {
        const raw = w.includes("=") ? w.slice("--repos=".length) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--repos", 100);
        if (typeof parsed === "string") return parsed;
        repos = parsed;
        if (!w.includes("=")) j++;
      } else if (w === "--days" || w.startsWith("--days=")) {
        const raw = w.includes("=") ? w.slice("--days=".length) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--days", 365);
        if (typeof parsed === "string") return parsed;
        days = parsed;
        if (!w.includes("=")) j++;
      } else if (w === "--turns" || w.startsWith("--turns=")) {
        const raw = w.includes("=") ? w.slice("--turns=".length) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--turns", 50);
        if (typeof parsed === "string") return parsed;
        turns = parsed;
        if (!w.includes("=")) j++;
      } else if (w === "--seed" || w.startsWith("--seed=")) {
        const raw = w.includes("=") ? w.slice("--seed=".length) : rest[j + 1];
        const parsed = parsePositiveInt(raw, "--seed", 2_147_483_647);
        if (typeof parsed === "string") return parsed;
        rngSeed = parsed;
        if (!w.includes("=")) j++;
      } else if (w === "--errors" || w.startsWith("--errors=")) {
        const raw = w.includes("=") ? w.slice("--errors=".length) : rest[j + 1];
        if (!raw) return "--errors needs a percentage (e.g. 10% or 0.1)";
        const cleaned = raw.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : Number(raw);
        if (!Number.isFinite(cleaned) || cleaned < 0 || cleaned > 1) {
          return `--errors must be 0–100% (or 0–1), not '${raw}'`;
        }
        errorRate = cleaned;
        if (!w.includes("=")) j++;
      } else if (w === "--owner" || w.startsWith("--owner=")) {
        const raw = w.includes("=") ? w.slice("--owner=".length) : rest[j + 1];
        if (!raw || (!w.includes("=") && raw.startsWith("-"))) return "--owner needs a value";
        owner = raw;
        if (!w.includes("=")) j++;
      } else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return {
      kind: "seed",
      ...target,
      count,
      agents,
      repos,
      days,
      turns,
      seed: rngSeed,
      secrets,
      errorRate,
      subagents,
      ...(owner !== undefined ? { owner } : {}),
      wait,
      json,
    };
  }

  if (sub === "rm") {
    if (port !== undefined) return "--port cannot be used with `seshi local rm`";
    if (!open) return "--no-open cannot be used with `seshi local rm`";
    for (const w of rest) {
      if (w === "--help" || w === "-h") return { kind: "help" };
      if (w === "--yes" || w === "-y") yes = true;
      else if (w === "--json") json = true;
      else if (w.startsWith("-")) return `unknown option ${w}`;
      else return `unexpected argument '${w}'`;
    }
    return { kind: "rm", ...target, yes, json };
  }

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
      else if (sub === "reset" && (w === "--seed" || w.startsWith("--seed="))) {
        const raw = w.includes("=") ? w.slice("--seed=".length) : rest[j + 1];
        if (!isSeedPreset(raw)) return seedPresetError(raw);
        seed = raw;
        if (!w.includes("=")) j++;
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
        ...target,
        yes,
        json,
        ...(backfill !== undefined ? { backfill } : {}),
        ...(noBackfill ? { noBackfill } : {}),
      };
    }
    return {
      kind: sub,
      ...target,
      yes,
      json,
      ...(seed !== undefined ? { seed } : {}),
    };
  }

  if (port !== undefined || !open || yes || detach || ephemeral || rm || seed !== undefined) {
    return `options before '${sub}' are limited to --dir and --instance`;
  }
  let forwarded = rest;
  if (json) {
    const dd = rest.indexOf("--");
    forwarded = dd >= 0 ? [...rest.slice(0, dd), "--json", ...rest.slice(dd)] : [...rest, "--json"];
  }
  return {
    kind: "passthrough",
    ...target,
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

function formatTargetFlags(target: TargetFlags): string {
  return [
    ...(target.dir !== undefined ? [` --dir ${JSON.stringify(target.dir)}`] : []),
    ...(target.instance !== undefined ? [` --instance ${JSON.stringify(target.instance)}`] : []),
  ].join("");
}

function sandboxConfigProblem(ctx: CommandContext, layout: SandboxLayout): string | undefined {
  const quiet = { out: [] as string[], err: [] as string[] };
  let account: Account;
  try {
    account = inspectAccount(sandboxContext(ctx, layout, [], quiet));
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

async function countStoredSessions(backend: {
  sql(req: { sql: string; since?: string }): Promise<{ rows: unknown[][] }>;
  listSessions(opts: { limit?: number }): Promise<{ sessions: SessionMetadata[] }>;
}): Promise<number> {
  try {
    const res = await backend.sql({
      sql: "SELECT count(*) AS n FROM sessions",
      since: "1970-01-01T00:00:00Z",
    });
    const raw = res.rows[0]?.[0];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  } catch {}
  const listed = await backend.listSessions({ limit: 1000 });
  return listed.sessions.filter((s) => s.status !== "redacted").length;
}

export interface SampleStatus {
  state: "stored" | "removed" | "skipped";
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
  apiUrl: string;
  otlpUrl: string;
  creds: LocalCredentials;
  runtime: LocalRuntimeInfo;
  countSessions(): Promise<number>;
  close(options?: { beforeRelease?: () => void }): Promise<void>;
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
  | { ok: false; alreadyRunning: { pid: number; root: string; runtime?: LocalRuntimeInfo } }
  | { ok: false; portBusy: { port: number; root: string; sessionsCount: number; code: string } }
  | { ok: false; failed: StartLocalError; root: string };

async function recordSampleInCaptureState(
  sandboxCapturePaths: ReturnType<typeof pathsOf>["paths"],
  layout: SandboxLayout,
  bytes: number,
  now: Date,
): Promise<void> {
  const ts = now.toISOString();
  await updateState(sandboxCapturePaths, (st) => {
    st.sessions[sessionKey(SAMPLE_AGENT, SAMPLE_SESSION_ID)] = {
      agent: SAMPLE_AGENT,
      session_id: SAMPLE_SESSION_ID,
      path: layout.sampleFile,
      cwd: "/seshi-sample",
      first_seen: ts,
      last_seen: ts,
      sent: true,
      stored: true,
      file_offset: bytes,
      server_offset: bytes,
      sent_path: layout.sampleFile,
      aligned: true,
      uploaded_at: ts,
      last_status: "stored",
    };
    return true;
  });
}

export async function startLocalInstance(
  ctx: CommandContext,
  options: {
    dir?: string;
    instance?: string;
    port?: number;
    assets?: Assets;
    seed?: SeedPreset;
    ephemeral?: boolean;
    now?: Date;
  } = {},
): Promise<StartLocalOutcome> {
  const root = resolveSandboxRoot(ctx.env, {
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    ...(options.instance !== undefined ? { instance: options.instance } : {}),
  });
  const layout = sandboxLayout(root);

  const rootCheck = validateSandboxRootForStart(root);
  if (!rootCheck.ok) {
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local sandbox",
        completed: [],
        notStarted: ["local bucket", "sample session", "local server & UI"],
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
        stepName: "initialize local sandbox",
        completed: [],
        notStarted: ["local bucket", "sample session", "local server & UI"],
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
      const rt = activeRuntime(layout);
      const matchingRt = rt && rt.instance_id === err.info.instance_id ? rt : undefined;
      return {
        ok: false,
        alreadyRunning: {
          pid: err.info.pid,
          root,
          ...(matchingRt ? { runtime: matchingRt } : {}),
        },
      };
    }
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local sandbox",
        completed: [],
        notStarted: ["local bucket", "sample session", "local server & UI"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  const completed: string[] = [];
  let meta: LocalMeta;
  let resumed = false;
  let openedInstance: Awaited<ReturnType<typeof openLocalInstance>> | undefined;
  const log = fileLogger(layout.logFile);
  const requestedPort = options.port ?? 0;

  try {
    const lockedCheck = validateSandboxRootForStart(root);
    if (!lockedCheck.ok) {
      lock.release();
      return {
        ok: false,
        root,
        failed: {
          step: 1,
          stepName: "initialize local sandbox",
          completed,
          notStarted: ["local bucket", "sample session", "local server & UI"],
          code: EXIT.config,
          reason: lockedCheck.reason,
        },
      };
    }
    assertSandboxPathsSafe(layout);
    const existing = lockedCheck.existingMeta;
    const owner = existing?.owner ?? resolveLocalOwner(ctx.env);
    resumed = existing?.sample_seeded === true || existing?.schema === LOCAL_SCHEMA_V2;
    meta = existing ?? {
      schema: LOCAL_SCHEMA_V2,
      created_at: (options.now ?? new Date()).toISOString(),
      seshi_version: VERSION,
      owner,
      sample_session_id: SAMPLE_SESSION_ID,
      sample_seeded: false,
      ...(options.port !== undefined ? { port: options.port } : {}),
    };
    if (!existing) writeLocalMeta(layout.metaFile, meta);
    ensureSandboxDirs(layout);
    if (!existsSync(join(layout.configHome, "seshi", "config.toml"))) {
      writeLocalCliConfig(layout, owner);
    }
    const configProblem = sandboxConfigProblem(ctx, layout);
    if (configProblem) {
      lock.release();
      return {
        ok: false,
        root,
        failed: {
          step: 1,
          stepName: "initialize local sandbox",
          completed,
          notStarted: ["sample session", "local server & UI"],
          code: EXIT.config,
          reason: configProblem,
        },
      };
    }
    openedInstance = await openLocalInstance(ctx, layout, { port: requestedPort, log });
    completed.push(`sandbox initialized in ${layout.bucket}`);
  } catch (err) {
    try {
      await openedInstance?.instance.close(2000);
    } catch {}
    lock.release();
    return {
      ok: false,
      root,
      failed: {
        step: 1,
        stepName: "initialize local sandbox",
        completed,
        notStarted: ["sample session", "local server & UI"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  let sample: SampleStatus;
  let sessionsCount = 0;
  let creds: LocalCredentials;
  const seedPreset: SeedPreset = options.seed ?? "sample";

  try {
    assertSandboxLayoutSafe(layout);
    const { instance } = openedInstance;
    creds = await ensureLocalCredentials(layout, instance, meta.owner);

    const inspectCtx = sandboxContext(ctx, layout, []);
    const { paths: sandboxCapturePaths } = pathsOf(inspectCtx);
    // Validate capture state before announcing readiness so corrupt state.json fails cleanly here.
    readState(sandboxCapturePaths);

    const sessions = instance.localSessions(meta.owner, "claimed");
    const now = options.now ?? new Date();

    if (!meta.sample_seeded && seedPreset === "sample") {
      const transcript = buildSampleTranscript(process.platform, now);
      writePrivateFile(layout.sampleFile, transcript);
      const bytes = Buffer.byteLength(transcript, "utf8");
      const ingestRes = await sessions.ingest({
        format: SAMPLE_AGENT,
        encoding: "jsonl",
        session_id: SAMPLE_SESSION_ID,
        transcript,
        repo: SAMPLE_REPO,
        branch: "fix/db-pool-timeout",
        labels: { env: "local", sample: "true" },
      });
      if (ingestRes.status === "filtered") {
        throw new Error(`sample session ${SAMPLE_AGENT}/${SAMPLE_SESSION_ID} was filtered`);
      }
      await recordSampleInCaptureState(sandboxCapturePaths, layout, bytes, now);
    } else if (!meta.sample_seeded && seedPreset === "mixed") {
      const { generateSeedSessions } = await import("../local/seed");
      for (const g of generateSeedSessions({
        count: 15,
        agents: SEED_AGENTS,
        repos: 4,
        days: 14,
        seed: 42,
        secrets: true,
        errorRate: 0.15,
        subagents: true,
        turns: 3,
        now,
      })) {
        await sessions.ingest({
          format: g.format,
          encoding: g.encoding,
          session_id: g.session_id,
          transcript: g.transcript,
          repo: g.repo,
          branch: g.branch,
          labels: g.labels,
          ...(g.parent_session_id ? { parent_session_id: g.parent_session_id } : {}),
        });
      }
      meta = { ...meta, schema: LOCAL_SCHEMA_V2, sample_seeded: true, seshi_version: VERSION };
      writeLocalMeta(layout.metaFile, meta);
    }

    if (instance.search) {
      await instance.search.catchUp();
    }

    const sampleMeta = await sessions.getSession(SAMPLE_AGENT, SAMPLE_SESSION_ID);
    if (sampleMeta && sampleMeta.status !== "redacted") {
      const counts = sampleMeta.redaction?.counts ?? {};
      const totalRedactions = Object.values(counts).reduce((a, b) => a + b, 0);
      let eventCount: number | undefined;
      try {
        const ev = await readSessionEvents({
          store: instance.store,
          folder: meta.owner,
          metadata: sampleMeta,
          request: { from: 0, to: 1 },
        });
        eventCount = ev.session.events;
      } catch {
        eventCount = undefined;
      }
      const searchHits = instance.search
        ? (
            await instance.search.search(LOCAL_VIEWER, {
              q: SAMPLE_SEARCH_TERM,
              limit: 5,
            })
          ).results.length
        : 0;
      sample = {
        state: "stored",
        session_id: SAMPLE_SESSION_ID,
        agent: SAMPLE_AGENT,
        records: recordCountOf(sampleMeta),
        ...(eventCount !== undefined ? { events: eventCount } : {}),
        redaction_total: totalRedactions,
        redaction_counts: counts,
        search_hits: searchHits,
      };
      if (!meta.sample_seeded || meta.schema !== LOCAL_SCHEMA_V2) {
        meta = { ...meta, schema: LOCAL_SCHEMA_V2, sample_seeded: true, seshi_version: VERSION };
        writeLocalMeta(layout.metaFile, meta);
      }
    } else if (seedPreset === "none" && !meta.sample_seeded) {
      meta = { ...meta, schema: LOCAL_SCHEMA_V2, sample_seeded: true, seshi_version: VERSION };
      writeLocalMeta(layout.metaFile, meta);
      sample = {
        state: "skipped",
        session_id: SAMPLE_SESSION_ID,
        agent: SAMPLE_AGENT,
      };
    } else if (meta.sample_seeded) {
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

    const statusInfo = instance.search ? await instance.search.status() : undefined;
    if (statusInfo && typeof statusInfo.sessions === "number") {
      sessionsCount = statusInfo.sessions;
    } else {
      const listed = await sessions.listSessions({ limit: 1000 });
      sessionsCount = listed.sessions.filter((s) => s.status !== "redacted").length;
    }

    completed.push(
      sample.state === "stored"
        ? `sample session stored and indexed (${sessionsCount} session${sessionsCount === 1 ? "" : "s"})`
        : `sandbox verified (${sessionsCount} session${sessionsCount === 1 ? "" : "s"})`,
    );
  } catch (err) {
    try {
      await openedInstance.instance.close(2000);
    } catch {}
    lock.release();
    return {
      ok: false,
      root,
      failed: {
        step: 2,
        stepName: "ingest sample session",
        completed,
        notStarted: ["local server & UI"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
      },
    };
  }

  let started: Awaited<ReturnType<typeof startLocalHttpServer>> | undefined;
  try {
    const ageMs = Math.max(0, Date.now() - Date.parse(meta.created_at));
    const sinceMs = Math.max(DEFAULT_SINCE_MS, ageMs + 24 * 60 * 60 * 1000);
    const dirFlag = formatTargetFlags({
      ...(options.dir !== undefined ? { dir: options.dir } : {}),
      ...(options.instance !== undefined ? { instance: options.instance } : {}),
    });
    const commandPrefix = `seshi local${dirFlag} sql`;

    started = await startLocalHttpServer({
      ctx,
      layout,
      instance: openedInstance.instance,
      settings: openedInstance.settings,
      creds,
      port: requestedPort,
      sinceMs,
      commandPrefix,
      ...(options.assets ? { assets: options.assets } : {}),
      log,
    });
    lock.updatePort(started.port);

    const url =
      sample.state === "stored"
        ? `${started.uiUrl}#s/${encodeURIComponent(SAMPLE_AGENT)}/${encodeURIComponent(SAMPLE_SESSION_ID)}`
        : started.uiUrl;

    const runtime: LocalRuntimeInfo = {
      pid: process.pid,
      instance_id: lock.instanceId,
      port: started.port,
      started_at: new Date().toISOString(),
      ephemeral: options.ephemeral === true,
      api_url: started.apiUrl,
      ui_url: started.uiUrl,
      otlp_url: started.otlpUrl,
      log_file: layout.logFile,
    };
    writeRuntimeInfo(layout.runtimeFile, runtime);

    const runningHttp = started;
    const exploreCompat: RunningExplore = {
      server: {
        port: runningHttp.port,
        token: runningHttp.token,
        url: runningHttp.uiUrl,
        stop: () => runningHttp.close(),
      },
      api: runningHttp.exploreApi,
      where: runningHttp.apiUrl,
      close: () => runningHttp.close(),
    };

    let closed = false;
    return {
      ok: true,
      running: {
        layout,
        meta,
        resumed,
        sample,
        sessionsCount,
        explore: exploreCompat,
        url,
        apiUrl: runningHttp.apiUrl,
        otlpUrl: runningHttp.otlpUrl,
        creds,
        runtime,
        async countSessions() {
          try {
            if (openedInstance.instance.search) {
              const st = await openedInstance.instance.search.status();
              if (typeof st.sessions === "number") return st.sessions;
            }
          } catch {}
          return sessionsCount;
        },
        async close(closeOptions?: { beforeRelease?: () => void }) {
          if (closed) return;
          closed = true;
          try {
            await runningHttp.close();
            closeOptions?.beforeRelease?.();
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
    try {
      await openedInstance.instance.close(2000);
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
        stepName: "start local server & UI",
        completed,
        notStarted: ["local server & UI"],
        code: EXIT.failure,
        reason: err instanceof Error ? err.message : String(err),
        ...(code ? { causeCode: code } : {}),
      },
    };
  }
}

function buildEnvExports(
  layout: SandboxLayout,
  rt: LocalRuntimeInfo,
  creds: LocalCredentials,
  options: { otel: boolean; claudeCode: boolean; instance?: string },
): Record<string, string> {
  const vars: Record<string, string> = {
    SESHI_SERVER: rt.api_url,
    SESHI_TOKEN: creds.api_token,
    SESHI_LOCAL_DIR: layout.root,
  };
  if (options.instance) vars.SESHI_LOCAL_INSTANCE = options.instance;
  if (options.otel || options.claudeCode) {
    vars.OTEL_EXPORTER_OTLP_ENDPOINT = rt.otlp_url;
    vars.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
    vars.OTEL_EXPORTER_OTLP_HEADERS = `Authorization=Bearer ${creds.otlp_token}`;
  }
  if (options.claudeCode) {
    vars.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
    vars.OTEL_LOGS_EXPORTER = "otlp";
    vars.OTEL_METRICS_EXPORTER = "otlp";
  }
  return vars;
}

async function runStart(ctx: CommandContext, args: LocalStartArgs): Promise<number | undefined> {
  const home = ctx.env.HOME || ctx.env.USERPROFILE || "";
  const showPath = (p: string) => (home ? shortenPath(p, home) : p);

  let effectiveDir = args.dir;
  const ephemeral = args.ephemeral === true;
  const removeOnExit = ephemeral || args.rm === true;
  if (ephemeral && effectiveDir === undefined && !args.detachedChild) {
    effectiveDir = mkdtempSync(join(tmpdir(), "seshi-local-"));
  }
  const target: TargetFlags = {
    ...(effectiveDir !== undefined ? { dir: effectiveDir } : {}),
    ...(args.instance !== undefined ? { instance: args.instance } : {}),
  };
  const dirFlag = formatTargetFlags(target);
  const port = args.port ?? DEFAULT_LOCAL_PORT;

  if (args.detach && !args.detachedChild) {
    const root = resolveSandboxRoot(ctx.env, target);
    const layout = sandboxLayout(root);
    const existing = activeRuntime(layout);
    if (existing) {
      if (args.json) {
        return fail(
          ctx,
          true,
          EXIT.conflict,
          "already_running",
          `seshi local is already running for ${root} (pid ${existing.pid})`,
        );
      }
      ctx.stderr(`seshi local is already running for ${showPath(root)} (pid ${existing.pid})`);
      ctx.stderr(`  UI:     ${existing.ui_url}`);
      ctx.stderr(`  API:    ${existing.api_url}`);
      ctx.stderr(`  Stop:   seshi local${dirFlag} down`);
      return EXIT.conflict;
    }

    const rootCheck = validateSandboxRootForStart(root);
    if (!rootCheck.ok) {
      return fail(ctx, args.json, EXIT.config, "unsafe_sandbox", rootCheck.reason);
    }
    const startupLog = join(tmpdir(), `seshi-local-start-${process.pid}-${Date.now()}.log`);
    const logFd = openSync(startupLog, "w", 0o600);
    const childArgs = [
      ...selfCommand(),
      "local",
      "up",
      "--_detached-child",
      "--no-open",
      "--dir",
      root,
      "--port",
      String(port),
      ...(ephemeral ? ["--ephemeral"] : []),
      ...(args.rm ? ["--rm"] : []),
      ...(args.seed ? ["--seed", args.seed] : []),
    ];
    const [program, ...programArgs] = childArgs;
    const child = spawn(program as string, programArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: ctx.env as NodeJS.ProcessEnv,
      windowsHide: true,
    });
    closeSync(logFd);

    let spawnError: Error | undefined;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.once("error", (err) => {
      spawnError = err;
    });
    child.once("exit", (code, signal) => {
      exited = { code, signal };
    });

    const readStartupLogTail = (): string => {
      try {
        const text = readFileSync(startupLog, "utf8").trim();
        const lines = text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        return lines.slice(-6).join(" | ");
      } catch {
        return "";
      }
    };

    const deadline = Date.now() + 15_000;
    let readyRt: LocalRuntimeInfo | undefined;
    try {
      while (Date.now() < deadline) {
        if (spawnError) {
          return fail(
            ctx,
            args.json,
            EXIT.failure,
            "startup_failed",
            `could not spawn detached sandbox: ${spawnError.message}`,
          );
        }
        if (exited) {
          const detail = readStartupLogTail();
          return fail(
            ctx,
            args.json,
            exited.code && exited.code > 0 ? (exited.code as ExitCode) : EXIT.failure,
            "startup_failed",
            detail
              ? `detached sandbox exited (${exited.code ?? exited.signal}): ${detail}`
              : `detached sandbox exited before becoming ready (code ${exited.code ?? exited.signal}; check ${layout.logFile})`,
          );
        }
        const rt = activeRuntime(layout);
        if (rt && (child.pid === undefined || rt.pid === child.pid)) {
          try {
            const remaining = Math.max(500, Math.min(3_000, deadline - Date.now()));
            const res = await fetch(`${rt.api_url}/healthz`, {
              signal: AbortSignal.timeout(remaining),
            });
            if (res.ok) {
              readyRt = rt;
              break;
            }
          } catch {}
        }
        await Bun.sleep(150);
      }
      if (!readyRt) {
        if (child.pid !== undefined && isPidAlive(child.pid)) {
          try {
            process.kill(child.pid, "SIGTERM");
          } catch {}
        }
        child.unref();
        const detail = readStartupLogTail();
        return fail(
          ctx,
          args.json,
          EXIT.failure,
          "startup_timeout",
          detail
            ? `detached sandbox did not become ready in time: ${detail}`
            : `detached sandbox did not become ready in time (check ${layout.logFile})`,
        );
      }
      child.unref();
    } finally {
      rmSync(startupLog, { force: true });
    }
    const meta = readLocalMeta(layout.metaFile);
    const creds = readLocalCredentials(layout.credentialsFile);
    let count = 0;
    if (creds) {
      try {
        const remaining = Math.max(500, Math.min(3_000, deadline - Date.now()));
        const res = await fetch(`${readyRt.api_url}/v1/admin/jobs`, {
          headers: { authorization: `Bearer ${creds.api_token}` },
          signal: AbortSignal.timeout(remaining),
        });
        if (res.ok) {
          const doc = (await res.json()) as {
            jobs?: { name: string; backlog?: Record<string, number> }[];
          };
          count = doc.jobs?.find((j) => j.name === "search-index")?.backlog?.sessions ?? 0;
        }
      } catch {}
    }

    emit(
      ctx,
      args.json,
      {
        version: VERSION,
        detached: true,
        ephemeral: removeOnExit,
        pid: readyRt.pid,
        dir: layout.root,
        bucket_url: layout.bucketUrl,
        owner: meta?.owner ?? "local",
        sessions_count: count,
        url: readyRt.ui_url,
        api_url: readyRt.api_url,
        otlp_url: readyRt.otlp_url,
        port: readyRt.port,
      },
      () => [
        "",
        `seshi local (${VERSION}) — running in background (pid ${readyRt.pid})${removeOnExit ? " · ephemeral" : ""}`,
        "",
        `  UI         ${readyRt.ui_url}`,
        `  API        ${readyRt.api_url}/v1`,
        `  OTLP       ${readyRt.otlp_url}`,
        `  Data       ${showPath(layout.root)}  (${count} session${count === 1 ? "" : "s"})`,
        "",
        `  Wire shell:  eval "$(seshi local${dirFlag} env --otel)"`,
        `  Seed data:   seshi local${dirFlag} seed --count 100 --secrets --wait`,
        `  Push files:  seshi local${dirFlag} push <file|dir> --wait`,
        `  Stop:        seshi local${dirFlag} down${removeOnExit ? "  (deletes sandbox)" : ""}`,
      ],
    );
    return EXIT.ok;
  }

  const outcome = await startLocalInstance(ctx, {
    ...target,
    port,
    ...(args.seed !== undefined ? { seed: args.seed } : {}),
    ephemeral: removeOnExit,
  });

  if (!outcome.ok) {
    if ("alreadyRunning" in outcome) {
      const { pid, root, runtime } = outcome.alreadyRunning;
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
      if (runtime) {
        ctx.stderr(`  UI:           ${runtime.ui_url}`);
        ctx.stderr(`  API:          ${runtime.api_url}`);
      }
      ctx.stderr(`  Status:       seshi local${dirFlag} status`);
      ctx.stderr(`  Open UI:      seshi local${dirFlag} open`);
      ctx.stderr(`  Stop it:      seshi local${dirFlag} down`);
      ctx.stderr(
        `  Second copy:  seshi local --instance dev2 up --port ${port === 65535 ? 0 : port + 1}`,
      );
      return EXIT.conflict;
    }

    if ("portBusy" in outcome) {
      const { port: busyPort, root, sessionsCount, code } = outcome.portBusy;
      const dirText = showPath(root);
      if (args.json) {
        return fail(
          ctx,
          true,
          EXIT.config,
          "port",
          `cannot listen on 127.0.0.1:${busyPort}: ${code}`,
        );
      }
      ctx.stderr(
        `seshi: cannot listen on 127.0.0.1:${busyPort} — port ${busyPort} is ${code === "EACCES" ? "not permitted" : "already in use"}`,
      );
      ctx.stderr("");
      if (code === "EADDRINUSE") {
        ctx.stderr(
          process.platform === "win32"
            ? `  Check owner:  Get-NetTCPConnection -LocalPort ${busyPort}`
            : `  Check owner:  lsof -nP -iTCP:${busyPort} -sTCP:LISTEN`,
        );
      }
      ctx.stderr(
        `  Try instead:  seshi local${dirFlag} up --port ${busyPort === 65535 ? 0 : busyPort + 1}  (or --port 0 for a free port)`,
      );
      ctx.stderr(
        `  Your data is intact in ${dirText} (${sessionsCount} session${sessionsCount === 1 ? "" : "s"}).`,
      );
      return EXIT.config;
    }

    const { failed } = outcome;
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
    ctx.stderr(`  Retry safely: seshi local${dirFlag}`);
    ctx.stderr(`  Start fresh:  seshi local${dirFlag} rm --yes`);
    return failed.code;
  }

  const { running } = outcome;
  const { layout, meta, resumed, sample, sessionsCount, explore, url, apiUrl, otlpUrl } = running;
  const dirText = showPath(layout.root);
  const style = await styleFor(ctx, { json: args.json });

  if (args.json) {
    ctx.stdout(
      JSON.stringify({
        event: "ready",
        version: VERSION,
        resumed,
        ephemeral: removeOnExit,
        pid: process.pid,
        dir: layout.root,
        bucket_url: layout.bucketUrl,
        owner: meta.owner,
        sessions_count: sessionsCount,
        sample,
        url,
        ui_url: explore.server.url,
        api_url: apiUrl,
        otlp_url: otlpUrl,
        port: explore.server.port,
      }),
    );
  } else if (!args.detachedChild) {
    const redactionLine =
      sample.state === "stored" && sample.redaction_counts
        ? `${sample.redaction_total ?? 0} match${sample.redaction_total === 1 ? "" : "es"} removed before write (0 raw secrets in bucket or search index):`
        : "";
    const countsText =
      sample.state === "stored" && sample.redaction_counts
        ? formatRedactionCounts(sample.redaction_counts)
        : "";
    const headerTitle = resumed
      ? `${style.bold(`seshi local (${VERSION})`)} — resumed local dev sandbox${removeOnExit ? " (ephemeral)" : ""}`
      : `${style.bold(`seshi local (${VERSION})`)} — private local dev sandbox, loopback only${removeOnExit ? " (ephemeral)" : ""}`;
    const lines = [
      "",
      headerTitle,
      "",
      `  UI         ${url}`,
      `  API        ${apiUrl}/v1  (auth: eval "$(seshi local${dirFlag} env)")`,
      `  OTLP       ${otlpUrl}`,
      `  Data       ${dirText}  (${sessionsCount} session${sessionsCount === 1 ? "" : "s"}${removeOnExit ? ", deleted on exit" : ""})`,
      "  Isolation  no agent hooks, no keychain, ~/.config/seshi untouched",
      ...(sample.state === "stored" && !resumed
        ? [
            "",
            "Sample session ingested through the real pipeline:",
            `  Session    ${SAMPLE_AGENT}/${SAMPLE_SESSION_ID} (${SAMPLE_REPO})`,
            `  Stored     ${sample.records ?? 0} records${sample.events !== undefined ? ` (${sample.events} events)` : ""} · owner ${printable(meta.owner)}`,
            ...(redactionLine
              ? [`  Redacted   ${redactionLine}`, `             ${countsText}`]
              : []),
          ]
        : []),
      "",
      "Push data & explore from another terminal:",
      `  seshi local${dirFlag} seed --count 100 --secrets --wait`,
      `  seshi local${dirFlag} push <file|dir> --wait`,
      `  eval "$(seshi local${dirFlag} env --otel)"`,
      `  seshi local${dirFlag} search "${SAMPLE_SEARCH_TERM}"`,
      "",
      "Ready for real agent capture later?  seshi setup --local",
      "",
      removeOnExit
        ? `Press Ctrl-C to stop and delete ${dirText}.`
        : `Press Ctrl-C to stop. Data stays in ${dirText} (\`seshi local${dirFlag} rm --yes\` to delete).`,
    ];
    for (const line of lines) ctx.stdout(line);
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      const finalCount = await Promise.race([
        running.countSessions(),
        Bun.sleep(1_000).then(() => sessionsCount),
      ]);
      let ephemeralDeleted = false;
      let ephemeralKeptReason: string | undefined;
      await running.close({
        beforeRelease() {
          if (!removeOnExit) return;
          const realDest = resolveRealDestination(ctx);
          if (!realDest.ok) {
            ephemeralKeptReason = `could not verify real CLI config (${realDest.message})`;
            return;
          }
          const check = validateResetTarget(layout.root, realDest.protectedPaths, {
            ignoreLockId: running.runtime.instance_id,
          });
          if (check.ok && check.exists) {
            deleteSandboxDir(check.canonical);
            ephemeralDeleted = true;
          } else if (!check.ok) {
            ephemeralKeptReason = check.message;
          }
        },
      });
      if (!args.json && !args.detachedChild) {
        ctx.stdout("");
        if (removeOnExit) {
          if (ephemeralDeleted) {
            ctx.stdout(`Stopped and deleted ephemeral sandbox ${showPath(layout.root)}.`);
          } else {
            ctx.stderr(
              `seshi: stopped ephemeral sandbox, but kept ${showPath(layout.root)}: ${ephemeralKeptReason ?? "verification failed"}`,
            );
          }
        } else {
          ctx.stdout(
            `Stopped local sandbox. ${finalCount} session${finalCount === 1 ? "" : "s"} persisted in ${showPath(layout.bucket)}.`,
          );
          ctx.stdout(`CLI commands still work while stopped:  seshi local${dirFlag} sessions ls`);
          ctx.stdout(`Restart: seshi local${dirFlag}  |  Delete: seshi local${dirFlag} rm --yes`);
        }
      }
      process.exit(EXIT.ok);
    })();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  if (args.open && !args.json && !args.detachedChild) {
    const opened = ctx.terminal ? await (await ctx.terminal()).openUrl(url) : false;
    if (!opened) ctx.stderr("seshi: open the address above in a browser");
  }
  return undefined;
}

async function runDown(ctx: CommandContext, args: LocalDownArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const lock = readLockInfo(layout.lockFile);
  const rt = activeRuntime(layout);
  const shouldRm = args.rm || rt?.ephemeral === true;

  if (!rt) {
    if (lock && isPidAlive(lock.pid)) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "busy",
        `sandbox at ${root} is busy (pid ${lock.pid} is writing; no running server to stop)`,
      );
    }
    if (shouldRm && existsSync(layout.root)) {
      return runDeleteSandbox(ctx, { kind: "rm", dir: root, yes: true, json: args.json });
    }
    emit(ctx, args.json, { stopped: false, running: false, dir: root }, () => [
      `seshi local is not running for ${root}.`,
    ]);
    return EXIT.ok;
  }

  const targetPid = rt.pid;
  try {
    process.kill(targetPid, "SIGTERM");
  } catch (err) {
    return fail(
      ctx,
      args.json,
      EXIT.failure,
      "stop_failed",
      `could not stop pid ${targetPid}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && isPidAlive(targetPid)) {
    await Bun.sleep(100);
  }
  if (isPidAlive(targetPid)) {
    return fail(
      ctx,
      args.json,
      EXIT.failure,
      "stop_timeout",
      `pid ${targetPid} did not exit within 8s (run \`kill -9 ${targetPid}\` if stuck)`,
    );
  }

  let removed = false;
  let keptReason: string | undefined;
  if (shouldRm && existsSync(layout.root)) {
    let rmLock: InstanceLock | undefined;
    try {
      rmLock = acquireInstanceLock(layout);
    } catch (err) {
      keptReason =
        err instanceof AlreadyRunningError
          ? `sandbox was restarted concurrently (pid ${err.info.pid})`
          : err instanceof Error
            ? err.message
            : String(err);
    }
    if (rmLock) {
      try {
        const realDest = resolveRealDestination(ctx);
        if (!realDest.ok) {
          keptReason = `could not verify real CLI config (${realDest.message})`;
        } else {
          const check = validateResetTarget(root, realDest.protectedPaths, {
            ignoreLockId: rmLock.instanceId,
          });
          if (check.ok && check.exists) {
            deleteSandboxDir(check.canonical);
            removed = true;
          } else if (!check.ok) {
            keptReason = check.message;
          }
        }
      } finally {
        rmLock.release();
      }
    }
  } else if (!existsSync(layout.root) && rt.ephemeral) {
    removed = true;
  }

  emit(
    ctx,
    args.json,
    {
      stopped: true,
      pid: targetPid,
      dir: root,
      removed,
      ...(keptReason ? { kept_reason: keptReason } : {}),
    },
    () => [
      `Stopped seshi local (pid ${targetPid})${removed ? ` and removed ${root}` : ""}.`,
      ...(keptReason ? [`  Kept ${root}: ${keptReason}`] : []),
    ],
  );
  return EXIT.ok;
}

async function runStatus(ctx: CommandContext, args: LocalStatusArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const meta = readLocalMeta(layout.metaFile);
  const rt = activeRuntime(layout);
  const creds = readLocalCredentials(layout.credentialsFile);

  if (!meta && !rt) {
    emit(ctx, args.json, { exists: false, running: false, dir: root }, () => [
      `No local sandbox exists at ${root}. Run \`seshi local\` to create one.`,
    ]);
    return EXIT.ok;
  }

  let sessionsCount: number | undefined;
  if (rt && creds) {
    try {
      const res = await fetch(`${rt.api_url}/v1/admin/jobs`, {
        headers: { authorization: `Bearer ${creds.api_token}` },
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok) {
        const doc = (await res.json()) as {
          jobs?: { name: string; backlog?: Record<string, number> }[];
        };
        const search = doc.jobs?.find((j) => j.name === "search-index");
        if (typeof search?.backlog?.sessions === "number") sessionsCount = search.backlog.sessions;
      }
    } catch {}
  } else if (existsSync(join(layout.bucket, "seshi.json")) && !sandboxConfigProblem(ctx, layout)) {
    try {
      const inspectCtx = sandboxContext(ctx, layout, []);
      const account = await openAccount(inspectCtx);
      const backend = await openBackend(inspectCtx, account, { purpose: "read" });
      try {
        sessionsCount = await countStoredSessions(backend);
      } finally {
        await backend.close();
      }
    } catch {}
  }

  const doc = {
    exists: true,
    running: rt !== undefined,
    dir: layout.root,
    bucket_url: layout.bucketUrl,
    owner: meta?.owner ?? creds?.owner ?? "local",
    ...(sessionsCount !== undefined ? { sessions_count: sessionsCount } : {}),
    ...(rt
      ? {
          pid: rt.pid,
          port: rt.port,
          started_at: rt.started_at,
          ephemeral: rt.ephemeral,
          ui_url: rt.ui_url,
          api_url: rt.api_url,
          otlp_url: rt.otlp_url,
          log_file: rt.log_file,
        }
      : {}),
  };

  emit(ctx, args.json, doc, () => [
    rt
      ? `seshi local: running (pid ${rt.pid}, port ${rt.port})${rt.ephemeral ? " [ephemeral]" : ""}`
      : `seshi local: stopped`,
    `  Data       ${layout.root}`,
    `  Owner      ${doc.owner}`,
    ...(sessionsCount !== undefined ? [`  Sessions   ${sessionsCount}`] : []),
    ...(rt
      ? [
          `  UI         ${rt.ui_url}`,
          `  API        ${rt.api_url}/v1`,
          `  OTLP       ${rt.otlp_url}`,
          `  Logs       ${rt.log_file}`,
        ]
      : [`  Start      seshi local${formatTargetFlags(args)} up`]),
  ]);
  return EXIT.ok;
}

async function runOpen(ctx: CommandContext, args: LocalOpenArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const rt = activeRuntime(layout);
  if (!rt) {
    return fail(
      ctx,
      args.json,
      EXIT.notFound,
      "not_running",
      `seshi local is not running for ${root}; start it with \`seshi local${formatTargetFlags(args)} up\``,
    );
  }
  let hash = "";
  if (args.insights) hash = "#/insights";
  else if (args.target) {
    const slash = args.target.indexOf("/");
    if (slash > 0 && slash < args.target.length - 1) {
      const a = args.target.slice(0, slash);
      const b = args.target.slice(slash + 1);
      hash = /^[0-9a-f]{64}$/.test(b)
        ? `#/o/${encodeURIComponent(a)}/${encodeURIComponent(b)}`
        : `#/c/${encodeURIComponent(a)}/${encodeURIComponent(b)}`;
    }
  }
  const url = `${rt.ui_url}${hash}`;
  if (args.json) {
    emit(ctx, true, { url, port: rt.port, pid: rt.pid }, () => []);
    return EXIT.ok;
  }
  ctx.stdout(url);
  if (!args.noOpen && ctx.terminal) {
    const opened = await (await ctx.terminal()).openUrl(url);
    if (!opened) ctx.stderr("seshi: open the address above in a browser");
  }
  return EXIT.ok;
}

async function runEnv(ctx: CommandContext, args: LocalEnvArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const rt = activeRuntime(layout);
  const creds = readLocalCredentials(layout.credentialsFile);
  if (!rt || !creds) {
    return fail(
      ctx,
      args.shell === "json",
      EXIT.notFound,
      "not_running",
      `seshi local is not running for ${root}; start it first with \`seshi local${formatTargetFlags(args)} up -d\``,
    );
  }
  const vars = buildEnvExports(layout, rt, creds, {
    otel: args.otel,
    claudeCode: args.claudeCode,
    ...(args.instance ? { instance: args.instance } : {}),
  });
  if (args.shell === "json") {
    emit(ctx, true, vars, () => []);
    return EXIT.ok;
  }
  for (const [key, value] of Object.entries(vars)) {
    if (args.shell === "fish") {
      ctx.stdout(`set -gx ${key} ${shellWord(value)};`);
    } else if (args.shell === "pwsh") {
      ctx.stdout(`$env:${key} = '${value.replace(/'/g, "''")}'`);
    } else if (args.shell === "dotenv") {
      ctx.stdout(`${key}=${JSON.stringify(value)}`);
    } else {
      ctx.stdout(`export ${key}=${shellWord(value)}`);
    }
  }
  return EXIT.ok;
}

async function runExec(ctx: CommandContext, args: LocalExecArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const rt = activeRuntime(layout);
  const creds = readLocalCredentials(layout.credentialsFile);
  if (!rt || !creds) {
    return fail(
      ctx,
      false,
      EXIT.notFound,
      "not_running",
      `seshi local is not running for ${root}; start it first with \`seshi local${formatTargetFlags(args)} up -d\``,
    );
  }
  const vars = buildEnvExports(layout, rt, creds, {
    otel: true,
    claudeCode: false,
    ...(args.instance ? { instance: args.instance } : {}),
  });
  const [prog, ...cmdArgs] = args.command;
  if (!prog) return EXIT.usage;
  return new Promise<number>((resolveExit) => {
    const child = spawn(prog, cmdArgs, {
      env: { ...ctx.env, ...vars } as NodeJS.ProcessEnv,
      stdio: "inherit",
    });
    child.on("error", (err) => {
      ctx.stderr(`seshi local exec: ${err.message}`);
      resolveExit(EXIT.failure);
    });
    child.on("close", (code, signal) => {
      if (signal) resolveExit(128);
      else resolveExit(code ?? EXIT.ok);
    });
  });
}

function readBytesAt(file: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const n = readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

async function runLogs(ctx: CommandContext, args: LocalLogsArgs): Promise<number | undefined> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  if (!existsSync(layout.logFile)) {
    return fail(
      ctx,
      false,
      EXIT.notFound,
      "no_logs",
      `no log file yet at ${layout.logFile}; start the sandbox with \`seshi local${formatTargetFlags(args)} up\``,
    );
  }
  const MAX_TAIL_BYTES = 1024 * 1024;
  const initialSize = statSync(layout.logFile).size;
  const startOffset = Math.max(0, initialSize - MAX_TAIL_BYTES);
  const initialBuf = readBytesAt(layout.logFile, startOffset, initialSize - startOffset);
  let initialText = initialBuf.toString("utf8");
  if (startOffset > 0) {
    const nl = initialText.indexOf("\n");
    if (nl >= 0) initialText = initialText.slice(nl + 1);
  }
  const allLines = initialText.split("\n");
  if (allLines.at(-1) === "") allLines.pop();
  for (const line of allLines.slice(-args.lines)) ctx.stdout(line);
  if (!args.follow) return EXIT.ok;

  let offset = startOffset + initialBuf.length;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (!stopped) {
    await Bun.sleep(250);
    try {
      const size = statSync(layout.logFile).size;
      if (size > offset) {
        const chunkBuf = readBytesAt(layout.logFile, offset, size - offset);
        offset += chunkBuf.length;
        const chunk = chunkBuf.toString("utf8");
        for (const line of chunk.split("\n")) {
          if (line.length > 0) ctx.stdout(line);
        }
      } else if (size < offset) {
        offset = 0;
      }
    } catch {}
  }
  return EXIT.ok;
}

async function ensureSandboxInitializedForWrite(
  ctx: CommandContext,
  layout: SandboxLayout,
): Promise<{ ok: true } | { ok: false; code: ExitCode; kind: string; message: string }> {
  const hasReadyFiles = () =>
    existsSync(layout.metaFile) &&
    existsSync(join(layout.bucket, "seshi.json")) &&
    readLocalCredentials(layout.credentialsFile) !== undefined;
  if (hasReadyFiles()) {
    return { ok: true };
  }
  const check = validateSandboxRootForStart(layout.root);
  if (!check.ok) {
    return { ok: false, code: EXIT.config, kind: "unsafe_sandbox", message: check.reason };
  }

  let lock: InstanceLock;
  try {
    lock = acquireInstanceLock(layout);
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      if (activeRuntime(layout) && hasReadyFiles()) {
        return { ok: true };
      }
      return {
        ok: false,
        code: EXIT.conflict,
        kind: "busy",
        message: `sandbox at ${layout.root} is busy (pid ${err.info.pid}); retry once it finishes`,
      };
    }
    return {
      ok: false,
      code: EXIT.failure,
      kind: "lock",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    if (hasReadyFiles()) {
      return { ok: true };
    }
    const existingMeta = readLocalMeta(layout.metaFile);
    const owner = existingMeta?.owner ?? resolveLocalOwner(ctx.env);
    if (!existingMeta) {
      const meta: LocalMeta = {
        schema: LOCAL_SCHEMA_V2,
        created_at: new Date().toISOString(),
        seshi_version: VERSION,
        owner,
        sample_session_id: SAMPLE_SESSION_ID,
        sample_seeded: true,
      };
      writeLocalMeta(layout.metaFile, meta);
    }
    ensureSandboxDirs(layout);
    const cliConfigFile = join(layout.configHome, "seshi", "config.toml");
    if (!existsSync(cliConfigFile)) {
      writeLocalCliConfig(layout, owner);
    }
    const opened = await openLocalInstance(ctx, layout, {
      port: existingMeta?.port ?? DEFAULT_LOCAL_PORT,
    });
    try {
      await ensureLocalCredentials(layout, opened.instance, owner);
    } finally {
      await opened.instance.close(2000);
    }
    return { ok: true };
  } finally {
    lock.release();
  }
}

async function runPush(ctx: CommandContext, args: LocalPushArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  if (!args.dryRun) {
    const init = await ensureSandboxInitializedForWrite(ctx, layout);
    if (!init.ok) {
      return fail(ctx, args.json, init.code, init.kind, init.message);
    }
    try {
      assertSandboxLayoutSafe(layout);
    } catch (err) {
      return fail(
        ctx,
        args.json,
        EXIT.config,
        "unsafe_sandbox",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  let summary: Awaited<ReturnType<typeof pushFilesToSandbox>>;
  try {
    summary = await pushFilesToSandbox(ctx, layout, args.paths, {
      ...(args.agent ? { agent: args.agent } : {}),
      ...(args.repo ? { repo: args.repo } : {}),
      ...(args.branch ? { branch: args.branch } : {}),
      ...(args.owner ? { owner: args.owner } : {}),
      labels: args.labels,
      private: args.private,
      dryRun: args.dryRun,
      wait: args.wait,
      progress: !args.json,
    });
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "busy",
        `sandbox at ${root} is busy (pid ${err.info.pid}); retry once it finishes`,
      );
    }
    return fail(
      ctx,
      args.json,
      EXIT.failure,
      "push_failed",
      err instanceof Error ? err.message : String(err),
    );
  }
  const waitTimedOut = summary.index_wait === "timeout";
  const style = await styleFor(ctx, { json: args.json });
  emit(ctx, args.json, { dry_run: args.dryRun, dir: layout.root, ...summary }, () => [
    args.dryRun
      ? `${style.status("Dry run", "progress")}: would push ${summary.stored} session${summary.stored === 1 ? "" : "s"} (${summary.skipped} skipped)`
      : `${style.status("Pushed", summary.failed > 0 || waitTimedOut ? "warn" : "success")} ${summary.stored} session${summary.stored === 1 ? "" : "s"} in ${summary.duration_ms}ms${summary.filtered > 0 ? ` · ${summary.filtered} filtered` : ""}${summary.skipped > 0 ? ` · ${summary.skipped} skipped` : ""}${summary.failed > 0 ? ` · ${summary.failed} failed` : ""}`,
    ...(waitTimedOut
      ? ["  warning: search index did not catch up before timeout (sessions were stored)"]
      : []),
    ...summary.outcomes
      .filter((o) => o.status === "failed" || o.status === "skipped")
      .slice(0, 10)
      .map(
        (o) =>
          `  ${o.status}: ${printable(o.path ?? o.session_id)}${o.reason ? ` (${printable(o.reason)})` : ""}`,
      ),
  ]);
  return summary.failed > 0 || waitTimedOut ? EXIT.failure : EXIT.ok;
}

async function runSeed(ctx: CommandContext, args: LocalSeedArgs): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const init = await ensureSandboxInitializedForWrite(ctx, layout);
  if (!init.ok) {
    return fail(ctx, args.json, init.code, init.kind, init.message);
  }
  try {
    assertSandboxLayoutSafe(layout);
  } catch (err) {
    return fail(
      ctx,
      args.json,
      EXIT.config,
      "unsafe_sandbox",
      err instanceof Error ? err.message : String(err),
    );
  }
  let summary: Awaited<ReturnType<typeof seedSandbox>>;
  try {
    summary = await seedSandbox(
      ctx,
      layout,
      {
        count: args.count,
        agents: args.agents,
        repos: args.repos,
        days: args.days,
        turns: args.turns,
        seed: args.seed,
        secrets: args.secrets,
        errorRate: args.errorRate,
        subagents: args.subagents,
      },
      {
        ...(args.owner ? { owner: args.owner } : {}),
        wait: args.wait,
        progress: !args.json,
      },
    );
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "busy",
        `sandbox at ${root} is busy (pid ${err.info.pid}); retry once it finishes`,
      );
    }
    return fail(
      ctx,
      args.json,
      EXIT.failure,
      "seed_failed",
      err instanceof Error ? err.message : String(err),
    );
  }
  const waitTimedOut = summary.index_wait === "timeout";
  const style = await styleFor(ctx, { json: args.json });
  emit(ctx, args.json, { dir: layout.root, seed: args.seed, ...summary }, () => [
    `${style.status("Seeded", summary.failed > 0 || waitTimedOut ? "warn" : "success")} ${summary.stored} session${summary.stored === 1 ? "" : "s"} in ${summary.duration_ms}ms (seed=${args.seed}, ${summary.repos} repo${summary.repos === 1 ? "" : "s"}, ${Object.entries(
      summary.agents,
    )
      .map(([a, n]) => `${a}=${n}`)
      .join(", ")})`,
    ...(summary.failed > 0 ? [`  ${summary.failed} failed`] : []),
    ...(waitTimedOut
      ? ["  warning: search index did not catch up before timeout (sessions were stored)"]
      : []),
    `  Browse:  seshi local${formatTargetFlags(args)} open`,
    `  Search:  seshi local${formatTargetFlags(args)} search "pool timeout"`,
  ]);
  return summary.failed > 0 || waitTimedOut ? EXIT.failure : EXIT.ok;
}

async function runPassthrough(
  ctx: CommandContext,
  args: LocalPassthroughArgs,
): Promise<number | undefined> {
  if (!PASSTHROUGH_COMMANDS.has(args.command)) {
    const hint = `allowed sandbox commands: ${[...PASSTHROUGH_COMMANDS].join(", ")} (or up, down, status, open, env, exec, logs, push, seed, reset, rm)`;
    return helpOrUsageError(
      ctx,
      takeJson(args.argv).json,
      `'${args.command}' is not available inside \`seshi local\` (${hint})`,
      USAGE,
    );
  }
  const problem = passthroughProblem(args.command, args.argv);
  if (problem) return helpOrUsageError(ctx, takeJson(args.argv).json, problem, USAGE);
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);
  const { json } = takeJson(args.argv);
  if (!existsSync(layout.metaFile) || !existsSync(join(layout.bucket, "seshi.json"))) {
    return fail(
      ctx,
      json,
      EXIT.notFound,
      "not_initialized",
      `no local sandbox exists at ${root}; run \`seshi local${formatTargetFlags(args)}\` first`,
    );
  }
  try {
    assertSandboxLayoutSafe(layout);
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

  const env = sandboxEnv(ctx.env, layout);
  const rt = activeRuntime(layout);
  const creds = readLocalCredentials(layout.credentialsFile);

  const HTTP_ROUTABLE = new Set(["sessions", "search", "sql", "whoami", "mcp"]);
  if (rt && creds && HTTP_ROUTABLE.has(args.command)) {
    env.SESHI_SERVER = rt.api_url;
    env.SESHI_TOKEN = creds.api_token;
  } else if (
    (args.command === "store" || args.command === "config") &&
    existsSync(layout.serverConfig)
  ) {
    env.SESHI_CONFIG = layout.serverConfig;
  }

  const { main } = await import("../main");
  return main([args.command, ...args.argv], {
    env,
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

async function runDeleteSandbox(
  ctx: CommandContext,
  args: LocalResetArgs | LocalRmArgs,
): Promise<number> {
  const root = resolveSandboxRoot(ctx.env, args);
  const layout = sandboxLayout(root);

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
      `Nothing to remove: ${root} does not exist.`,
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
        `seshi local is currently running for ${root} (pid ${err.info.pid}); stop it with \`seshi local down\` or Ctrl-C first`,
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
        `Nothing to remove: ${root} does not exist.`,
      ]);
      return EXIT.ok;
    }

    if (args.kind === "reset" && args.seed !== undefined) {
      try {
        assertSandboxPathsSafe(layout);
      } catch (err) {
        return fail(
          ctx,
          args.json,
          EXIT.config,
          "unsafe_path",
          err instanceof Error ? err.message : String(err),
        );
      }
      if (existsSync(layout.bucket)) {
        for (const entry of readdirSync(layout.bucket)) {
          if (entry === "tokens" || entry === "seshi.json") continue;
          rmSync(join(layout.bucket, entry), { recursive: true, force: true });
        }
      }
      rmSync(join(layout.cacheHome, "seshi"), { recursive: true, force: true });
      rmSync(join(layout.stateHome, "seshi"), { recursive: true, force: true });
      rmSync(layout.sampleFile, { force: true });
      const freshMeta: LocalMeta = {
        ...finalCheck.meta,
        schema: LOCAL_SCHEMA_V2,
        seshi_version: VERSION,
        sample_seeded: args.seed === "none",
      };
      writeLocalMeta(layout.metaFile, freshMeta);
      ensureSandboxDirs(layout);
      const cliConfigFile = join(layout.configHome, "seshi", "config.toml");
      if (!existsSync(cliConfigFile) || sandboxConfigProblem(ctx, layout) !== undefined) {
        writeLocalCliConfig(layout, freshMeta.owner);
      }
      const opened = await openLocalInstance(ctx, layout, {
        port: freshMeta.port ?? DEFAULT_LOCAL_PORT,
      });
      let count = 0;
      try {
        await ensureLocalCredentials(layout, opened.instance, freshMeta.owner);
        const sessions = opened.instance.localSessions(freshMeta.owner, "claimed");
        const now = new Date();
        if (args.seed === "sample") {
          const transcript = buildSampleTranscript(process.platform, now);
          writePrivateFile(layout.sampleFile, transcript);
          await sessions.ingest({
            format: SAMPLE_AGENT,
            encoding: "jsonl",
            session_id: SAMPLE_SESSION_ID,
            transcript,
            repo: SAMPLE_REPO,
            branch: "fix/db-pool-timeout",
            labels: { env: "local", sample: "true" },
          });
          const sandboxCapturePaths = pathsOf(sandboxContext(ctx, layout, [])).paths;
          await recordSampleInCaptureState(
            sandboxCapturePaths,
            layout,
            Buffer.byteLength(transcript, "utf8"),
            now,
          );
          writeLocalMeta(layout.metaFile, { ...freshMeta, sample_seeded: true });
        } else if (args.seed === "mixed") {
          const { generateSeedSessions } = await import("../local/seed");
          for (const g of generateSeedSessions({
            count: 15,
            agents: SEED_AGENTS,
            repos: 4,
            days: 14,
            seed: 42,
            secrets: true,
            errorRate: 0.15,
            subagents: true,
            turns: 3,
            now,
          })) {
            await sessions.ingest({
              format: g.format,
              encoding: g.encoding,
              session_id: g.session_id,
              transcript: g.transcript,
              repo: g.repo,
              branch: g.branch,
              labels: g.labels,
              ...(g.parent_session_id ? { parent_session_id: g.parent_session_id } : {}),
            });
          }
          writeLocalMeta(layout.metaFile, { ...freshMeta, sample_seeded: true });
        }
        if (opened.instance.search) {
          await opened.instance.search.catchUp();
          const st = await opened.instance.search.status();
          count = st.sessions;
        }
      } finally {
        await opened.instance.close(2000);
      }
      emit(
        ctx,
        args.json,
        { reset: true, dir: finalCheck.canonical, seed: args.seed, sessions_count: count },
        () => [
          `Reset local sandbox ${finalCheck.canonical} (seed=${args.seed}, ${count} session${count === 1 ? "" : "s"}).`,
        ],
      );
      return EXIT.ok;
    }

    deleteSandboxDir(finalCheck.canonical);
    emit(ctx, args.json, { reset: true, dir: finalCheck.canonical }, () => [
      `Removed local sandbox ${finalCheck.canonical}.`,
      "Your real ~/.config/seshi, agents, and keychain were not touched.",
      `Run \`seshi local${formatTargetFlags(args)}\` to create a fresh sandbox.`,
    ]);
    return EXIT.ok;
  } finally {
    lock.release();
  }
}

export async function run(ctx: CommandContext): Promise<number | undefined> {
  const parsed = parseLocalArgs(ctx.argv);
  if (typeof parsed === "string") return helpOrUsageError(ctx, false, parsed, USAGE);
  if (parsed.kind === "help") {
    ctx.stdout(USAGE);
    return EXIT.ok;
  }
  const envInstance = ctx.env.SESHI_LOCAL_INSTANCE?.trim();
  if (
    envInstance &&
    !ctx.env.SESHI_LOCAL_DIR?.trim() &&
    !("dir" in parsed && parsed.dir !== undefined) &&
    !("instance" in parsed && parsed.instance !== undefined) &&
    !isValidInstanceName(envInstance)
  ) {
    const json = "json" in parsed ? parsed.json === true : takeJson(ctx.argv).json;
    return fail(
      ctx,
      json,
      EXIT.usage,
      "usage",
      `invalid SESHI_LOCAL_INSTANCE ${JSON.stringify(envInstance)}: use 1-64 lowercase letters, digits, ".", "_", or "-"`,
    );
  }
  switch (parsed.kind) {
    case "start":
      return runStart(ctx, parsed);
    case "down":
      return runDown(ctx, parsed);
    case "status":
      return runStatus(ctx, parsed);
    case "open":
      return runOpen(ctx, parsed);
    case "env":
      return runEnv(ctx, parsed);
    case "exec":
      return runExec(ctx, parsed);
    case "logs":
      return runLogs(ctx, parsed);
    case "push":
      return runPush(ctx, parsed);
    case "seed":
      return runSeed(ctx, parsed);
    case "reset":
    case "rm":
      return runDeleteSandbox(ctx, parsed);
    case "passthrough":
      return runPassthrough(ctx, parsed);
    case "capture":
      if (!parsed.json) {
        ctx.stderr(
          "seshi: warning: `seshi local capture` moved to `seshi setup --local` so `seshi local` never touches your real profile",
        );
      }
      return runLocalCaptureSetup(ctx, parsed, "seshi setup --local");
  }
}
