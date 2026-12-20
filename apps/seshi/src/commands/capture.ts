import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendSpool,
  type CapturePaths,
  type CaptureState,
  captureRules,
  decide,
  deniedWhere,
  endPause,
  forgetHandedTranscript,
  freeze,
  goneFromRepo,
  heldOr,
  identifyFiled,
  installedCommand,
  isPaused,
  keptPlaces,
  PEER,
  piAlias,
  type Released,
  readHead,
  readSpool,
  readState,
  rebuildKey,
  releaseHolds,
  repoOfKey,
  type SessionState,
  StateUnreadable,
  sessionHistory,
  sessionKey,
  sessionPlaces,
  sessionToggle,
  sessionWord,
  spoolCount,
  stateFacts,
  subsessionKeys,
  updateState,
  uploadedOffset,
  uploaderRunning,
  uploadId,
  within,
} from "@seshi/capture";
import { readTraced } from "@seshi/capture/fast";
import { parseDuration } from "@seshi/config";
import type { CaptureAgent, InstallContext, InstallStatus, PlannedFile } from "@seshi/kit";
import {
  commandLine,
  commandWords,
  expandTilde,
  handedTranscriptDir,
  normalCommandLine,
  traceparentId,
} from "@seshi/kit";
import { type Account, inspectAccount } from "../account/account";
import { allCaptureAgents, CAPTURE_AGENTS, captureAgent } from "../capture-agents";
import {
  readCliText,
  rulePath,
  setCapturePath,
  setTableKey,
  writeCliConfig,
} from "../capture-config";
import {
  installService,
  exec as realExec,
  serviceEntry,
  serviceInstalled,
  uninstallService,
} from "../capture-service";
import { EXIT, type ExitCode } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { hookCommand, inNpxCache, isCompiled } from "../cli/spawn";
import { printable, type Style, styleFor } from "../cli/style";
import { isServerless } from "../serverless/settings";
import { hostOf, pathsOf, startUploader } from "./capture-host";
import type { CommandContext } from "./index";

const USAGE = [
  "usage: seshi capture install [<agent>…] [--service] [--command <program>] [--dry-run]",
  "       seshi capture install claude-code --cloud [--server <url>] [--repo <folder>] [--dry-run]",
  "       seshi capture uninstall [<agent>…] [--service] [--command <program>] [--keep-command <program>…]",
  "       seshi capture uninstall claude-code --cloud [--repo <folder>]",
  "       seshi capture status [--session [<id>]] [--agent <agent>]",
  "       seshi capture pause [<duration>]",
  "       seshi capture resume",
  "       seshi capture off|on [--session [<id>]] [--agent <agent>]",
  "       seshi capture off|on --path <folder>",
  "       seshi capture resend --all | --session [<id>] [--agent <agent>] [--release]",
].join("\n");

interface Args {
  positionals: string[];
  session?: string | true;
  agent?: string;
  path?: string;
  service?: boolean;
  command?: string;
  keepCommands?: string[];
  all?: boolean;
  /** `resend --session --release`: accept where a held session's folders are now. */
  release?: boolean;
  "dry-run"?: boolean;
  /** Install in a repository, for its Claude Code cloud sessions (`capture-cloud.ts`). */
  cloud?: boolean;
  server?: string;
  repo?: string;
}

/** The flags, by hand: `--session` takes an optional value, which `parseArgs` cannot. */
export function parseCaptureArgs(argv: readonly string[]): Args | string {
  const args: Args = { positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      i++;
      return next;
    };
    switch (word) {
      case "--session":
        args.session = value() ?? true;
        break;
      case "--agent": {
        const v = value();
        if (!v) return "--agent needs an agent name";
        args.agent = v;
        break;
      }
      case "--path": {
        const v = value();
        if (!v) return "--path needs a folder";
        args.path = v;
        break;
      }
      case "--command": {
        const v = value();
        if (!v) return "--command needs a program";
        args.command = v;
        break;
      }
      case "--keep-command": {
        const v = value();
        if (!v) return "--keep-command needs a program";
        args.keepCommands ??= [];
        args.keepCommands.push(v);
        break;
      }
      case "--service":
        args.service = true;
        break;
      case "--cloud":
        args.cloud = true;
        break;
      case "--server": {
        const v = value();
        if (!v) return "--server needs a URL";
        args.server = v;
        break;
      }
      case "--repo": {
        const v = value();
        if (!v) return "--repo needs a folder";
        args.repo = v;
        break;
      }
      case "--all":
        args.all = true;
        break;
      case "--release":
        args.release = true;
        break;
      case "--dry-run":
        args["dry-run"] = true;
        break;
      default:
        if (word.startsWith("--")) return `unknown option ${word}`;
        args.positionals.push(word);
    }
  }
  return args;
}

function accountOrNone(ctx: CommandContext): Account | undefined {
  try {
    return inspectAccount(ctx);
  } catch {
    return undefined;
  }
}

/** The sessions an agent's hooks recorded for a run (`HookResult.traced`). */
export type TracedSessions = (agent: string, trace: string) => string[];

export function tracedSessions(ctx: CommandContext): TracedSessions {
  const { paths } = pathsOf(ctx);
  return (agent, trace) => readTraced(paths, agent, trace);
}

/** Recent top-level sessions of `agent`, or any, that ran in `cwd` or a folder above it. */
function recentHere(
  state: CaptureState,
  agent: string | undefined,
  cwd: string,
  now: Date,
): SessionState[] {
  return Object.values(state.sessions)
    .filter(
      (s) =>
        (!agent || s.agent === agent) &&
        s.parent_session_id === undefined &&
        s.cwd !== undefined &&
        within(cwd, s.cwd, process.platform) &&
        now.getTime() - Date.parse(s.last_seen ?? s.first_seen) < 24 * 3600 * 1000,
    )
    .sort((a, b) => (b.last_seen ?? "").localeCompare(a.last_seen ?? ""));
}

export function resolveSession(
  args: Args,
  state: CaptureState,
  env: Record<string, string | undefined>,
  cwd: string,
  now: Date,
  traced?: TracedSessions,
): { agent: string; id: string } | string {
  // Devin's commands inherit the run's trace id, which its SessionStart hook recorded. It names
  // the session only when one session recorded it.
  const trace = traceparentId(env.DEVIN_TRACEPARENT);
  const devinRun = trace && traced ? traced("devin", trace) : [];
  const devin = devinRun.length === 1 ? devinRun[0] : undefined;
  // SESHI_SESSION_ID names a session of SESHI_AGENT. Another agent started from that agent's
  // shell (Copilot or Codex run from Claude Code) inherits both: asked about itself, it skips them.
  // Which of two agents runs inside the other can't be told from the environment: asked about
  // "this session" with both in sight, it asks which.
  if (args.session === true && !args.agent) {
    const seen = [
      ...(env.SESHI_SESSION_ID && env.SESHI_AGENT ? [env.SESHI_AGENT] : []),
      ...(env.CODEX_THREAD_ID ? ["codex"] : []),
      ...(env.COPILOT_AGENT_SESSION_ID ? ["copilot-cli"] : []),
      ...(env.GROK_SESSION_ID ? ["grok"] : []),
      ...(devin ? ["devin"] : []),
    ];
    const agents = [...new Set(seen)];
    if (agents.length > 1) {
      return `this shell sees sessions of ${agents.join(" and ")} (one runs inside the other): pass --agent ${agents.join(" or --agent ")}`;
    }
  }
  const own = !args.agent || !env.SESHI_AGENT || args.agent === env.SESHI_AGENT;
  let id = args.session === true ? (own && env.SESHI_SESSION_ID) || undefined : args.session;
  let agent = args.agent ?? (args.session === true ? env.SESHI_AGENT || undefined : undefined);
  if (args.session === true && !id && env.CODEX_THREAD_ID && (!agent || agent === "codex")) {
    id = env.CODEX_THREAD_ID;
    agent = "codex";
  }
  const copilot = env.COPILOT_AGENT_SESSION_ID;
  if (args.session === true && !id && copilot && (!agent || agent === "copilot-cli")) {
    id = copilot;
    agent = "copilot-cli";
  }
  // grok gives the commands it runs its session's id.
  const grok = env.GROK_SESSION_ID;
  if (args.session === true && !id && grok && (!agent || agent === "grok")) {
    id = grok;
    agent = "grok";
  }
  if (args.session === true && !id && devin && (!agent || agent === "devin")) {
    id = devin;
    agent = "devin";
  }
  // A Devin run whose trace names no one session: it asks, rather than take another session of
  // the folder for this one.
  if (args.session === true && !id && trace && !devin && (!agent || agent === "devin")) {
    if (devinRun.length > 1) {
      return `which session? this Devin run was recorded for ${devinRun.join(", ")}: pass --session <id> --agent devin`;
    }
    const here = recentHere(state, "devin", cwd, now);
    const listed = here
      .slice(0, 5)
      .map((s) => `${s.session_id} (last seen ${s.last_seen ?? s.first_seen})`);
    return `which session? this Devin run's start was not recorded${listed.length > 0 ? `; Devin sessions here in the past day: ${listed.join(", ")}${here.length > 5 ? ", …" : ""}` : ""}: pass --session <id> --agent devin`;
  }
  // `--session claude-code/<id>`, as `sessions ls` and `share` print it: the agent and the id.
  const slash = typeof args.session === "string" ? args.session.indexOf("/") : -1;
  if (id && slash > 0) {
    const prefix = id.slice(0, slash);
    const bare = id.slice(slash + 1);
    const known = Object.values(state.sessions).some((s) => s.session_id === id);
    if (bare && !known && Object.hasOwn(CAPTURE_AGENTS, prefix) && (!agent || agent === prefix)) {
      id = bare;
      agent = prefix;
    }
  }
  if (id && !agent) {
    const agents = new Set(
      Object.values(state.sessions)
        .filter((s) => s.session_id === id)
        .map((s) => s.agent),
    );
    if (agents.size === 1) agent = [...agents][0];
  }
  if (!id) {
    const candidates = recentHere(state, agent, cwd, now);
    const recent = candidates[0];
    if (!recent) {
      return "which session? run it from inside the agent (the /session-capture skill), or pass --session <id>";
    }
    if (candidates.length > 1) {
      const listed = candidates
        .slice(0, 5)
        .map((s) => `${s.agent} ${s.session_id} (last seen ${s.last_seen ?? s.first_seen})`)
        .join(", ");
      return `which session? more than one ran here in the past day: ${listed}${candidates.length > 5 ? ", …" : ""}; pass --session <id> (and --agent <agent>)`;
    }
    id = recent.session_id;
    agent = recent.agent;
  }
  agent ??= "claude-code";
  if (!Object.hasOwn(CAPTURE_AGENTS, agent)) {
    return `seshi does not capture '${agent}' (one of ${Object.keys(CAPTURE_AGENTS).join(", ")})`;
  }
  return { agent, id };
}

