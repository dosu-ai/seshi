/** GitHub Copilot CLI's capture: its hooks, its session logs, a status line, the
 * `/session-capture` skill and an installer. Copilot keeps each session at
 * `$COPILOT_HOME/session-state/<id>/events.jsonl` (`~/.copilot` by default), shared with the
 * GitHub Copilot app, and runs every hook file in `$COPILOT_HOME/hooks/`. Under Claude Code's
 * event names its hooks get Claude Code's fields. Loaded by `seshi hook`, so it imports only
 * `@seshi/kit` and `node:` (X3.3). */

import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  claudeStyleHooks,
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
  installedCommandLines,
  installSkill,
  isSeshiHook,
  jsoncConfigText,
  jsonText,
  legacyHookPrograms,
  legacyStatusLine,
  onPath,
  plannedJson,
  plannedJsonc,
  planSkill,
  readJsonConfig,
  readJsoncConfig,
  removeSkill,
  type StatusLineTarget,
  skillStatus,
  statusLineNotes,
  type TranscriptInfo,
  writeJsonConfig,
  writeJsoncConfig,
} from "@seshi/kit";

export const AGENT = "copilot-cli";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function copilotHome(host: CaptureHost): string {
  const configured = host.env.COPILOT_HOME;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".copilot");
}

/** The events seshi hooks, in the order install writes them. */
export const COPILOT_CLI_EVENTS: readonly string[] = [
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
];

const SHARED = claudeStyleHooks({
  agent: AGENT,
  events: { Stop: "turn", SubagentStop: "subagent", PreCompact: "turn", SessionEnd: "end" },
});

/** A subagent's own Stop. Copilot names the subagent as its session and points at the parent's
 * log, where the subagent's events are: it keeps none of its own. The parent's SubagentStop, which
 * follows, uploads that log. */
function subagentStop(payload: unknown): boolean {
  if (!isObject(payload)) return false;
  const parent = payload.parent_agent_id;
  return typeof parent === "string" && parent !== "" && parent !== payload.session_id;
}

/** The session a detached one continues: `detachedFromSpawningParentSessionId`, on the
 * `session.start` of a headless run Copilot starts with its parent's context as the parent shuts
 * down. Linked, turning the parent off covers it. */
function detachedFrom(start: unknown): string | undefined {
  if (!isObject(start) || start.type !== "session.start" || !isObject(start.data)) return undefined;
  const parent = start.data.detachedFromSpawningParentSessionId;
  return typeof parent === "string" && parent !== "" ? parent : undefined;
}

/** The most read of a log's first line: as far as the sweep reads to finish one (`readHead`). */
const FIRST_LINE_BYTES = 1024 * 1024;

/** The first line of a log, parsed; undefined when it cannot be read. A `session.start` with
 * much context in it is longer than a first read: read on until the line ends. */
function firstEvent(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let buffer = Buffer.alloc(64 * 1024);
    let read = readSync(fd, buffer, 0, buffer.length, 0);
    while (read === buffer.length && buffer.length < FIRST_LINE_BYTES && !buffer.includes(0x0a)) {
      const longer = Buffer.alloc(Math.min(buffer.length * 2, FIRST_LINE_BYTES));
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

function withParent(capture: HookCapture, host: CaptureHost): HookCapture {
  if (capture.parent_session_id) return capture;
  const log = capture.transcript_path ?? locateCopilotLog(capture.session_id, host);
  const parent = log ? detachedFrom(firstEvent(expandTilde(log, host.home))) : undefined;
  return parent ? { ...capture, parent_session_id: parent } : capture;
}

export const COPILOT_CLI_HOOKS: readonly HookHandler[] = SHARED.map((handler) => ({
  ...handler,
  parse(payload, host) {
    if (handler.event === "Stop" && subagentStop(payload)) return { captures: [] };
    const result = handler.parse(payload, host);
    return { ...result, captures: result.captures.map((c) => withParent(c, host)) };
  },
}));

/** The folders a Copilot log names, in order: where its session started (`session.start`), where
 * it was resumed (`session.resume`) and each folder it moved to (`session.context_changed`). A
 * session is judged by every one of them, so one that visited an excluded folder stays out. */
export function copilotFolders(text: string): string[] {
  const folders: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row) || !isObject(row.data)) continue;
    const where =
      row.type === "session.context_changed"
        ? row.data
        : row.type === "session.start" || row.type === "session.resume"
          ? row.data.context
          : undefined;
    const cwd = isObject(where) ? where.cwd : undefined;
    if (typeof cwd === "string" && cwd !== "") folders.push(cwd);
  }
  return folders;
}

