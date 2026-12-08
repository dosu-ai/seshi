/** Factory Droid's capture: its hooks, its session logs, a status line, the `/session-capture`
 * skill and an installer. Droid keeps each session at `~/.factory/sessions/<folder>/<id>.jsonl`
 * (the folder it ran in, every character but letters and digits made `-`), a subagent's beside
 * its parent's. Its hooks take Claude Code's shape. Loaded by `seshi hook`, so it imports only
 * `@seshi/kit` and `node:` (X3.3). */

import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  claudeStyleHooks,
  commandLine,
  detachStatusLine,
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
  jsoncConfigText,
  onPath,
  plannedJson,
  plannedJsonc,
  planSkill,
  readJsoncConfig,
  removeSkill,
  type StatusLineTarget,
  skillStatus,
  statusLineNotes,
  type TranscriptInfo,
  writeJsonConfig,
  writeJsoncConfig,
} from "@seshi/kit";
import { redactDroidToolCalls } from "./tool-calls";

export const AGENT = "droid";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function factoryDir(host: CaptureHost): string {
  return join(host.home, ".factory");
}

function sessionsDir(host: CaptureHost): string {
  return join(factoryDir(host), "sessions");
}

/** The events seshi hooks, in the order install writes them. Since Droid 1.29 a subagent's
 * turns end with SubagentStop in its own session, which names its parent (`calling_session_id`);
 * before, SubagentStop ran in the parent. */
export const DROID_EVENTS: readonly string[] = [
  "SessionStart",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
];

const SHARED = claudeStyleHooks({
  agent: AGENT,
  events: {
    SessionStart: "start",
    Stop: "turn",
    SubagentStop: "turn",
    PreCompact: "turn",
    SessionEnd: "end",
  },
  // Droid sources it before each Execute command, as Claude Code does.
  envFile: (host) => host.env.CLAUDE_ENV_FILE,
});

/** The most of a log read for its first line, the `session_start`, whose title is the first
 * prompt. */
const FIRST_LINE_BYTES = 1024 * 1024;

function firstLine(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let buffer = Buffer.alloc(16 * 1024);
    let read = readSync(fd, buffer, 0, buffer.length, 0);
    while (read === buffer.length && buffer.length < FIRST_LINE_BYTES && !buffer.includes(0x0a)) {
      const longer = Buffer.alloc(Math.min(buffer.length * 4, FIRST_LINE_BYTES));
      buffer.copy(longer);
      buffer = longer;
      read += readSync(fd, buffer, read, buffer.length - read, read);
    }
    const end = buffer.subarray(0, read).indexOf(0x0a);
    return end === -1 ? undefined : JSON.parse(buffer.subarray(0, end).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The session that started a subagent's, from its `session_start` (`callingSessionId`). */
function callingSession(start: unknown): string | undefined {
  if (!isObject(start) || start.type !== "session_start") return undefined;
  const parent = start.callingSessionId;
  return typeof parent === "string" && parent !== "" ? parent : undefined;
}

/** `capture` with the session that started it, when it is a subagent's: from the payload
 * (SessionStart and SubagentStop name it), else from its log (SessionEnd does not). */
function withParent(capture: HookCapture, payload: unknown, host: CaptureHost): HookCapture {
  if (capture.parent_session_id) return capture;
  const named = isObject(payload) ? payload.calling_session_id : undefined;
  const log = capture.transcript_path ?? locateDroidLog(capture.session_id, host);
  const parent =
    typeof named === "string" && named !== ""
      ? named
      : log
        ? callingSession(firstLine(log))
        : undefined;
  return parent && parent !== capture.session_id
    ? { ...capture, parent_session_id: parent }
    : capture;
}

export const DROID_HOOKS: readonly HookHandler[] = SHARED.map((handler) => ({
  ...handler,
  parse(payload, host) {
    const result = handler.parse(payload, host);
    return { ...result, captures: result.captures.map((c) => withParent(c, payload, host)) };
  },
}));

/** Which session a Droid log is, from its first line (`session_start`), whose id names the file. */
export function identifyDroidLog(path: string, head: string): TranscriptInfo | null {
  if (!path.endsWith(".jsonl")) return null;
  const lines = head.split("\n");
  let start: unknown;
  try {
    start = JSON.parse(lines[0] ?? "");
  } catch {
    return null;
  }
  if (!isObject(start) || start.type !== "session_start") return null;
  const id = start.id;
  if (typeof id !== "string" || id !== basename(path, ".jsonl")) return null;
  const cwd = start.cwd;
  const parent = callingSession(start);
  const started = firstTimestamp(lines.slice(1));
  return {
    session_id: id,
    ...(typeof cwd === "string" && cwd !== "" ? { cwd } : {}),
    ...(started ? { started_at: started } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
  };
}

function firstTimestamp(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    if (!line.includes('"timestamp"')) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isObject(row) && typeof row.timestamp === "string") return row.timestamp;
    } catch {}
  }
  return undefined;
}