export async function run(ctx: CommandContext, hookPath?: string): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  const [sub, ...argv] = rest;
  const parsed = parseCaptureArgs(argv);
  if (typeof parsed === "string") return helpOrUsageError(ctx, json, parsed, USAGE);
  if (parsed.release && (sub !== "resend" || parsed.session === undefined)) {
    return helpOrUsageError(ctx, json, "--release goes only with resend --session", USAGE);
  }
  if (parsed["dry-run"] && sub !== "install") {
    return helpOrUsageError(ctx, json, "--dry-run goes only with install", USAGE);
  }
  if ((parsed.server !== undefined || parsed.repo !== undefined) && !parsed.cloud) {
    return helpOrUsageError(ctx, json, "--server and --repo go only with --cloud", USAGE);
  }
  if (parsed.keepCommands && (sub !== "uninstall" || parsed.cloud)) {
    return helpOrUsageError(
      ctx,
      json,
      "--keep-command applies only to local capture uninstall",
      USAGE,
    );
  }
  if (parsed.cloud && sub !== "install" && sub !== "uninstall") {
    return helpOrUsageError(ctx, json, "--cloud goes only with install and uninstall", USAGE);
  }
  if (parsed.cloud && (parsed.service || parsed.command !== undefined || parsed.all)) {
    return helpOrUsageError(ctx, json, "--cloud takes no --service, --command or --all", USAGE);
  }
  if (parsed.cloud && sub === "uninstall" && parsed.server !== undefined) {
    return helpOrUsageError(ctx, json, "--server goes only with install --cloud", USAGE);
  }
  try {
    if (parsed.cloud) {
      const cloud = await import("./capture-cloud");
      return sub === "install"
        ? await cloud.installCloud(ctx, json, parsed)
        : await cloud.uninstallCloud(ctx, json, parsed);
    }
    switch (sub) {
      case "install":
        return await install(ctx, json, parsed);
      case "uninstall":
        return await uninstall(ctx, json, parsed);
      case "status":
        return await status(ctx, json, parsed);
      case "pause":
        return await pause(ctx, json, parsed);
      case "resume":
        return await resume(ctx, json, parsed);
      case "off":
      case "on":
        return await toggle(ctx, json, parsed, sub, hookPath);
      case "resend":
        return await resend(ctx, json, parsed);
      default:
        return helpOrUsageError(
          ctx,
          json,
          sub === undefined ? "capture needs a subcommand" : `unknown subcommand '${sub}'`,
          USAGE,
        );
    }
  } catch (err) {
    if (err instanceof StateUnreadable) return fail(ctx, json, EXIT.config, "state", err.message);
    return failWith(ctx, json, err);
  }
}

async function namedAgents(
  ctx: CommandContext,
  json: boolean,
  names: string[],
): Promise<CaptureAgent[] | ExitCode> {
  const agents = await allCaptureAgents();
  const unknown = names.filter((n) => !agents.some((a) => a.name === n));
  if (unknown.length > 0) {
    return helpOrUsageError(
      ctx,
      json,
      `seshi does not capture ${unknown.map((n) => `'${n}'`).join(", ")} (one of ${agents.map((a) => a.name).join(", ")})`,
      USAGE,
    );
  }
  return names.length > 0 ? agents.filter((a) => names.includes(a.name)) : agents;
}

export function serviceContext(ctx: CommandContext, command: readonly string[]) {
  const { host, paths } = pathsOf(ctx);
  return {
    home: host.home,
    platform: host.platform,
    command,
    logFile: paths.log,
    exec: ctx.exec ?? realExec,
    env: host.env,
  };
}

/** The program a service entry runs: an absolute path, since service managers have a bare
 * PATH. */
export function serviceCommand(hook: readonly string[]): string[] {
  if (hook.length === 1 && hook[0] === "seshi" && !isCompiled()) {
    return [Bun.which("seshi") ?? "seshi"];
  }
  return [...hook];
}

export interface CaptureAgentPlan {
  agent: string;
  detected: boolean;
  files: PlannedFile[];
  notes: string[];
  /** Why the agent would not be installed: its config cannot be read, say. */
  error?: string;
  /** Every file install would write is someone else's: install leaves the agent out, and `notes`
   * say whose. */
  blocked?: boolean;
  /** Another command an earlier install recorded: install moves seshi's entries from it. */
  recorded?: string[];
  legacyPrograms?: string[];
}

/** A plan as a preview prints it. A launcher's arguments can hold credentials, so only its
 * program shows, and the agents' recorded commands not at all. */
export function publicPlan(plan: CaptureInstallPlan) {
  return {
    ...plan,
    agents: plan.agents.map(({ agent, detected, files, notes, error, blocked }) => ({
      agent,
      detected,
      files,
      notes,
      error,
      blocked,
    })),
    command: plan.command.map((word, i) => (i === 0 && !word.includes("=") ? word : "<redacted>")),
  };
}

/** The agents of a plan install would leave out: those it cannot read, and those blocked. */
function notInstallable(plan: Pick<CaptureInstallPlan, "agents">): CaptureAgentPlan[] {
  return plan.agents.filter((a) => a.error !== undefined || a.blocked);
}

export interface CaptureInstallPlan {
  agents: CaptureAgentPlan[];
  /** The agents not found here, which install leaves out unless named. */
  skipped: string[];
  /** seshi's capture state, where install records the agents it installed. */
  stateFile: string;
  stateExists: boolean;
  /** What install would do to the state: record agents it has not recorded yet, or nothing. */
  stateAction: "create" | "modify" | "unchanged";
  /** Why the state cannot be read: install would then stop before writing anything. */
  stateError?: string;
  /** The command the hooks would run. */
  command: string[];
}

/** What `seshi capture install` would do, read without writing anything: for the agents named,
 * or else for every agent found here. An agent whose config cannot be read gets an `error`
 * instead of stopping the others; a state that cannot be read, a `stateError`. */
