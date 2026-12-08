/** Capturing Claude Code sessions (F9): its hook payloads, where its transcripts are, and the
 * installer that merges seshi's hooks, status line and `/session-capture` skill into Claude Code's
 * settings. Loaded alone by `seshi hook claude-code <event>`, so it imports only `@seshi/kit`
 * and `node:` modules (X3.3), never the transcript adapter.
 *
 * Claude Code keeps its files in `~/.claude` (`CLAUDE_CONFIG_DIR` moves it): transcripts in
 * `projects/<project>/<session>.jsonl`, a subagent's in
 * `projects/<project>/<session>/subagents/agent-<id>.jsonl`, settings in `settings.json`. Every
 * hook gets a JSON object on stdin with `session_id`, `transcript_path`, `cwd` and
 * `hook_event_name`; SubagentStop adds `agent_id` and `agent_transcript_path` in recent
 * versions. A SessionStart hook may append `export` lines to the file `CLAUDE_ENV_FILE` names,
 * and Claude Code sets them for every command it runs afterwards in that session: that is how
 * `seshi capture off --session` (the `/session-capture` skill) knows which session it is in. */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  type ClaudeStyleHooks,
  captureSkill,
  claudeStyleHooks,
  commandLine,
  detachStatusLine,
  expandTilde,
  type FileChange,
  type HookEventRole,
  type HookHandler,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installedCommandLines,
  installSkill,
  isSeshiHook,
  jsonText,
  legacyHookPrograms,
  legacyStatusLine,
  onPath,
  plannedJson,
  planSkill,
  readJsonConfig,
  removeSkill,
  type StatusLineTarget,
  skillStatus,
  statusLineNotes,
  stringField,
  type TranscriptInfo,
  writeJsonConfig,
} from "@seshi/kit";
import { redactClaudeToolCalls } from "./tool-calls";

export const AGENT = "claude-code";

/** The script `seshi capture install claude-code --cloud` commits to a repository. */
export const CLOUD_SCRIPT = ".claude/seshi-cloud.sh";

/** The folder, under `~/.config` and `~/.local/state`, that a repository's committed cloud hooks
 * keep seshi's config and state in for `server`: its host to read, and a hash of the whole URL
 * so that no two servers share one. */
export function cloudFolder(server: string): string {
  const key = createHash("sha256").update(server).digest("hex").slice(0, 16);
  const host = new URL(server).hostname.replace(/[^A-Za-z0-9.-]/g, "_");
  return `seshi-cloud-${host}-${key}`;
}

/** Set by a repository's committed cloud hooks on their own `seshi hook` calls, and on nothing
 * else: the one call in a cloud session that is theirs. */
export const CLOUD_HOOKS_ENV = "SESHI_CLOUD_HOOKS";

/** The server a repository's committed cloud hooks name, and the folder they keep state in. */
function repositoryCloudHooks(project: string): { server: string; folder: string } | undefined {
  try {
    const script = readFileSync(join(project, CLOUD_SCRIPT), "utf8");
    const server = /^server='([^']+)'$/m.exec(script)?.[1];
    return server ? { server, folder: cloudFolder(server) } : undefined;
  } catch {
    return undefined;
  }
}

/** In a Claude Code cloud session, a repository's committed cloud hooks capture it once they
 * have signed in on this VM (their `signed-in` file): every other seshi leaves the session to
 * them, so it is uploaded once. Until then (hooks that managed settings keep from running, a
 * sign-in that failed), it is not theirs. Their own calls say so with `CLOUD_HOOKS_ENV`: a
 * `seshi` that runs their install (the session's PATH, through `CLAUDE_ENV_FILE`) is not them. */
function leftToRepository(host: CaptureHost): string | undefined {
  const project = host.env.CLAUDE_PROJECT_DIR;
  if (host.env.CLAUDE_CODE_REMOTE !== "true" || !project) return undefined;
  if (host.env[CLOUD_HOOKS_ENV] === "1") return undefined;
  const hooks = repositoryCloudHooks(project);
  if (!hooks || !existsSync(join(host.home, ".local", "state", hooks.folder, "signed-in")))
    return undefined;
  return `left to the repository's own cloud hooks (${CLOUD_SCRIPT}), which capture it to ${hooks.server}`;
}

/** A Claude Code cloud session with several repositories starts in the folder above their
 * clones, which is no repository: the clones in it, so that seshi judges the session by each of
 * them and an exclusion that names any one keeps the whole session off. */
function clonesUnder(cwd: string, host: CaptureHost): string[] | undefined {
  if (host.env.CLAUDE_CODE_REMOTE !== "true" || existsSync(join(cwd, ".git"))) return undefined;
  try {
    return readdirSync(cwd)
      .map((name) => join(cwd, name))
      .filter((folder) => existsSync(join(folder, ".git")))
      .sort();
  } catch {
    return undefined;
  }
}