export function locateDroidLog(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const sessions = sessionsDir(host);
  let folders: string[];
  try {
    folders = readdirSync(sessions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  for (const folder of folders) {
    const file = join(sessions, folder, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** Where seshi's hooks go: Droid's local user settings. Droid runs their hooks beside those of
 * `hooks.json` and `settings.json`, where an event's hooks in `hooks.json` hide the same event's
 * in `settings.json`; config sync never publishes the file. Its other settings are kept. */
export function hooksPath(host: CaptureHost): string {
  return join(factoryDir(host), "settings.local.json");
}

/** Droid's user settings, whose `statusLine` takes `{ command }`: seshi changes only that. */
export function settingsPath(host: CaptureHost): string {
  return join(factoryDir(host), "settings.json");
}

function skillsDir(host: CaptureHost): string {
  return join(factoryDir(host), "skills");
}

interface HookGroup {
  hooks?: unknown[];
  [key: string]: unknown;
}

type HooksTable = Record<string, unknown>;

function hooksOf(settings: Record<string, unknown>): HooksTable {
  const hooks = settings.hooks;
  if (hooks === undefined) return {};
  if (!isObject(hooks)) {
    throw new Error("Droid's settings.local.json has a 'hooks' that is not an object");
  }
  return hooks;
}

const isOurs = (entry: unknown, own: string) =>
  isObject(entry) && isSeshiHook(entry.command, AGENT, own);

/** `table`'s hooks less seshi's: groups left with none dropped, then events with none. */
function othersHooks(table: HooksTable, own: string): HooksTable {
  const others: HooksTable = {};
  for (const [event, groups] of Object.entries(table)) {
    if (!Array.isArray(groups)) {
      others[event] = groups;
      continue;
    }
    const kept: unknown[] = [];
    for (const group of groups) {
      const hooks = isObject(group) ? (group as HookGroup).hooks : undefined;
      if (!Array.isArray(hooks)) {
        kept.push(group);
        continue;
      }
      const left = hooks.filter((hook) => !isOurs(hook, own));
      if (left.length > 0) kept.push({ ...group, hooks: left });
    }
    if (kept.length > 0) others[event] = kept;
  }
  return others;
}

/** The local settings with seshi's hooks in them, one group per event after anyone else's. */
function withOurHooks(
  settings: Record<string, unknown>,
  context: InstallContext,
): Record<string, unknown> {
  const own = commandLine(context.command);
  const hooks = othersHooks(hooksOf(settings), own);
  for (const event of DROID_EVENTS) {
    const ours = {
      hooks: [{ type: "command", command: `${own} hook ${AGENT} ${event}`, timeout: 30 }],
    };
    const others = hooks[event];
    hooks[event] = [...(Array.isArray(others) ? others : []), ours];
  }
  return { ...settings, hooks };
}

/** The events whose hooks in `settings` are seshi's. */
function ourEvents(settings: Record<string, unknown>, context: InstallContext): string[] {
  const hooks = settings.hooks;
  if (!isObject(hooks)) return [];
  const own = commandLine(context.command);
  return DROID_EVENTS.filter((event) => {
    const groups = hooks[event];
    return (
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          isObject(group) &&
          Array.isArray(group.hooks) &&
          group.hooks.some((hook) => isOurs(hook, own)),
      )
    );
  });
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return {
    label: "Droid",
    chain: join(factoryDir(host), "seshi-statusline.json"),
    args: ["--agent", AGENT],
    // On Windows Droid runs commands in cmd.exe.
    windowsShell: "cmd",
  };
}

/** The settings with seshi's status line in them, and someone else's to keep beside it: read,
 * never written. */
function statusLineSettings(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsoncConfig(path);
  const target = statusTarget(context);
  return { path, settings, target, ...attachStatusLine(settings, context.command, target) };
}

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const changes: FileChange[] = [];
  const local = hooksPath(context);
  if (existsSync(local)) {
    const settings = readJsoncConfig(local);
    if (ourEvents(settings, context).length > 0) {
      const hooks = othersHooks(hooksOf(settings), commandLine(context.command));
      const { hooks: _, ...rest } = settings;
      const left = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
      // Removed when nothing but seshi's was in it.
      changes.push(
        Object.keys(left).length > 0
          ? { path: local, text: jsoncConfigText(local, left) }
          : { path: local },
      );
    }
  }
  const path = settingsPath(context);
  if (existsSync(path)) {
    const settings = readJsoncConfig(path);
    const status = detachStatusLine(settings, statusTarget(context));
    if (status.touched) changes.push({ path, text: jsoncConfigText(path, settings) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const droidInstaller: Installer = {
  detect: (host) => existsSync(factoryDir(host)) || onPath(host, "droid"),

  async install(context: InstallContext): Promise<InstallReport> {
    const local = hooksPath(context);
    const status = statusLineSettings(context);
    const hooked = writeJsoncConfig(local, withOurHooks(readJsoncConfig(local), context));
    const chained =
      status.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    const lined = writeJsoncConfig(status.path, status.settings);
    const skill = installSkill(skillsDir(context), context.command);
    return {
      changed: [
        ...(hooked ? [local] : []),
        ...(lined ? [status.path] : []),
        ...(chained ? [status.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...status.notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const local = hooksPath(context);
    const status = statusLineSettings(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJsonc(local, withOurHooks(readJsoncConfig(local), context), "seshi's hooks"),
        plannedJsonc(status.path, status.settings, "seshi's status line"),
        ...(status.chain
          ? [
              plannedJson(
                status.target.chain,
                status.chain,
                "your status line, which seshi's runs first",
              ),
            ]
          : []),
        ...skill.files,
      ],
      notes: [...status.notes, ...skill.notes],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    const changes = planUninstall(context);
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hooksPath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsoncConfig(path), context) : [];
    const missing = DROID_EVENTS.filter((event) => !ours.includes(event));
    const settings = settingsPath(context);
    const skill = skillStatus(skillsDir(context));
    return {
      installed: ours.length > 0 && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(existsSync(settings)
          ? statusLineNotes(readJsoncConfig(settings), statusTarget(context), AGENT)
          : []),
        ...skill.notes,
      ],
    };
  },
};

export const DROID_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: DROID_HOOKS,
  sweep: [
    {
      root: "~/.factory/sessions",
      resolve: sessionsDir,
      depths: [2],
      match: (relative) => /^[^/]+\/[\w.-]+\.jsonl$/.test(relative),
    },
  ],
  identify: identifyDroidLog,
  locate: locateDroidLog,
  installer: droidInstaller,
  redactToolCalls: redactDroidToolCalls,
};