export async function planCaptureInstall(
  ctx: CommandContext,
  options: { agents?: readonly string[]; command?: readonly string[] } = {},
): Promise<CaptureInstallPlan> {
  const all = await allCaptureAgents();
  const host = hostOf(ctx);
  const { paths } = pathsOf(ctx);
  const command = options.command ? [...options.command] : hookCommand();
  const named = options.agents ?? [];
  const unknown = named.filter((n) => !all.some((a) => a.name === n));
  if (unknown.length > 0) {
    throw new Error(
      `seshi does not capture ${unknown.map((n) => `'${n}'`).join(", ")} (one of ${all.map((a) => a.name).join(", ")})`,
    );
  }
  let recorded: CaptureState["agents"] = {};
  let stateError: string | undefined;
  try {
    recorded = readState(paths).agents;
  } catch (err) {
    if (!(err instanceof StateUnreadable)) throw err;
    stateError = err.message;
  }
  // The command an earlier install recorded for an agent, when it was another.
  const formerly = (agent: string) => {
    const former = installedCommand({ agents: recorded }, agent);
    return former && !sameWords(former, command) ? former : undefined;
  };
  const agents: CaptureAgentPlan[] = [];
  const skipped: string[] = [];
  for (const agent of all) {
    const installer = agent.installer;
    if (!installer) continue;
    const detected = installer.detect(host);
    if (named.length > 0 ? !named.includes(agent.name) : !detected) {
      if (named.length === 0) skipped.push(agent.name);
      continue;
    }
    const former = formerly(agent.name);
    const plan: CaptureAgentPlan = {
      agent: agent.name,
      detected,
      files: [],
      notes: [],
      ...(former ? { recorded: former } : {}),
    };
    try {
      if (!installer.plan) throw new Error(`seshi cannot preview its install for ${agent.name}`);
      const found = configuredHookPrograms(agent, { ...host, command, recorded: former }, recorded);
      if (found?.unresolved.length)
        throw new Error(legacyCommandNote(agent.name, found.unresolved, true));
      if (found?.programs.length) plan.legacyPrograms = found.programs;
      const { files, notes } = await installer.plan({
        legacyPrograms: plan.legacyPrograms,
        ...host,
        command,
        ...(former ? { recorded: former } : {}),
      });
      plan.files = files;
      const hooksAt = recorded[agent.name]?.hooks_at;
      // Not for a blocked agent: its notes are why it is blocked.
      const doubled =
        files.length > 0 &&
        hooksAt &&
        hooksElsewhere(
          hooksAt,
          await installer
            .status({ ...host, command, ...(former ? { recorded: former } : {}) })
            .catch(() => undefined),
          new Date(),
        )
          ? [twiceNote(agent.name, hooksAt, false)]
          : [];
      plan.notes = [...(former ? [movedNote(former, command)] : []), ...doubled, ...notes];
      if (files.length === 0) plan.blocked = true;
    } catch (err) {
      plan.error = (err as Error).message;
    }
    agents.push(plan);
  }
  const stateExists = existsSync(paths.state);
  const left = notInstallable({ agents });
  const adds = agents.some(
    (a) =>
      !left.includes(a) && (!recorded[a.agent] || !sameWords(recorded[a.agent]?.command, command)),
  );
  const stateAction =
    stateError !== undefined || !adds ? "unchanged" : stateExists ? "modify" : "create";
  return {
    agents,
    skipped,
    stateFile: paths.state,
    stateExists,
    stateAction,
    ...(stateError !== undefined ? { stateError } : {}),
    command,
  };
}

function noAgent(ctx: CommandContext, json: boolean, agents: readonly CaptureAgent[]): ExitCode {
  return fail(
    ctx,
    json,
    EXIT.notFound,
    "no_agent",
    `found no agent to install for (looked for ${agents.map((a) => a.name).join(", ")}); name one: seshi capture install claude-code`,
  );
}

function warnNpxCache(ctx: CommandContext, command: readonly string[]): void {
  if (command[0] !== undefined && inNpxCache(command[0])) {
    ctx.stderr(
      `seshi: warning: this seshi runs from npx's cache (${command[0]}), which npx may delete; hooks would stop working. Install seshi (npm install -g @dosu/seshi, or the install script) and run seshi capture install again`,
    );
  }
}

const SERVICE_PREVIEW =
  "--service would add the uploader's service entry (seshi daemon --keep-alive) to the OS's service manager";

/** `seshi capture install --dry-run`: what install would change, with nothing written. */
async function installPreview(
  ctx: CommandContext,
  json: boolean,
  args: Args,
  agents: readonly CaptureAgent[],
  command: readonly string[],
): Promise<number> {
  const plan = await planCaptureInstall(ctx, { agents: args.positionals, command });
  if (plan.agents.length === 0) return noAgent(ctx, json, agents);
  warnNpxCache(ctx, command);
  const failed = notInstallable(plan);
  const shown = publicPlan(plan);
  const { host } = pathsOf(ctx);
  const entry = args.service ? serviceEntry(host) : undefined;
  const style = await styleFor(ctx, { json });
  const tone = (action: string) =>
    action === "remove" ? "warn" : action === "unchanged" ? "progress" : "success";
  const agentLines = (a: CaptureAgentPlan) =>
    a.error !== undefined
      ? [`${style.status("not install", "error")} ${a.agent}: ${a.error}`]
      : a.blocked
        ? [
            `${style.status("blocked", "error")} ${a.agent}: would not be installed`,
            ...a.notes.map((n) => `  ${style.warn("note")}: ${n}`),
          ]
        : [
            `${style.status("install", "success")} ${a.agent}${a.detected ? "" : " (not found here)"}`,
            ...a.files.map(
              (f) =>
                `  ${style.status(f.action.padEnd(9), tone(f.action))} ${printable(f.path)} (${f.summary})`,
            ),
            ...a.notes.map((n) => `  ${style.warn("note")}: ${n}`),
          ];
  emit(
    ctx,
    json,
    {
      dry_run: true,
      agents: shown.agents,
      skipped: plan.skipped,
      state: {
        path: plan.stateFile,
        action: plan.stateAction,
        ...(plan.stateError !== undefined ? { error: plan.stateError } : {}),
      },
      command: shown.command,
      ...(entry !== undefined ? { service: { planned: true, entry, note: SERVICE_PREVIEW } } : {}),
    },
    () =>
      plan.stateError !== undefined
        ? [
            `${style.status("dry run", "warn")}: nothing was changed; seshi capture install would stop before changing anything:`,
            `${style.status("state unreadable", "error")}: ${printable(plan.stateError)}`,
            ...failed.flatMap(agentLines),
          ]
        : [
            `${style.status("dry run", "warn")}: nothing was changed; seshi capture install would:`,
            ...plan.agents.flatMap(agentLines),
            ...(plan.skipped.length > 0
              ? [`skip (not found here): ${plan.skipped.join(", ")}`]
              : []),
            `${style.status(plan.stateAction, tone(plan.stateAction))} ${printable(plan.stateFile)} (the agents seshi captures)`,
            ...(entry !== undefined
              ? [`${style.warn("note")}: ${SERVICE_PREVIEW} (${printable(entry)}); none was added`]
              : []),
          ],
  );
  if (plan.stateError !== undefined) return EXIT.config;
  return failed.length > 0 ? EXIT.failure : EXIT.ok;
}

export interface InstallOutcome {
  results: { agent: string; changed: string[]; notes: string[] }[];
  failed: { agent: string; error: string; blocked?: true }[];
}

/** Install the agents of `plan` (read by `planCaptureInstall`, its state readable): those it
 * cannot read or that are blocked are reported as failed and left alone; the agents installed
 * are recorded in the state. */
export async function applyInstallPlan(
  ctx: CommandContext,
  plan: CaptureInstallPlan,
  agents: readonly CaptureAgent[],
): Promise<InstallOutcome> {
  const host = hostOf(ctx);
  const { paths } = pathsOf(ctx);
  const command = plan.command;
  const results: { agent: string; changed: string[]; notes: string[] }[] = [];
  const left = notInstallable(plan);
  const failed: { agent: string; error: string; blocked?: true }[] = left.map((a) =>
    a.error !== undefined
      ? { agent: a.agent, error: a.error }
      : {
          agent: a.agent,
          error: a.notes.join("; ") || "someone else's files block install",
          blocked: true,
        },
  );
  const known = readState(paths);
  const now = new Date();
  for (const planned of plan.agents) {
    const agent = agents.find((a) => a.name === planned.agent);
    if (left.includes(planned) || !agent?.installer) continue;
    try {
      const former = planned.recorded;
      const context = { ...host, command, ...(former ? { recorded: former } : {}) };
      const hooksAt = known.agents[agent.name]?.hooks_at;
      const before = hooksAt
        ? await agent.installer.status(context).catch(() => undefined)
        : undefined;
      const report = await agent.installer.install({
        legacyPrograms: planned.legacyPrograms,
        ...context,
      });
      const moved = former ? [movedNote(former, command)] : [];
      const twice =
        hooksAt && hooksElsewhere(hooksAt, before, now)
          ? [twiceNote(agent.name, hooksAt, true)]
          : [];
      results.push({
        agent: agent.name,
        ...report,
        notes: [...moved, ...twice, ...report.notes],
      });
    } catch (err) {
      failed.push({ agent: agent.name, error: (err as Error).message });
    }
  }
  if (results.length > 0) {
    const now = new Date().toISOString();
    await updateState(paths, (state) => {
      // Record the command, for status and uninstall.
      const changed = results.filter((r) => !sameWords(state.agents[r.agent]?.command, command));
      for (const r of changed) {
        state.agents[r.agent] = {
          ...state.agents[r.agent],
          installed_at: state.agents[r.agent]?.installed_at ?? now,
          command: [...command],
        };
      }
      return changed.length > 0;
    });
  }
  return { results, failed };
}