export function claudeDir(host: CaptureHost): string {
  const configured = host.env.CLAUDE_CONFIG_DIR;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".claude");
}

export function subagentSessionId(agentId: string): string {
  return agentId.startsWith("agent-") ? agentId : `agent-${agentId}`;
}

/** Whether `path` is where Claude Code keeps a session: `<config>/projects/<project>/<id>.jsonl`. */
function inClaudeProjects(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.at(-1)?.endsWith(".jsonl") === true && parts.at(-3) === "projects";
}

/** The agent whose folders hold `path`, when it is another agent's. */
function agentOfPath(path: string): string | undefined {
  const parts = path.split(/[\\/]/);
  if (parts.includes(".copilot")) return "Copilot";
  if (parts.at(-3) === "session-state" && parts.at(-1) === "events.jsonl") return "Copilot";
  if (parts.includes("agent-transcripts") || parts.includes(".cursor")) return "Cursor";
  if (parts.includes(".grok")) return "Grok Build";
  if (parts.includes(".gemini")) return "Gemini CLI";
  if (parts.includes(".factory")) return "Factory Droid";
  return undefined;
}

/** Which other agent ran one of Claude Code's hooks (Devin, Cursor, Grok Build and Copilot read
 * its settings), and how that shows; undefined when it is Claude Code. A transcript in Claude
 * Code's projects folder decides first: a session started from another agent's shell inherits
 * that agent's variables. */
export function otherAgent(
  payload: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const object = payload as Record<string, unknown>;
  const path = stringField(object, "transcript_path");
  if (path && inClaudeProjects(path)) return undefined;
  if (env.DEVIN_PROJECT_DIR) return "Devin (DEVIN_PROJECT_DIR is set)";
  if (env.COPILOT_CLI) return "Copilot (COPILOT_CLI is set)";
  if (env.GROK_HOOK_EVENT || env.GROK_SESSION_ID) return "Grok Build (its GROK_ variables are set)";
  if ("cursor_version" in object) return "Cursor (the payload has cursor_version)";
  if (!stringField(object, "session_id") && stringField(object, "sessionId")) {
    return "an agent that names its session sessionId";
  }
  const owner = path ? agentOfPath(path) : undefined;
  if (owner) return `${owner} (its transcript ${path})`;
  return undefined;
}

/** Claude Code's hook events and what each is to seshi. */
const EVENTS = {
  SessionStart: "start",
  Stop: "turn",
  SubagentStop: "subagent",
  PreCompact: "turn",
  SessionEnd: "end",
} as const satisfies Record<string, HookEventRole>;

export type ClaudeCodeEvent = keyof typeof EVENTS;

/** Claude Code's hooks: the shape other agents copy (`claudeStyleHooks`), in its own names. */
const HOOKS: ClaudeStyleHooks = {
  agent: AGENT,
  events: EVENTS,
  envFile: (host) => host.env.CLAUDE_ENV_FILE,
  /** Recent versions name the subagent and its own transcript at SubagentStop. */
  subagent(payload, parent) {
    const agentId = stringField(payload, "agent_id");
    const agentPath = stringField(payload, "agent_transcript_path");
    // Claude Code also stops helper subagents whose transcript it never writes; recorded, one
    // would show as lost in doctor. A transcript written after all is still found by the sweep.
    if (!agentId || !agentPath || !existsSync(agentPath)) return undefined;
    return {
      session_id: subagentSessionId(agentId),
      transcript_path: agentPath,
      ...(parent.cwd ? { cwd: parent.cwd } : {}),
      ...(parent.folders ? { folders: parent.folders } : {}),
      parent_session_id: parent.session_id,
      final: true,
    };
  },
  otherAgent,
  leftTo: leftToRepository,
  folders: clonesUnder,
};

/** The events install hooks Claude Code for, in order: checked against `EVENTS`, so a renamed
 * event is a compile error where it is compared. */
export const CLAUDE_CODE_EVENTS = Object.keys(EVENTS) as readonly ClaudeCodeEvent[];

export const CLAUDE_CODE_HOOKS: readonly HookHandler[] = claudeStyleHooks(HOOKS);

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function headRecords(head: string, max = 50): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of head.split("\n").slice(0, max)) {
    if (!line.trim()) continue;
    const value = tryParseJson(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      out.push(value as Record<string, unknown>);
    }
  }
  return out;
}

/** Which session a Claude Code transcript is: the file's name (the session id, or `agent-<id>`
 * for a subagent), where it ran and when it started, from its first records. */
