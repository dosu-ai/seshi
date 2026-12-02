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

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  captureSkill,
  commandLine,
  detachStatusLine,
  expandTilde,
  type FileChange,
  type HookCapture,
  type HookHandler,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installSkill,
  isSeshiHook,
  jsonText,
  payloadObject,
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

export const CLAUDE_CODE_EVENTS = [
  "SessionStart",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
] as const;

export function claudeDir(host: CaptureHost): string {
  const configured = host.env.CLAUDE_CONFIG_DIR;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".claude");
}

function common(payload: unknown): { session: string; path?: string; cwd?: string } {
  const object = payloadObject(payload, AGENT);
  const session = stringField(object, "session_id");
  if (!session) throw new Error(`${AGENT}: the hook payload has no session_id`);
  const path = stringField(object, "transcript_path");
  const cwd = stringField(object, "cwd");
  return { session, ...(path ? { path } : {}), ...(cwd ? { cwd } : {}) };
}

function capture(payload: unknown, final = false): HookCapture {
  const { session, path, cwd } = common(payload);
  return {
    session_id: session,
    ...(path ? { transcript_path: path } : {}),
    ...(cwd ? { cwd } : {}),
    ...(final ? { final } : {}),
  };
}

const turn = (event: string, final = false): HookHandler => ({
  event,
  parse: (payload) => ({ captures: [capture(payload, final)] }),
});

export function subagentSessionId(agentId: string): string {
  return agentId.startsWith("agent-") ? agentId : `agent-${agentId}`;
}

/** Whether `path` is where Claude Code keeps a session: `<config>/projects/<project>/<id>.jsonl`. */
function inClaudeProjects(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.at(-1)?.endsWith(".jsonl") === true && parts.at(-3) === "projects";
}

/** The agent whose folders hold `path`, when it is another agent's: Copilot's
 * `session-state/<id>/events.jsonl`, Cursor's `agent-transcripts/`, or the home folders of Grok
 * Build, Gemini CLI and Factory Droid. A path in none of them may still be Claude Code's. */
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

/** Which other agent ran one of Claude Code's hooks, and how that shows; undefined when it is
 * Claude Code. Devin reads `~/.claude/settings.json` by default, Cursor and Grok Build read it and
 * a project's `.claude/settings.json`, and Copilot reads a project's: each runs
 * `seshi hook claude-code` for a session of its own, which would be filed as Claude Code's. A
 * transcript where Claude Code keeps its own decides first, since a Claude Code session started
 * from another agent's shell can inherit that agent's variables. A path is held against a call
 * only when it is in another agent's folders, since the sweep finds Claude Code's sessions in its
 * projects folder alone: a call wrongly ignored there loses nothing, elsewhere it would. */
export function otherAgent(
  payload: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const object = payload as Record<string, unknown>;
  const path = stringField(object, "transcript_path");
  if (path && inClaudeProjects(path)) return undefined;
  if (env.DEVIN_PROJECT_DIR) return "Devin (DEVIN_PROJECT_DIR is set)";
  if (env.GROK_HOOK_EVENT || env.GROK_SESSION_ID) return "Grok Build (its GROK_ variables are set)";
  if ("cursor_version" in object) return "Cursor (the payload has cursor_version)";
  if (!stringField(object, "session_id") && stringField(object, "sessionId")) {
    return "an agent that names its session sessionId";
  }
  const owner = path ? agentOfPath(path) : undefined;
  if (owner) return `${owner} (its transcript ${path})`;
  return undefined;
}

/** `handler`, doing nothing for a call another agent made. */
function claudeOnly(handler: HookHandler): HookHandler {
  return {
    ...handler,
    parse(payload, host) {
      const other = otherAgent(payload, host.env);
      if (!other) return handler.parse(payload, host);
      return { captures: [], ignored: `${AGENT} ${handler.event}: ignored a call from ${other}` };
    },
  };
}

const HANDLERS: readonly HookHandler[] = [
  {
    event: "SessionStart",
    parse(payload, host) {
      const { session } = common(payload);
      const file = host.env.CLAUDE_ENV_FILE;
      return {
        captures: [],
        ...(file
          ? { exportEnv: { file, vars: { SESHI_SESSION_ID: session, SESHI_AGENT: AGENT } } }
          : {}),
      };
    },
  },
  turn("Stop"),
  {
    event: "SubagentStop",
    parse(payload) {
      const main = capture(payload);
      const object = payloadObject(payload, AGENT);
      const agentId = stringField(object, "agent_id");
      const agentPath = stringField(object, "agent_transcript_path");
      if (!agentId || !agentPath) return { captures: [main] };
      return {
        captures: [
          main,
          {
            session_id: subagentSessionId(agentId),
            transcript_path: agentPath,
            ...(main.cwd ? { cwd: main.cwd } : {}),
            parent_session_id: main.session_id,
            final: true,
          },
        ],
      };
    },
  },
  turn("PreCompact"),
  turn("SessionEnd", true),
];

export const CLAUDE_CODE_HOOKS: readonly HookHandler[] = HANDLERS.map(claudeOnly);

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

function hasOurs(groups: HookGroup[], own: string): boolean {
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
  let touched = false;
  for (const event of Object.keys(table)) {
    const groups = groupsOf(table, event);
    const kept: HookGroup[] = [];
    for (const group of groups) {
      const hooks = (group.hooks ?? []).filter(
        (h) => !isSeshiHook(h.command, AGENT, commandLine(context.command)),
      );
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
  const status = detachStatusLine(settings, statusTarget(context));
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
  for (const event of CLAUDE_CODE_EVENTS) {
    const command = `${commandLine(context.command)} hook ${AGENT} ${event}`;
    const groups = groupsOf(table, event);
    let found = false;
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (isSeshiHook(hook.command, AGENT, commandLine(context.command))) {
          hook.command = command;
          found = true;
        }
      }
    }
    if (!found) groups.push({ hooks: [{ type: "command", command, timeout: 30 }] });
    table[event] = groups;
  }
  settings.hooks = table;
  const target = statusTarget(context);
  return { path, settings, target, ...attachStatusLine(settings, context.command, target) };
}

export const claudeCodeInstaller: Installer = {
  detect: (host) => existsSync(claudeDir(host)),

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
    const missing = CLAUDE_CODE_EVENTS.filter(
      (e) => !hasOurs(groupsOf(table, e), commandLine(context.command)),
    );
    const notes: string[] = [];
    if (present && missing.length > 0 && missing.length < CLAUDE_CODE_EVENTS.length) {
      notes.push(`hooks missing for ${missing.join(", ")}: run seshi capture install claude-code`);
    }
    notes.push(...statusLineNotes(settings, statusTarget(context), AGENT));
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