async function install(ctx: CommandContext, json: boolean, args: Args): Promise<number> {
  const agents = await namedAgents(ctx, json, args.positionals);
  if (typeof agents === "number") return agents;
  const command = args.command ? commandWords(args.command) : hookCommand();
  if (args["dry-run"]) return installPreview(ctx, json, args, agents, command);
  // Every agent's config and the state are read before anything is written, as a dry run reads
  // them: an agent that cannot be read, or is blocked, is reported and left as it is, and the
  // others install; a state that cannot be read stops install here.
  const plan = await planCaptureInstall(ctx, { agents: args.positionals, command });
  if (plan.agents.length === 0) return noAgent(ctx, json, agents);
  if (plan.stateError !== undefined) return fail(ctx, json, EXIT.config, "state", plan.stateError);
  warnNpxCache(ctx, command);
  const { results, failed } = await applyInstallPlan(ctx, plan, agents);
  const service = args.service
    ? await installService(serviceContext(ctx, serviceCommand(command)))
    : undefined;
  const account = accountOrNone(ctx);
  const target = account && isServerless(account.cli) ? "serverless" : account?.cli.server;
  // A file:// bucket (`seshi local capture`'s, say) is a folder on this machine: no team reads it.
  const solo =
    target === "serverless" && account?.cli.serverless?.url?.startsWith("file://") === true;
  const style = await styleFor(ctx, { json, ...(account ? { theme: account.cli.theme } : {}) });
  emit(
    ctx,
    json,
    {
      installed: results,
      ...(failed.length > 0 ? { failed } : {}),
      ...(service ? { service } : {}),
      target: target ?? null,
    },
    () => [
      ...results.flatMap((r) => [
        `${style.status("installed", "success")} ${r.agent}${r.changed.length > 0 ? `: ${r.changed.join(", ")}` : " (already up to date)"}`,
        ...r.notes.map((n) => `  ${style.warn("note")}: ${n}`),
      ]),
      ...failed.map(
        (f) =>
          `${style.status(f.blocked ? "blocked" : "not installed", "error")} ${f.agent}: ${f.error}`,
      ),
      ...(service
        ? [
            `${style.status(service.problems.length > 0 ? "service failed" : "service installed", service.problems.length > 0 ? "error" : "success")}: ${service.entry}`,
            ...service.problems.map((p) => `  ${p}`),
            ...(service.notes ?? []).map((n) => `  ${style.warn("note")}: ${n}`),
          ]
        : []),
      target
        ? `Sessions from now on are uploaded to ${target === "serverless" ? "the bucket in [serverless], directly" : target}.`
        : `Not signed in yet: run ${style.bold("seshi login --server <url>")}; sessions wait until then.`,
      ...(target && !solo ? [style.muted(TEAM_VISIBILITY_NOTE)] : []),
    ],
  );
  return failed.length > 0 || (service && service.problems.length > 0) ? EXIT.failure : EXIT.ok;
}

/** What `capture install` says about who reads new sessions (X5.10: org unless changed). */
export const TEAM_VISIBILITY_NOTE =
  'Your team can read new sessions unless your admin changed default_visibility. To keep one private: /session-capture unshare in the session, or visibility = "owner" in a repo\'s .seshi/config.toml.';

function configuredHookPrograms(
  agent: CaptureAgent,
  context: InstallContext,
  agents: CaptureState["agents"] | undefined,
) {
  const found = agent.installer?.legacyPrograms?.(context);
  const kind = installKind(agents, agent.name);
  if (!found || kind === "older") return found;
  // With no record, only hooks beside a recognized install are in question: after an uninstall
  // that kept another program, the next install leaves it alone.
  if (kind === "none" && !found.recognized) return undefined;
  // A program another seshi setting names stays seshi's; any other in place of a capture hook
  // needs the person's answer.
  const unresolved = (found.possibleReplacements ?? []).filter((p) => !found.programs.includes(p));
  return { ...found, unresolved };
}

/** What the state says of an agent's install: none, one from before the state recorded its
 * command ("older"), or one with its command recorded. */
function installKind(
  agents: CaptureState["agents"] | undefined,
  name: string,
): "none" | "older" | "recorded" {
  if (agents?.[name] === undefined) return "none";
  return installedCommand({ agents }, name) ? "recorded" : "older";
}

/** A hook's program as a note names it: as written when it is one word, else its first word.
 * Arguments, and a leading `NAME=value`, can hold credentials. */
function hookProgramLabel(program: string): string {
  const [first, ...rest] = commandWords(program);
  const name = first !== undefined && !first.includes("=") ? first : undefined;
  if (name !== undefined && rest.length === 0) return program;
  return `${name ?? "command"} (see settings for the full command)`;
}

/** Why install or uninstall stopped on programs it can't place, and uninstall's two answers. */
function legacyCommandNote(agent: string, programs: string[], installing = false): string {
  return `cannot tell whether ${programs.map(hookProgramLabel).join(", ")} in ${agent}'s settings runs seshi: for one that does, run seshi capture uninstall ${agent} --command <program>; for another tool's, seshi capture uninstall ${agent} --keep-command <program>${installing ? `; then seshi capture install ${agent} again` : ""}`;
}

async function uninstall(ctx: CommandContext, json: boolean, args: Args): Promise<number> {
  const agents = await namedAgents(ctx, json, args.positionals);
  if (typeof agents === "number") return agents;
  const host = hostOf(ctx);
  const { paths } = pathsOf(ctx);
  const command = args.command ? commandWords(args.command) : hookCommand();
  const keep = new Set(args.keepCommands?.map(normalCommandLine));
  if (args.command && keep.has(normalCommandLine(args.command))) {
    return helpOrUsageError(ctx, json, "--command and --keep-command name the same program", USAGE);
  }
  let recorded: CaptureState | undefined;
  try {
    recorded = readState(paths);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!(err instanceof StateUnreadable) && code !== "EACCES" && code !== "EPERM") throw err;
  }
  // Each agent's entries are found by its recorded command, and by --command when given.
  const contextOf = (agent: string) => {
    const former = recorded && installedCommand(recorded, agent);
    const use = (!args.command && former) || command;
    return {
      ...host,
      command: use,
      ...(former && !sameWords(former, use) ? { recorded: former } : {}),
    };
  };
  const programsFor = (agent: CaptureAgent) =>
    configuredHookPrograms(agent, contextOf(agent.name), recorded?.agents);
  if (keep.size > 0) {
    // Applies where listed; a program no agent lists is refused before anything changes.
    const listed = agents.flatMap((agent) => {
      try {
        return programsFor(agent)?.unresolved ?? [];
      } catch {
        return [];
      }
    });
    const listedLines = new Set(listed.map(normalCommandLine));
    const unlisted = [...keep].filter((program) => !listedLines.has(program));
    if (unlisted.length > 0) {
      return fail(
        ctx,
        json,
        EXIT.usage,
        "keep_command",
        `no agent's settings run ${unlisted.map(hookProgramLabel).join(", ")} where seshi cannot tell whose it is: --keep-command names a program a previous uninstall or install listed`,
      );
    }
  }
  const results: { agent: string; changed: string[]; notes: string[] }[] = [];
  const failed: { agent: string; error: string; removed?: string[] }[] = [];
  for (const agent of agents) {
    if (!agent.installer) continue;
    let removed: string[] = [];
    try {
      const context = contextOf(agent.name);
      const legacy = programsFor(agent);
      const kept = (program: string) => keep.has(normalCommandLine(program));
      const unresolved = legacy?.unresolved.filter((program) => !kept(program)) ?? [];
      if (unresolved.length && !args.command)
        throw new Error(legacyCommandNote(agent.name, unresolved));
      const report = await agent.installer.uninstall({
        ...context,
        legacyPrograms: legacy?.programs,
      });
      removed = report.changed;
      if (legacy && (legacy.unresolved.length || legacy.nested?.length)) {
        const after = programsFor(agent);
        if (after?.nested?.some((program) => !after.unresolved.includes(program))) {
          throw new Error(
            `seshi still runs chained under a ${agent.name} notifier seshi cannot place: take it out of that notifier's settings, or name the outer program with --command if it runs seshi`,
          );
        }
        // Removing our hooks can expose a foreign neighbor in another event. It was already
        // alongside a recognized hook, so it needs no ownership decision.
        const recordedInstall = installKind(recorded?.agents, agent.name) === "recorded";
        const remaining =
          after?.unresolved.filter((p) => !recordedInstall || legacy.unresolved.includes(p)) ?? [];
        const unidentified = remaining.filter((p) => !kept(p));
        if (unidentified.length) throw new Error(legacyCommandNote(agent.name, unidentified));
        if (remaining.length)
          report.notes.push(
            `left the other configured hooks in place: ${remaining.map(hookProgramLabel).join(", ")}`,
          );
      }
      if (report.changed.length > 0 || report.notes.length > 0 || args.positionals.length > 0)
        results.push({ agent: agent.name, ...report });
    } catch (err) {
      // What was already removed is said too; the agent stays recorded until it is resolved.
      failed.push({
        agent: agent.name,
        error: (err as Error).message,
        ...(removed.length > 0 ? { removed } : {}),
      });
    }
  }
  // The agent files can be cleaned up even when a damaged state file must be left alone.
  if (recorded) {
    await updateState(paths, (state) => {
      for (const agent of agents) {
        if (!failed.some((f) => f.agent === agent.name)) delete state.agents[agent.name];
      }
    });
  }
  // seshi's own copies of sessions an agent handed it whole (OpenCode's) go with the agent.
  for (const agent of agents) {
    if (failed.some((f) => f.agent === agent.name)) continue;
    rmSync(handedTranscriptDir(host, agent.name), { recursive: true, force: true });
  }
  const service = args.service
    ? await uninstallService(serviceContext(ctx, serviceCommand(command)))
    : undefined;
  const style = await styleFor(ctx, { json });
  emit(
    ctx,
    json,
    {
      uninstalled: results,
      ...(failed.length > 0 ? { failed } : {}),
      ...(service ? { service } : {}),
    },
    () => [
      ...(results.length === 0 && failed.length === 0
        ? ["seshi was not installed in any agent's config"]
        : []),
      ...results.flatMap((r) => [
        r.changed.length > 0
          ? `${style.status("removed", "success")} ${r.agent}: ${r.changed.join(", ")}`
          : r.notes.length > 0
            ? `${style.status("nothing removed", "warn")} ${r.agent}`
            : `${style.status("removed", "success")} ${r.agent} (nothing of seshi's was there)`,
        ...r.notes.map((n) => `  ${style.warn("note")}: ${n}`),
      ]),
      ...failed.map((f) =>
        f.removed
          ? `${style.status("partly removed", "error")} ${f.agent}: ${f.removed.join(", ")}; ${f.error}`
          : `${style.status("not removed", "error")} ${f.agent}: ${f.error}`,
      ),
      ...(service
        ? [`${service.changed ? "service removed" : "no service entry"}: ${service.entry}`]
        : []),
      "Sessions already uploaded stay on the server; seshi capture off --session <id> still retracts one.",
    ],
  );
  return failed.length > 0 ? EXIT.failure : EXIT.ok;
}