/** Which session a Copilot log is, from its first line (`session.start`). */
export function identifyCopilotLog(path: string, head: string): TranscriptInfo | null {
  if (basename(path) !== "events.jsonl") return null;
  const first = head.split("\n").find((line) => line.trim() !== "");
  if (!first) return null;
  let row: unknown;
  try {
    row = JSON.parse(first);
  } catch {
    return null;
  }
  if (!isObject(row) || row.type !== "session.start" || !isObject(row.data)) return null;
  const id = row.data.sessionId;
  if (typeof id !== "string" || id !== basename(dirname(path))) return null;
  const cwd = isObject(row.data.context) ? row.data.context.cwd : undefined;
  const started = row.data.startTime;
  const parent = detachedFrom(row);
  return {
    session_id: id,
    ...(typeof cwd === "string" && cwd !== "" ? { cwd } : {}),
    ...(typeof started === "string" ? { started_at: started } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
  };
}

export function locateCopilotLog(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const file = join(copilotHome(host), "session-state", sessionId, "events.jsonl");
  return existsSync(file) ? file : undefined;
}

/** seshi's hook file, one of Copilot's. Entries someone else adds to it are kept. */
export function hookFilePath(host: CaptureHost): string {
  return join(copilotHome(host), "hooks", "seshi.json");
}

const isOurs = (entry: unknown, own: readonly string[]) =>
  isObject(entry) && isSeshiHook(entry.bash, AGENT, own);

/** `config`'s hooks less seshi's, by event, leaving out events with none left. */
function othersHooks(
  config: Record<string, unknown>,
  own: readonly string[],
): Record<string, unknown> {
  const hooks = isObject(config.hooks) ? config.hooks : {};
  const others: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(hooks)) {
    const kept = Array.isArray(entries) ? entries.filter((entry) => !isOurs(entry, own)) : entries;
    if (!Array.isArray(kept) || kept.length > 0) others[event] = kept;
  }
  return others;
}

/** The hook file with seshi's hooks in it. */
function hookFile(
  config: Record<string, unknown>,
  context: InstallContext,
): Record<string, unknown> {
  const own = commandLine(context.command);
  const hooks = othersHooks(config, installedCommandLines(context, skillsDir(context)));
  for (const event of COPILOT_CLI_EVENTS) {
    const command = `${own} hook ${AGENT} ${event}`;
    const ours = { type: "command", bash: command, powershell: `& ${command}`, timeoutSec: 30 };
    const others = hooks[event];
    hooks[event] = [...(Array.isArray(others) ? others : []), ours];
  }
  return { ...config, version: 1, hooks };
}

/** The events whose hooks in `config` are seshi's. */
function ourEvents(config: Record<string, unknown>, context: InstallContext): string[] {
  const hooks = config.hooks;
  if (!isObject(hooks)) return [];
  const own = installedCommandLines(context, skillsDir(context));
  return COPILOT_CLI_EVENTS.filter((event) => {
    const entries = hooks[event];
    return Array.isArray(entries) && entries.some((entry) => isOurs(entry, own));
  });
}

/** Copilot's user settings, whose `statusLine` takes Claude Code's shape. Copilot allows
 * comments, trailing commas and a byte-order mark in it: seshi changes only `statusLine`. */
export function settingsPath(host: CaptureHost): string {
  return join(copilotHome(host), "settings.json");
}