export function identifyClaudeTranscript(path: string, head: string): TranscriptInfo | null {
  if (!path.endsWith(".jsonl")) return null;
  const records = headRecords(head);
  const turn = records.find(
    (r) =>
      (r.type === "user" || r.type === "assistant") &&
      typeof r.sessionId === "string" &&
      typeof r.message === "object",
  );
  if (!turn) return null;
  const stem = basename(path, ".jsonl");
  const sidechain = basename(dirname(path)) === "subagents";
  const cwd = records.find((r) => typeof r.cwd === "string")?.cwd as string | undefined;
  const started = records.find((r) => typeof r.timestamp === "string")?.timestamp as
    | string
    | undefined;
  return {
    session_id: stem,
    ...(cwd ? { cwd } : {}),
    ...(started ? { started_at: started } : {}),
    ...(sidechain ? { parent_session_id: turn.sessionId as string } : {}),
  };
}

function safeDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

export function locateClaudeTranscript(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const projects = join(claudeDir(host), "projects");
  for (const project of safeDirs(projects)) {
    const file = join(projects, project, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
    if (sessionId.startsWith("agent-")) {
      for (const session of safeDirs(join(projects, project))) {
        const sub = join(projects, project, session, "subagents", `${sessionId}.jsonl`);
        if (existsSync(sub)) return sub;
      }
    }
  }
  return undefined;
}

/** The account Claude Code is signed in with, from `~/.claude.json`: its id only. */
export function claudeAccountIds(host: CaptureHost): Record<string, string> {
  const configured = host.env.CLAUDE_CONFIG_DIR;
  const file = configured
    ? join(expandTilde(configured, host.home), ".claude.json")
    : join(host.home, ".claude.json");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      oauthAccount?: { accountUuid?: unknown };
    };
    const id = parsed.oauthAccount?.accountUuid;
    return typeof id === "string" && id !== "" ? { anthropic: id } : {};
  } catch {
    return {};
  }
}

export { SKILL_MARKER } from "@seshi/kit";

export function sessionCaptureSkill(command: readonly string[]): string {
  return captureSkill(command);
}

function settingsPath(host: CaptureHost): string {
  return join(claudeDir(host), "settings.json");
}

function skillsDir(host: CaptureHost): string {
  return join(claudeDir(host), "skills");
}

interface HookEntry {
  type?: string;
  command?: unknown;
  timeout?: number;
  [key: string]: unknown;
}

interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
  [key: string]: unknown;
}

type HooksTable = Record<string, HookGroup[]>;

function hooksOf(settings: Record<string, unknown>): HooksTable {
  const hooks = settings.hooks;
  if (hooks === undefined) return {};
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error("Claude Code's settings.json has a 'hooks' that is not an object");
  }
  return hooks as HooksTable;
}

function groupsOf(table: HooksTable, event: string): HookGroup[] {
  const groups = table[event];
  return Array.isArray(groups) ? groups : [];
}

function hasOurs(groups: HookGroup[], own: readonly string[]): boolean {
  return groups.some((g) => (g.hooks ?? []).some((h) => isSeshiHook(h.command, AGENT, own)));
}

/** Where install keeps a status line someone else set up, which seshi's runs first
 * (`seshi statusline --chain <file>`); uninstall puts it back. */
export function chainedStatusPath(host: CaptureHost): string {
  return join(claudeDir(host), "seshi-statusline.json");
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return { label: "Claude Code", chain: chainedStatusPath(host), args: [] };
}

/** The files uninstall writes or removes, worked out without changing any. */
function planUninstall(context: InstallContext): FileChange[] {
  const path = settingsPath(context);
  if (!existsSync(path)) return [];
  const settings = readJsonConfig(path);
  const table = hooksOf(settings);
  const also = installedCommandLines(context, skillsDir(context));
  let touched = false;
  for (const event of Object.keys(table)) {
    const groups = groupsOf(table, event);
    const kept: HookGroup[] = [];
    for (const group of groups) {
      const hooks = (group.hooks ?? []).filter((h) => !isSeshiHook(h.command, AGENT, also));
      if (hooks.length !== (group.hooks ?? []).length) touched = true;
      if (hooks.length > 0 || group.hooks === undefined) kept.push({ ...group, hooks });
    }
    if (kept.length > 0) table[event] = kept;
    else {
      delete table[event];
      touched = true;
    }
  }
  if (Object.keys(table).length === 0) delete settings.hooks;
  else settings.hooks = table;
  const status = detachStatusLine(settings, statusTarget(context), context.command, also);
  return [
    ...status.remove.map((file) => ({ path: file })),
    ...(touched || status.touched ? [{ path, text: jsonText(settings) }] : []),
  ];
}

/** The settings install writes, with seshi's hooks and status line in them, and someone else's
 * status line to keep beside them: read, never written. */