/** Older hooks may come from a plugin removed since, so they no longer count as set up. */
const RECENT_HOOKS_MS = 14 * 24 * 3600_000;

/** Hooks ran lately but install wrote none of seshi's files: a plugin or managed settings set
 * them up. */
function hooksElsewhere(
  hooksAt: string | undefined,
  status: InstallStatus | undefined,
  now: Date,
): boolean {
  if (!hooksAt || !status || status.installed || status.files.some((f) => f.ours)) return false;
  return now.getTime() - Date.parse(hooksAt) <= RECENT_HOOKS_MS;
}

/** Install's note, in a dry run or after, when it adds seshi's hooks beside ones from elsewhere. */
function twiceNote(agent: string, hooksAt: string, done: boolean): string {
  return `seshi's hooks for ${agent} already ran without install (last ran ${hooksAt}), as from a plugin or managed settings: ${done ? "each event now starts seshi twice, though the second call captures nothing; keep one" : "installing would make each event start seshi twice, though the second call captures nothing"}`;
}

/** How `capture status` says an agent is set up. */
function agentWord(
  agent: { installed: boolean; since?: string; hooks_at?: string; hooks_elsewhere?: boolean },
  style: Style,
): string {
  if (agent.installed) {
    return `${style.status("installed", "success")}${agent.since ? ` (since ${agent.since})` : ""}`;
  }
  if (agent.hooks_elsewhere) {
    return `${style.status("hooks", "success")} set up outside seshi capture install (last ran ${agent.hooks_at})`;
  }
  if (agent.hooks_at) return `not installed (hooks last ran ${agent.hooks_at})`;
  return `not installed${agent.since ? ` (since ${agent.since})` : ""}`;
}

/** A session's upload state, as `sessionWord` says it, except that one the rules keep on this
 * machine (not a pause, which keeps what was sent) is never "waiting": nothing of it goes. */
function stateWord(state: SessionState, decision: { capture: boolean; frozen?: number }): string {
  const word = sessionWord(state);
  return word === "waiting" && !decision.capture && decision.frozen === undefined
    ? "not sent"
    : word;
}

