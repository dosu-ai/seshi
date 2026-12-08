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
  installedCommandLines,
  installSkill,
  isSeshiHook,
  jsoncConfigText,
  onPath,
  plannedJson,
  plannedJsonc,
  plannedRemoval,
  planSkill,
  readJsoncConfig,
  removeSkill,
  type StatusLineTarget,
  savedStatusLine,
  skillStatus,
  statusLineNotes,
  type TranscriptInfo,
  usesStatusLineChain,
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

const isOurs = (entry: unknown, own: readonly string[]) =>
  isObject(entry) && isSeshiHook(entry.command, AGENT, own);

/** `table`'s hooks less seshi's: a group or an event left with none once seshi's are out is
 * dropped, one that had none is kept. */
function othersHooks(table: HooksTable, own: readonly string[]): HooksTable {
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
      if (left.length > 0 || hooks.length === 0) kept.push({ ...group, hooks: left });
    }
    if (kept.length > 0 || groups.length === 0) others[event] = kept;
  }
  return others;
}

/** The local settings with seshi's hooks in them. Each moves to this command where it is,
 * keeping what someone set on it (a timeout); a second one for an event, from an earlier
 * install, goes; an event with none gets a group after anyone else's. */
function withOurHooks(
  settings: Record<string, unknown>,
  context: InstallContext,
  commands: readonly string[],
): Record<string, unknown> {
  const own = commandLine(context.command);
  const table = hooksOf(settings);
  const hooks: HooksTable = { ...table };
  for (const event of DROID_EVENTS) {
    const command = `${own} hook ${AGENT} ${event}`;
    const groups = Array.isArray(table[event]) ? (table[event] as unknown[]) : [];
    const matchers = new Set<unknown>();
    const next = groups.flatMap((group) => {
      const list = isObject(group) ? group.hooks : undefined;
      if (!Array.isArray(list)) return [group];
      const kept = list.flatMap((hook) => {
        if (!isOurs(hook, commands)) return [hook];
        const matcher = (group as HookGroup).matcher;
        if (matchers.has(matcher)) return [];
        matchers.add(matcher);
        return [{ ...(hook as Record<string, unknown>), command }];
      });
      return kept.length > 0 || list.length === 0 ? [{ ...(group as HookGroup), hooks: kept }] : [];
    });
    if (matchers.size === 0) next.push({ hooks: [{ type: "command", command, timeout: 30 }] });
    hooks[event] = next;
  }
  return { ...settings, hooks };
}