function prepare(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsonConfig(path);
  const table = hooksOf(settings);
  const also = installedCommandLines(context, skillsDir(context));
  for (const event of CLAUDE_CODE_EVENTS) {
    const command = `${commandLine(context.command)} hook ${AGENT} ${event}`;
    const matchers = new Set<string | undefined>();
    // seshi's hook moves to this command where it is, keeping its other settings (a timeout
    // someone raised); a second one, left by an earlier install, goes.
    const groups = groupsOf(table, event).flatMap((group) => {
      if (group.hooks === undefined) return [group];
      const hooks = group.hooks.filter((hook) => {
        if (!isSeshiHook(hook.command, AGENT, also)) return true;
        if (matchers.has(group.matcher)) return false;
        hook.command = command;
        matchers.add(group.matcher);
        return true;
      });
      return hooks.length > 0 || group.hooks.length === 0 ? [{ ...group, hooks }] : [];
    });
    if (matchers.size === 0) groups.push({ hooks: [{ type: "command", command, timeout: 30 }] });
    table[event] = groups;
  }
  settings.hooks = table;
  const target = statusTarget(context);
  return { path, settings, target, ...attachStatusLine(settings, context.command, target, also) };
}

export const claudeCodeInstaller: Installer = {
  legacyPrograms(context, strict) {
    const known = installedCommandLines(context, skillsDir(context));
    const settings = readJsonConfig(settingsPath(context));
    const table = hooksOf(settings);
    const hooks = CLAUDE_CODE_EVENTS.map(
      (event) =>
        [
          event,
          groupsOf(table, event).flatMap((g) => (g.hooks ?? []).map((h) => h.command)),
        ] as const,
    );
    const evidence = legacyStatusLine(settings, statusTarget(context));
    return legacyHookPrograms(AGENT, hooks, evidence, known, strict);
  },

  // A Claude Code that was installed but never started has no ~/.claude yet: its binary on the
  // PATH counts too, and install creates the settings file.
  detect: (host) => existsSync(claudeDir(host)) || onPath(host, "claude"),

  async install(context: InstallContext): Promise<InstallReport> {
    const { path, settings, target, chain, notes } = prepare(context);
    const chained = chain !== undefined && writeJsonConfig(target.chain, chain);
    const wrote = writeJsonConfig(path, settings);
    const skill = installSkill(skillsDir(context), context.command);
    return {
      changed: [...(wrote ? [path] : []), ...(chained ? [target.chain] : []), ...skill.changed],
      notes: [...notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const { path, settings, target, chain, notes } = prepare(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(path, settings, "seshi's hooks and status line"),
        ...(chain
          ? [plannedJson(target.chain, chain, "your status line, which seshi's runs first")]
          : []),
        ...skill.files,
      ],
      notes: [...notes, ...skill.notes],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    // Work out every change, then remove the skill, then write: settings seshi cannot handle fail
    // the uninstall with nothing changed, and a skill seshi cannot remove (a read-only store only
    // adds a note) fails it with the hooks and the status line in place.
    const changes = planUninstall(context);
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = settingsPath(context);
    const present = existsSync(path);
    const settings = present ? readJsonConfig(path) : {};
    const table = present ? hooksOf(settings) : {};
    const commands = installedCommandLines(context, skillsDir(context));
    const missing = CLAUDE_CODE_EVENTS.filter((e) => !hasOurs(groupsOf(table, e), commands));
    const notes: string[] = [];
    if (present && missing.length > 0 && missing.length < CLAUDE_CODE_EVENTS.length) {
      notes.push(`hooks missing for ${missing.join(", ")}: run seshi capture install claude-code`);
    }
    notes.push(
      ...statusLineNotes(settings, statusTarget(context), AGENT, context.command, commands),
    );
    const skill = skillStatus(skillsDir(context));
    return {
      installed: present && missing.length === 0,
      files: [
        { path, present, ours: present && missing.length < CLAUDE_CODE_EVENTS.length },
        skill.file,
      ],
      notes: [...notes, ...skill.notes],
    };
  },
};

export const CLAUDE_CODE_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: CLAUDE_CODE_HOOKS,
  sweep: [
    {
      root: "~/.claude/projects",
      resolve: (host) => join(claudeDir(host), "projects"),
      depths: [2, 4],
      match: (relative) =>
        /^[^/]+\/[^/]+\.jsonl$/.test(relative) ||
        /^[^/]+\/[^/]+\/subagents\/agent-[^/]+\.jsonl$/.test(relative),
    },
  ],
  identify: identifyClaudeTranscript,
  locate: locateClaudeTranscript,
  accountIds: claudeAccountIds,
  installer: claudeCodeInstaller,
  redactToolCalls: redactClaudeToolCalls,
};