async function status(ctx: CommandContext, json: boolean, args: Args): Promise<number> {
  const { host, paths } = pathsOf(ctx);
  const now = new Date();
  const state = readState(paths);
  const snapshot = await captureRules(host, paths);
  const cwd = process.cwd();
  const paused = isPaused(state, now);
  const judge = (agent: string, known: SessionState | undefined, view: CaptureState = state) => {
    const { read: _, ...where } = sessionPlaces(view, agent, known, known?.cwd ?? cwd);
    return decide(
      {
        rules: snapshot.rules,
        ...(snapshot.error ? { rulesError: snapshot.error } : {}),
        ...where,
        ...stateFacts(view, agent, known, now),
      },
      host.platform,
    );
  };
  const judgeKnown = (known: SessionState) => judge(known.agent, known);
  const here = judge("", undefined);
  let session:
    | { agent: string; id: string; state?: SessionState; decision: ReturnType<typeof judge> }
    | undefined;
  if (args.session !== undefined) {
    const which = resolveSession(args, state, ctx.env, cwd, now, tracedSessions(ctx));
    if (typeof which === "string") return helpOrUsageError(ctx, json, which, USAGE);
    const known = state.sessions[sessionKey(which.agent, which.id)];
    const {
      state: view,
      session: subject,
      held,
    } = PEER.has(which.agent)
      ? await (await import("./pi-status")).piStatus(state, host, which.agent, which.id)
      : { state, session: known, held: false };
    session = {
      ...which,
      ...(known ? { state: known } : {}),
      decision: heldOr(judge(which.agent, subject, view), held),
    };
  }
  const agents = await allCaptureAgents();
  const installs: {
    agent: string;
    installed: boolean;
    since?: string;
    hooks_at?: string;
    hooks_elsewhere?: true;
    status?: InstallStatus;
  }[] = [];
  for (const agent of agents) {
    const installer = agent.installer;
    const command = installedCommand(state, agent.name);
    const context = { ...host, command: command ?? hookCommand() };
    let status: InstallStatus | undefined;
    if (installer) {
      try {
        const legacyPrograms =
          state.agents[agent.name] && !command
            ? installer.legacyPrograms?.(context)?.programs
            : undefined;
        status = await installer.status({ ...context, legacyPrograms });
      } catch {
        // An unreadable agent config leaves the status of the other agents available.
      }
    }
    installs.push({
      agent: agent.name,
      installed: status?.installed ?? false,
      ...(state.agents[agent.name] ? { since: state.agents[agent.name]?.installed_at } : {}),
      ...(state.agents[agent.name]?.hooks_at
        ? { hooks_at: state.agents[agent.name]?.hooks_at }
        : {}),
      ...(hooksElsewhere(state.agents[agent.name]?.hooks_at, status, now)
        ? { hooks_elsewhere: true as const }
        : {}),
      ...(status ? { status } : {}),
    });
  }
  const account = accountOrNone(ctx);
  const target =
    state.uploader?.target ??
    (account && isServerless(account.cli) ? "serverless" : account?.cli.server);
  const service = await serviceInstalled(serviceContext(ctx, hookCommand())).catch(() => false);
  const queued = (state.uploader?.queued ?? 0) + spoolCount(paths);
  const running = uploaderRunning(paths, now);
  const stopped = stoppedCount(state);
  // Held sessions by what a release would do: send the rest, or leave them held (`keptHeld`).
  const held = (state.uploader?.held ?? []).map((key) => {
    const s = state.sessions[key];
    return { key, kind: (s && judgeKnown(s).keptHeld) ?? "releasable" };
  });
  const heldLine = (kind: "releasable" | "denied" | "above") => {
    const keys = held.filter((h) => h.kind === kind).map((h) => h.key);
    if (keys.length === 0 || session) return [];
    const one = keys.length === 1 ? state.sessions[keys[0] as string] : undefined;
    const [it, which] = one ? ["it", `${one.session_id} --agent ${one.agent}`] : ["each", "<id>"];
    const why = {
      releasable: `${goneFromRepo(`a folder of ${it}`)}; seshi capture resend --session ${printable(which)} --release sends the rest`,
      denied: `${goneFromRepo(`a folder of ${it}`)}, where a repo or folder rule (capture = false) kept ${it} out; restoring that folder judges ${it} there again`,
      above: `a session above ${it} stays held, and so ${one ? "does it" : "do they"}; restoring that session's folder resumes ${one ? "it" : "them"}`,
    }[kind];
    return [`  ${style.warn("held")}: ${keys.map(printable).join(", ")}: ${why}`];
  };
  const recent = Object.entries(state.sessions)
    .sort(([, a], [, b]) => (b.last_seen ?? "").localeCompare(a.last_seen ?? ""))
    .slice(0, 5);
  const problems = state.problems ?? {};
  const attention =
    problems.sign_in !== undefined || problems.upload !== undefined || here.level === "config";
  const style = await styleFor(ctx, { json, ...(account ? { theme: account.cli.theme } : {}) });
  const word = (capture: boolean) =>
    capture ? style.status("capturing", "success") : style.status("not capturing", "warn");
  const redacting = (session ? session.decision : here).redact_tool_calls;
  emit(
    ctx,
    json,
    {
      here: { folder: cwd, ...here },
      ...(session
        ? {
            session: {
              agent: session.agent,
              session_id: session.id,
              ...session.decision,
              ...(session.state
                ? {
                    state: stateWord(session.state, session.decision),
                    upload_id: uploadId(session.state),
                  }
                : {}),
            },
          }
        : {}),
      paused: paused && state.paused ? state.paused : null,
      stopped,
      agents: installs,
      target: target ?? null,
      uploader: {
        running,
        queued,
        held: state.uploader?.held ?? [],
        service,
        last_run: state.uploader?.last_run ?? null,
      },
      problems,
      sessions: recent.map(([key, s]) => ({
        key,
        state: sessionWord(s),
        last_seen: s.last_seen ?? s.first_seen,
      })),
    },
    () => [
      `Session Capture: ${word(session ? session.decision.capture : here.capture)}`,
      ...(session
        ? [
            `  session ${printable(session.agent)} ${printable(session.id)}: ${session.decision.reason} (${session.decision.level})${session.state ? `; ${stateWord(session.state, session.decision)}` : ""}`,
          ]
        : []),
      ...(session ? [] : [`  here (${printable(cwd)}): ${here.reason} (${here.level})`]),
      ...(redacting
        ? [
            `  tool calls: redacted, ${printable(redacting)}; the session is uploaded with every tool call's input and output replaced by [redacted:tool-call]`,
          ]
        : []),
      ...(paused && state.paused
        ? [
            `  ${style.warn("paused")} ${state.paused.until ? `until ${state.paused.until}` : "until seshi capture resume"}: sessions stop where they are; new ones are not captured`,
          ]
        : []),
      ...(stopped > 0 && !session
        ? [
            `  ${style.warn("stopped")}: ${stopped} session${stopped === 1 ? "" : "s"} stopped by a pause send nothing more; seshi capture on --session <id> uploads one in full`,
          ]
        : []),
      ...heldLine("releasable"),
      ...heldLine("denied"),
      ...heldLine("above"),
      `  uploads go to: ${target ? printable(target) : "nowhere yet (seshi login --server <url>, or seshi init --serverless)"}`,
      `  uploader: ${running ? "running" : "not running"}${service ? " (service)" : ""} · ${queued} queued${state.uploader?.last_run ? ` · last ran ${state.uploader.last_run}` : ""}`,
      ...(problems.sign_in
        ? problems.sign_in.message
            .split("\n")
            .map((line, i) =>
              i === 0
                ? `  ${style.status(problems.sign_in?.word ?? "sign in", "warn")}: ${printable(line)}`
                : `    ${printable(line)}`,
            )
        : []),
      ...(problems.upload
        ? [`  ${style.status("upload failing", "error")}: ${printable(problems.upload.message)}`]
        : []),
      ...(session
        ? []
        : [
            "agents:",
            ...installs.map(
              (i) =>
                `  ${i.agent.padEnd(12)} ${agentWord(i, style)}${i.status?.notes.length ? ` · ${i.status.notes.join("; ")}` : ""}`,
            ),
            ...(recent.length > 0
              ? [
                  "recent sessions:",
                  ...recent.map(([key, s]) => `  ${printable(key)}  ${sessionWord(s)}`),
                ]
              : []),
          ]),
    ],
  );
  return attention ? EXIT.attention : EXIT.ok;
}

async function pause(ctx: CommandContext, json: boolean, args: Args): Promise<number> {
  const [length, ...extra] = args.positionals;
  if (extra.length > 0) return helpOrUsageError(ctx, json, `unexpected ${extra.join(" ")}`, USAGE);
  const ms = length === undefined ? undefined : parseDuration(length);
  if (length !== undefined && ms === undefined) {
    return helpOrUsageError(
      ctx,
      json,
      `pause takes a duration (30m, 2h, 1d), not '${length}'`,
      USAGE,
    );
  }
  const { paths } = pathsOf(ctx);
  const now = new Date();
  const at = now.toISOString();
  const until = ms === undefined ? undefined : new Date(now.getTime() + ms).toISOString();
  const spooled = readSpool(paths).items.flatMap(({ entry }) =>
    entry.kind === "capture" ? [entry] : [],
  );
  let stopped = 0;
  await updateState(paths, (state) => {
    const since = extendPause(state, now, until);
    for (const entry of spooled) {
      const key = sessionKey(entry.agent, entry.session_id);
      state.sessions[key] ??= {
        agent: entry.agent,
        session_id: entry.session_id,
        first_seen: entry.at,
        ...(entry.transcript_path ? { path: entry.transcript_path } : {}),
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        ...(entry.parent_session_id ? { parent_session_id: entry.parent_session_id } : {}),
      };
    }
    freezeRunningSessions(state, since, at);
    stopped = stoppedCount(state);
  });
  const style = await styleFor(ctx, { json });
  emit(ctx, json, { paused: true, until: until ?? null, stopped }, () => [
    `${style.status("paused", "warn")}: sessions stop where they are ${until ? `until ${until}` : "until seshi capture resume"}.`,
    `  ${stopped} session${stopped === 1 ? "" : "s"} keep${stopped === 1 ? "s" : ""} what was uploaded and send${stopped === 1 ? "s" : ""} nothing more, even after the pause; sessions started during it are not captured. Nothing is retracted.`,
    "  To upload a stopped session in full: seshi capture on --session <id>",
  ]);
  return EXIT.ok;
}

function extendPause(state: CaptureState, now: Date, until: string | undefined): string {
  const at = now.toISOString();
  const since = isPaused(state, now) && state.paused ? state.paused.at : at;
  if (since === at) endPause(state, now);
  state.paused = { at: since, ...(until ? { until } : {}) };
  return since;
}

function freezeRunningSessions(state: CaptureState, since: string, at: string): void {
  for (const session of Object.values(state.sessions)) {
    if (session.frozen || session.toggle === "off") continue;
    if (
      session.toggle === "on" &&
      session.toggled_at !== undefined &&
      Date.parse(session.toggled_at) >= Date.parse(since)
    ) {
      continue;
    }
    freeze(session, at, uploadedOffset(session));
  }
}

function stoppedCount(state: CaptureState): number {
  return Object.values(state.sessions).filter((s) => s.frozen && s.toggle !== "off").length;
}

async function resume(ctx: CommandContext, json: boolean, _args: Args): Promise<number> {
  const { paths } = pathsOf(ctx);
  const now = new Date();
  let was = false;
  let stopped = 0;
  await updateState(paths, (state) => {
    was = state.paused !== undefined;
    stopped = stoppedCount(state);
    endPause(state, now);
    return was;
  });
  appendSpool(paths, { v: 1, kind: "wake", at: now.toISOString() });
  await startUploader(ctx, paths);
  const style = await styleFor(ctx, { json });
  emit(ctx, json, { paused: false, was_paused: was, stopped }, () => [
    was
      ? `${style.status("resumed", "success")}: sessions started from now on are captured`
      : "capture was not paused",
    ...(stopped > 0
      ? [
          `  ${stopped} session${stopped === 1 ? "" : "s"} a pause stopped stay${stopped === 1 ? "s" : ""} stopped; seshi capture on --session <id> uploads one in full`,
        ]
      : []),
  ]);
  return EXIT.ok;
}