function skillsDir(host: CaptureHost): string {
  return join(copilotHome(host), "skills");
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return {
    label: "Copilot CLI",
    chain: join(copilotHome(host), "seshi-statusline.json"),
    args: ["--agent", AGENT],
    // Copilot runs it as Node's `shell: true` does.
    windowsShell: "cmd",
  };
}

/** The settings with seshi's status line in them, and someone else's to keep beside it: read,
 * never written. */
function statusLineSettings(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsoncConfig(path);
  const target = statusTarget(context);
  return {
    path,
    settings,
    target,
    ...attachStatusLine(
      settings,
      context.command,
      target,
      installedCommandLines(context, skillsDir(context)),
    ),
  };
}

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const changes: FileChange[] = [];
  const former = installedCommandLines(context, skillsDir(context));
  const hooks = hookFilePath(context);
  const config = existsSync(hooks) ? readJsonConfig(hooks) : {};
  if (ourEvents(config, context).length > 0) {
    const others = othersHooks(config, former);
    const extra = Object.keys(config).some((key) => key !== "version" && key !== "hooks");
    // Removed when nothing but seshi's was in it.
    changes.push(
      Object.keys(others).length > 0 || extra
        ? { path: hooks, text: jsonText({ ...config, hooks: others }) }
        : { path: hooks },
    );
  }
  const path = settingsPath(context);
  if (existsSync(path)) {
    const settings = readJsoncConfig(path);
    const status = detachStatusLine(settings, statusTarget(context), context.command, former);
    if (status.touched) changes.push({ path, text: jsoncConfigText(path, settings) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const copilotCliInstaller: Installer = {
  legacyPrograms(context) {
    const known = installedCommandLines(context, skillsDir(context));
    const table = readJsonConfig(hookFilePath(context)).hooks;
    const hooks = COPILOT_CLI_EVENTS.map((event) => {
      const entries = isObject(table) ? table[event] : undefined;
      return [
        event,
        Array.isArray(entries) ? entries.map((e) => (isObject(e) ? e.bash : undefined)) : [],
      ] as const;
    });
    const evidence = legacyStatusLine(
      readJsoncConfig(settingsPath(context)),
      statusTarget(context),
    );
    return legacyHookPrograms(AGENT, hooks, evidence, known, skillsDir(context));
  },

  detect: (host) => existsSync(copilotHome(host)) || onPath(host, "copilot"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hookFilePath(context);
    const status = statusLineSettings(context);
    const hooked = writeJsonConfig(hooks, hookFile(readJsonConfig(hooks), context));
    const chained =
      status.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    const lined = writeJsoncConfig(status.path, status.settings);
    const skill = installSkill(skillsDir(context), context.command, context);
    return {
      changed: [
        ...(hooked ? [hooks] : []),
        ...(lined ? [status.path] : []),
        ...(chained ? [status.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...status.notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const status = statusLineSettings(context);
    const skill = planSkill(skillsDir(context), context.command, context);
    return {
      files: [
        plannedJson(
          hookFilePath(context),
          hookFile(readJsonConfig(hookFilePath(context)), context),
          "seshi's hooks",
        ),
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
    const skill = removeSkill(skillsDir(context), context);
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hookFilePath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsonConfig(path), context) : [];
    const missing = COPILOT_CLI_EVENTS.filter((event) => !ours.includes(event));
    const settings = settingsPath(context);
    const skill = skillStatus(skillsDir(context), context);
    return {
      installed: present && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(existsSync(settings)
          ? statusLineNotes(
              readJsoncConfig(settings),
              statusTarget(context),
              AGENT,
              context.command,
              installedCommandLines(context, skillsDir(context)),
            )
          : []),
        ...skill.notes,
      ],
    };
  },
};

export const COPILOT_CLI_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: COPILOT_CLI_HOOKS,
  sweep: [
    {
      root: "~/.copilot/session-state",
      resolve: (host) => join(copilotHome(host), "session-state"),
      depths: [2],
      match: (relative) => /^[\w.-]+\/events\.jsonl$/.test(relative),
    },
  ],
  identify: identifyCopilotLog,
  folders: copilotFolders,
  locate: locateCopilotLog,
  installer: copilotCliInstaller,
};