/** The events whose hooks in `settings` are seshi's. */
function ourEvents(settings: Record<string, unknown>, own: readonly string[]): string[] {
  const hooks = settings.hooks;
  if (!isObject(hooks)) return [];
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

function statusTarget(host: CaptureHost, path: string): StatusLineTarget {
  return {
    label: "Droid",
    settingsFile: basename(path),
    chain: join(factoryDir(host), "seshi-statusline.json"),
    args: ["--agent", AGENT],
    // On Windows Droid runs commands in cmd.exe.
    windowsShell: "cmd",
  };
}

/** The local settings with seshi's hooks, and seshi's status line in whichever settings file
 * Droid shows it from: the local one when it sets one (it overrides `settings.json`), with any
 * seshi left in `settings.json` taken out; else `settings.json`. Read, never written; the chained
 * status line, if any, is for `target.chain`. */
function prepare(context: InstallContext) {
  const former = installedCommandLines(context, skillsDir(context));
  const localPath = hooksPath(context);
  const userPath = settingsPath(context);
  const local = withOurHooks(readJsoncConfig(localPath), context, former);
  const user = readJsoncConfig(userPath);
  const inLocal = local.statusLine !== undefined;
  const target = statusTarget(context, inLocal ? localPath : userPath);
  if (inLocal) detachStatusLine(user, statusTarget(context, userPath), context.command, former);
  const status = attachStatusLine(inLocal ? local : user, context.command, target, former);
  // A settings.json that is not there is left so, unless the status line goes in it.
  const writeUser = !inLocal || existsSync(userPath);
  const shown = (inLocal ? local : user).statusLine;
  const retireChain =
    !status.chain &&
    isObject(shown) &&
    !usesStatusLineChain(shown.command, target) &&
    savedStatusLine(target.chain) !== undefined;
  return { target, localPath, local, userPath, user, inLocal, writeUser, retireChain, ...status };
}

/** Text with no keys and no comments: what is left of a file that held only seshi's. */
const empty = (text: string) => text.replace(/^\uFEFF/, "").trim() === "{}";

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const changes: FileChange[] = [];
  const former = installedCommandLines(context, skillsDir(context));
  const local = hooksPath(context);
  if (existsSync(local)) {
    const settings = readJsoncConfig(local);
    const status = detachStatusLine(
      settings,
      statusTarget(context, local),
      context.command,
      former,
    );
    if (ourEvents(settings, former).length > 0 || status.touched) {
      const hooks = othersHooks(hooksOf(settings), former);
      const { hooks: _, ...rest } = settings;
      const left = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
      const text = jsoncConfigText(local, left);
      // Removed when nothing but seshi's was in it; comments someone wrote keep it.
      changes.push(empty(text) ? { path: local } : { path: local, text });
    }
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  const path = settingsPath(context);
  if (existsSync(path)) {
    const settings = readJsoncConfig(path);
    const status = detachStatusLine(settings, statusTarget(context, path), context.command, former);
    if (status.touched) changes.push({ path, text: jsoncConfigText(path, settings) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const droidInstaller: Installer = {
  detect: (host) => existsSync(factoryDir(host)) || onPath(host, "droid"),

  async install(context: InstallContext): Promise<InstallReport> {
    const plan = prepare(context);
    // The person's line is saved before seshi's takes its place, so a run cut short loses
    // nothing: the file seshi's line leaves first, then the saved line, then the file it goes in.
    const writeUser = () => plan.writeUser && writeJsoncConfig(plan.userPath, plan.user);
    const lined = plan.inLocal ? writeUser() : false;
    const chained = plan.chain !== undefined && writeJsonConfig(plan.target.chain, plan.chain);
    const userLined = plan.inLocal ? lined : writeUser();
    const hooked = writeJsoncConfig(plan.localPath, plan.local);
    if (plan.retireChain) applyFileChanges([{ path: plan.target.chain }]);
    const skill = installSkill(skillsDir(context), context.command);
    return {
      changed: [
        ...(hooked ? [plan.localPath] : []),
        ...(userLined ? [plan.userPath] : []),
        ...(chained || plan.retireChain ? [plan.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...plan.notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const plan = prepare(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJsonc(
          plan.localPath,
          plan.local,
          plan.inLocal ? "seshi's hooks and status line" : "seshi's hooks",
        ),
        ...(plan.writeUser
          ? [
              plannedJsonc(
                plan.userPath,
                plan.user,
                plan.inLocal ? "your status line" : "seshi's status line",
              ),
            ]
          : []),
        ...(plan.chain
          ? [
              plannedJson(
                plan.target.chain,
                plan.chain,
                "your status line, which seshi's runs first",
              ),
            ]
          : []),
        ...(plan.retireChain
          ? plannedRemoval(plan.target.chain, "obsolete status-line backup")
          : []),
        ...skill.files,
      ],
      notes: [...plan.notes, ...skill.notes],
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
    const local = present ? readJsoncConfig(path) : {};
    const commands = installedCommandLines(context, skillsDir(context));
    const ours = ourEvents(local, commands);
    const missing = DROID_EVENTS.filter((event) => !ours.includes(event));
    const settings = settingsPath(context);
    // The status line Droid shows: the local one, when it sets one.
    const shown =
      local.statusLine !== undefined
        ? local
        : existsSync(settings)
          ? readJsoncConfig(settings)
          : undefined;
    const skill = skillStatus(skillsDir(context));
    return {
      installed: ours.length > 0 && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(shown
          ? statusLineNotes(
              shown,
              statusTarget(context, shown === local ? path : settings),
              AGENT,
              context.command,
              commands,
            )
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