async function toggle(
  ctx: CommandContext,
  json: boolean,
  args: Args,
  which: "on" | "off",
  hookPath?: string,
): Promise<number> {
  const on = which === "on";
  const style = await styleFor(ctx, { json });
  if (args.positionals.length > 0) {
    return helpOrUsageError(ctx, json, `unexpected ${args.positionals.join(" ")}`, USAGE);
  }
  if (args.session !== undefined && args.path !== undefined) {
    return helpOrUsageError(ctx, json, "--session and --path cannot go together", USAGE);
  }
  if (args.session !== undefined || args.agent !== undefined) {
    return toggleSession(ctx, json, args, which, style, hookPath);
  }
  const account = inspectAccount(ctx);
  const text = readCliText(account.cliFile);
  if (args.path !== undefined) {
    const folder = resolve(expandTilde(args.path, account.home));
    const written = rulePath(folder, account.home);
    const next = setCapturePath(text, written, on, (a, b) => {
      const left = resolve(expandTilde(a, account.home));
      const right = resolve(expandTilde(b, account.home));
      return within(left, right, process.platform) && within(right, left, process.platform);
    });
    writeCliConfig(account.cliFile, next, account.env);
    emit(ctx, json, { path: folder, capture: on, file: account.cliFile }, () => [
      `${style.status(on ? "on" : "off", on ? "success" : "warn")}: sessions under ${printable(folder)} are ${on ? "captured" : "not captured"} (${account.cliFile})`,
    ]);
    return EXIT.ok;
  }
  const next = setTableKey(text, "capture", "enabled", String(on));
  writeCliConfig(account.cliFile, next, account.env);
  const overridden = account.env.SESHI_CAPTURE__ENABLED;
  emit(ctx, json, { capture: on, file: account.cliFile }, () => [
    `${style.status(on ? "on" : "off", on ? "success" : "warn")}: capture is ${on ? "on" : "off"} for this user (${account.cliFile})`,
    ...(overridden !== undefined
      ? [
          `  ${style.warn("note")}: SESHI_CAPTURE__ENABLED=${overridden} in the environment overrides it`,
        ]
      : []),
  ]);
  return EXIT.ok;
}

async function toggleSession(
  ctx: CommandContext,
  json: boolean,
  args: Args,
  which: "on" | "off",
  style: Style,
  hookPath?: string,
): Promise<number> {
  const { paths } = pathsOf(ctx);
  const now = new Date();
  const which_ = resolveSession(
    { ...args, session: args.session ?? true },
    readState(paths),
    ctx.env,
    process.cwd(),
    now,
    tracedSessions(ctx),
  );
  if (typeof which_ === "string") return helpOrUsageError(ctx, json, which_, USAGE);
  const { agent, id } = which_;
  const key = sessionKey(agent, id);
  let retracting = false;
  let fresh = false;
  let unfrozen = false;
  let located: string | undefined;
  if (hookPath && PEER.has(agent)) {
    const loaded = await captureAgent(agent);
    if (
      loaded &&
      identifyFiled(loaded, hookPath, readHead(hookPath), hostOf(ctx))?.session_id === id
    )
      located = hookPath;
  }
  located ??= await locateUnnamedTranscript(ctx, paths, agent, id);
  const peerName = PEER.get(agent);
  const peer = peerName === undefined ? undefined : await captureAgent(peerName);
  const turnedOff: SessionState[] = [];
  await updateState(paths, (state) => {
    const session: SessionState = state.sessions[key] ?? {
      agent,
      session_id: id,
      first_seen: now.toISOString(),
      ...(process.cwd() ? { cwd: process.cwd() } : {}),
    };
    // A verified hook can name the log's new location before the next Stop.
    if (located && (!session.path || located === hookPath)) session.path = located;
    state.sessions[key] = session;
    const affected = new Set<SessionState>();
    let alias = piAlias(state, agent, session);
    // An already sent child may be the only transcript filed under the
    // other name. Verify missing ancestry by the same logs used on upload.
    if (peer && session.path) {
      const peerKey = sessionKey(peer.name, id);
      const recorded = state.sessions[peerKey];
      for (const [childKey, child] of Object.entries(state.sessions)) {
        if (child.agent !== peer.name || !child.parent_session_id || child.toggle) continue;
        if (state.sessions[sessionKey(peer.name, child.parent_session_id)]?.path) continue;
        const view = sessionHistory(peer, hostOf(ctx), state, child, child.path).state;
        const parent = view.sessions[peerKey];
        if (!parent?.path || piAlias(state, peer.name, parent) !== session) continue;
        if (recorded && !recorded.path) recorded.path = parent.path;
        // The original session owns the toggle. A reconstructed parent
        // exists only in this view and must never be queued as a new log.
        alias = recorded;
        if (subsessionKeys(view, peer.name, id).includes(childKey)) {
          for (const related of cascadeToSubagents(state, child, peer.name, child.session_id))
            affected.add(related);
        }
      }
    }
    for (const root of alias ? [session, alias] : [session]) {
      root.toggle = which;
      root.toggled_at = now.toISOString();
      for (const child of cascadeToSubagents(state, root, root.agent, id)) affected.add(child);
    }
    for (const s of affected) {
      if (which === "off") {
        turnedOff.push(s);
        if (s.sent) {
          s.retract = "pending";
          retracting = true;
        }
      } else {
        if (restartAfterRetraction(s)) fresh = true;
        if (unfreeze(s)) unfrozen = true;
      }
    }
  });
  // A session turned off keeps no copy here of what an agent handed seshi whole.
  for (const off of turnedOff) {
    const loaded = await captureAgent(off.agent);
    if (loaded) forgetHandedTranscript(hostOf(ctx), loaded, off.session_id);
  }
  appendSpool(
    paths,
    which === "off"
      ? { v: 1, kind: "retract", at: now.toISOString(), agent, session_id: id }
      : { v: 1, kind: "wake", at: now.toISOString() },
  );
  await startUploader(ctx, paths);
  const lines =
    which === "off"
      ? [
          `${style.status("off", "warn")}: Session Capture is off for this session (${printable(agent)} ${printable(id)}).`,
          retracting
            ? "What was uploaded is being retracted from the session store."
            : "Nothing of it was uploaded.",
        ]
      : [
          `${style.status("on", "success")}: Session Capture is on for this session (${printable(agent)} ${printable(id)}).`,
          ...(fresh ? ["It is uploaded again from its start, as a new session."] : []),
          ...(unfrozen
            ? ["A pause had stopped it: all of it is uploaded now, what it wrote since included."]
            : []),
        ];
  emit(
    ctx,
    json,
    { agent, session_id: id, capture: which === "on", retracting, fresh, unfrozen },
    () => lines,
  );
  return EXIT.ok;
}

async function locateUnnamedTranscript(
  ctx: CommandContext,
  paths: CapturePaths,
  agent: string,
  id: string,
): Promise<string | undefined> {
  const known = readState(paths).sessions[sessionKey(agent, id)];
  return known?.path ? undefined : (await captureAgent(agent))?.locate?.(id, hostOf(ctx));
}

function cascadeToSubagents(
  state: CaptureState,
  session: SessionState,
  agent: string,
  id: string,
): SessionState[] {
  return [session, ...subsessionKeys(state, agent, id).flatMap((k) => state.sessions[k] ?? [])];
}

function restartAfterRetraction(s: SessionState): boolean {
  if (s.retract === "failed") {
    delete s.retract;
    delete s.retract_error;
  }
  return s.retract === "pending" || ((s.generation ?? 0) > 0 && !s.stored);
}

function unfreeze(s: SessionState): boolean {
  if (!s.frozen) return false;
  delete s.frozen;
  return true;
}

/** The first of `session`'s folders that no longer reads as the repo recorded for it. */
function movedFolder(state: CaptureState, session: SessionState): string | undefined {
  return sessionPlaces(state, session.agent, session, session.cwd).moved;
}

/** Why a session held in `folder` where its rule kept it out (`deniedWhere`) stays held. */
function heldByRuleIn(folder: string): string {
  return `${goneFromRepo(folder)}, where a repo or folder rule (capture = false) kept it out`;
}

function exclusion(excluded: NonNullable<SessionState["excluded"]>): string {
  return excluded.entry !== undefined ? `excluded (${excluded.entry})` : "excluded by the server";
}

function notResendable(
  state: CaptureState,
  s: SessionState,
  copyNeeded = true,
): string | undefined {
  if (s.retract === "pending" || sessionToggle(state, s.agent, s) === "off") return "turned off";
  if (s.upload_folders)
    return "pending upload --in, check the session and its parents and run seshi upload again";
  if (!s.sent && !s.excluded) return "never uploaded from here";
  if (copyNeeded && (!s.path || !existsSync(s.path))) return "its transcript is gone";
  return undefined;
}

async function resend(ctx: CommandContext, json: boolean, args: Args): Promise<number> {
  if (args.positionals.length > 0) {
    return helpOrUsageError(ctx, json, `unexpected ${args.positionals.join(" ")}`, USAGE);
  }
  if (args.path !== undefined || args.service || args.command !== undefined) {
    return helpOrUsageError(ctx, json, "resend takes --all or --session [<id>]", USAGE);
  }
  if (args.all && args.session !== undefined) {
    return helpOrUsageError(ctx, json, "--all and --session cannot go together", USAGE);
  }
  if (!args.all && args.session === undefined) {
    return helpOrUsageError(ctx, json, "resend needs --all or --session [<id>]", USAGE);
  }
  const { host, paths } = pathsOf(ctx);
  const now = new Date();
  const state = readState(paths);
  // A [[capture.paths]] rule's denial holds while the rule is there; all do if it can't be read.
  const snapshot = await captureRules(host, paths);
  const rules = snapshot.error === undefined ? snapshot.rules.paths : undefined;
  let keys: string[];
  let inStore: string | undefined;
  if (args.all) {
    keys = Object.keys(state.sessions)
      .filter((k) => !args.agent || state.sessions[k]?.agent === args.agent)
      .sort();
  } else {
    const which = resolveSession(args, state, ctx.env, process.cwd(), now, tracedSessions(ctx));
    if (typeof which === "string") return helpOrUsageError(ctx, json, which, USAGE);
    const key = sessionKey(which.agent, which.id);
    const session = state.sessions[key];
    if (!session) {
      return fail(
        ctx,
        json,
        EXIT.notFound,
        "not_found",
        `this machine has not seen ${which.agent} session ${which.id}`,
      );
    }
    keys = [key];
    if (session.excluded && (!session.path || !existsSync(session.path))) {
      const agent = await captureAgent(which.agent);
      const stored = await agent?.stored?.(hostOf(ctx), 0);
      if (stored?.some((s) => s.info.session_id === which.id)) inStore = key;
    }
  }
  const marked: string[] = [];
  const fromStore: SessionState[] = [];
  const skipped: { key: string; reason: string }[] = [];
  let released: Released[] = [];
  /** The rest of the conversation `--release` released, by key. */
  let alsoReleased: string[] = [];
  /** A released session `seshi upload` skipped and never sent: only a later upload sends it. */
  let toUpload: string | undefined;
  /** A released session that can't be resent anyway. */
  let releasedButSkipped = false;
  /** The named session stays held: excluded, or held through an excluded session. */
  let stillHeld = false;
  await updateState(paths, (st) => {
    for (const key of keys) {
      const session = st.sessions[key];
      if (!session) continue;
      // Held, an excluded session can't be checked against the list again, so neither --release
      // nor a resend takes its exclusion back.
      if (session.excluded !== undefined && !args.all) {
        const moved = movedFolder(st, session);
        if (moved !== undefined) {
          skipped.push({
            key,
            reason: `stays ${exclusion(session.excluded)}: ${goneFromRepo(moved)}`,
          });
          stillHeld = true;
          continue;
        }
      }
      // Nor is one its repo or folder rules kept out: they can't be checked where it ran.
      const denied = args.release ? deniedWhere(session, rules) : undefined;
      if (denied !== undefined) {
        skipped.push({ key, reason: `stays held: ${heldByRuleIn(denied)}` });
        stillHeld = true;
        continue;
      }
      // Accept where its folders are now: the current rules judge it there.
      if (args.release) {
        const goesBy = keptPlaces(st, session.agent, session);
        const release = releaseHolds(st, session, rules);
        released = release.released;
        alsoReleased = release.others.map((other) => sessionKey(other.agent, other.session_id));
        for (const other of release.kept) {
          const reason = other.excluded
            ? `stays held, ${exclusion(other.excluded)}`
            : `stays held: ${heldByRuleIn(deniedWhere(other, rules) ?? "")}`;
          skipped.push({ key: sessionKey(other.agent, other.session_id), reason });
        }
        if (release.kept.length > 0 && movedFolder(st, session) !== undefined) {
          skipped.push({
            key,
            reason: release.kept.some((other) => other.excluded)
              ? "still held through an excluded session of its conversation"
              : "still held through a session of its conversation that a repo or folder rule kept out",
          });
          releasedButSkipped = true;
          stillHeld = true;
          continue;
        }
        // Not held, or held only through another session of its conversation: not resent.
        if (!released.some((r) => r.was.some((k) => goesBy[r.folder]?.includes(k)))) continue;
      }
      // Excluded for good: sent again only when asked for by name (the org's list may have
      // changed since); judged again then, and kept again if an entry still names it.
      if (session.excluded !== undefined && args.all) {
        skipped.push({ key, reason: exclusion(session.excluded) });
        continue;
      }
      const storeOnly = key === inStore && (!session.path || !existsSync(session.path));
      const reason = notResendable(st, session, !storeOnly);
      if (reason) {
        // Released and never sent: judged as any other session, a backfill's skip by the next
        // `seshi upload`.
        if (released.length > 0 && reason === "never uploaded from here") {
          if (session.backfill_skipped !== undefined) toUpload = session.agent;
        } else {
          skipped.push({ key, reason });
          if (released.length > 0) releasedButSkipped = true;
        }
        continue;
      }
      // Released: the rest goes from where it stopped. A whole resend would build the turns
      // already sent again under the rules where it is now, without its old repo's redactions.
      if (args.release && !storeOnly && session.excluded === undefined) {
        if (session.error?.permanent) delete session.error;
        continue;
      }
      if (storeOnly) {
        // Keep its settings until a backfill reads the chat or confirms it is gone.
        delete session.path;
        session.backfill_skipped ??= now.toISOString();
        fromStore.push(session);
      } else if (session.excluded) {
        delete session.backfill_skipped;
      }
      if (session.sent) session.rebuild = { at: now.toISOString(), key: rebuildKey() };
      if (session.error?.permanent) delete session.error;
      delete session.excluded;
      marked.push(key);
    }
    return marked.length > 0 || released.length > 0;
  });
  if (marked.length > 0 || released.length > 0) {
    appendSpool(paths, { v: 1, kind: "wake", at: now.toISOString() });
    await startUploader(ctx, paths);
  }
  const style = await styleFor(ctx, { json });
  const releases = released.map(({ folder, was, now }) => ({
    folder,
    was: was.map(repoOfKey),
    now: repoOfKey(now),
  }));
  emit(
    ctx,
    json,
    {
      resending: marked,
      skipped,
      ...(args.release ? { released: releases, also_released: alsoReleased } : {}),
    },
    () => [
      ...releases.map(
        (r) =>
          `${style.status("released", "success")} ${printable(r.folder)}: ${
            r.was.every((w) => w === r.now)
              ? "another repo at the same path now"
              : `was in ${r.was.map((w) => (w ? printable(w) : "no repo")).join(", ")}, now ${r.now ? `in ${printable(r.now)}` : "in no repo"}`
          }`,
      ),
      ...(alsoReleased.length > 0
        ? [
            `${style.status("released", "success")} too, of its conversation: ${alsoReleased.map(printable).join(", ")}`,
          ]
        : []),
      ...(args.release && releases.length === 0 && !stillHeld
        ? ["Not held: nothing to release."]
        : []),
      ...(marked.length > 0
        ? [
            `${style.status("resending", "success")} ${marked.length} session(s) whole, to be built and reviewed again; seshi capture status shows them until they are sent.`,
          ]
        : toUpload !== undefined
          ? [
              `seshi upload --all --agent ${toUpload} sends it, judged by the rules where it is now.`,
            ]
          : releases.length > 0 && !releasedButSkipped
            ? ["Its uploads resume, judged by the rules where it is now."]
            : args.release
              ? []
              : ["Nothing to resend."]),
      ...fromStore.map(
        (s) =>
          `  ${printable(sessionKey(s.agent, s.session_id))}: in ${s.agent}'s store only; seshi upload --all --agent ${s.agent} sends it`,
      ),
      ...skipped.map((s) => `  ${printable(s.key)}: not resent, ${printable(s.reason)}`),
    ],
  );
  if (!args.all && marked.length === 0 && (released.length === 0 || stillHeld)) {
    return EXIT.conflict;
  }
  return EXIT.ok;
}

/** Whether two commands are the same words; none recorded is never the same. */
function sameWords(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((word, i) => word === b[i]);
}

/** What install says when it moves seshi's entries to another command. */
function movedNote(former: readonly string[], command: readonly string[]): string {
  return `seshi's entries move from ${hookProgramLabel(commandLine(former))} to ${hookProgramLabel(commandLine(command))}`;
}
