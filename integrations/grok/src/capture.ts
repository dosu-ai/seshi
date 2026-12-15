/** xAI's grok CLI's capture: its hooks, its session logs, the `/session-capture` skill and an
 * installer. grok keeps each session at `$GROK_HOME/sessions/<encoded cwd>/<id>/updates.jsonl`
 * (`~/.grok` by default) and runs every hook file in `$GROK_HOME/hooks/`; its hooks get Claude
 * Code's fields too. A subagent is a session of its own beside its parent's, and the parent's
 * folder holds `subagents/<id>/`. Loaded by `seshi hook`, so it imports only `@seshi/kit` and
 * `node:` (X3.3). */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  applyFileChanges,
  type CaptureAgent,
  type CaptureHost,
  claudeStyleHooks,
  commandLine,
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
  jsonText,
  legacyHookPrograms,
  onPath,
  plannedJson,
  planSkill,
  readJsonConfig,
  removeSkill,
  skillStatus,
  type TranscriptInfo,
  writeJsonConfig,
} from "@seshi/kit";

export const AGENT = "grok";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function grokHome(host: CaptureHost): string {
  const configured = host.env.GROK_HOME;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".grok");
}

function sessionsDir(host: CaptureHost): string {
  return join(grokHome(host), "sessions");
}

/** The events seshi hooks, in the order install writes them. StopCancelled ends a turn that
 * did not complete (an interrupt, a rejected permission); SessionEnd runs for a subagent too. */
export const GROK_EVENTS: readonly string[] = [
  "Stop",
  "StopCancelled",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
];

const SHARED = claudeStyleHooks({
  agent: AGENT,
  events: {
    Stop: "turn",
    StopCancelled: "turn",
    SubagentStop: "turn",
    PreCompact: "turn",
    SessionEnd: "end",
  },
});

const ID = /^[\w.-]+$/;

/** The session that started `id`: the one beside it whose folder holds `subagents/<id>/`. */
export function parentOf(log: string, id: string): string | undefined {
  if (!ID.test(id)) return undefined;
  const group = dirname(dirname(log));
  let siblings: string[];
  try {
    siblings = readdirSync(group);
  } catch {
    return undefined;
  }
  return siblings.find(
    (sibling) => sibling !== id && existsSync(join(group, sibling, "subagents", id)),
  );
}

function withLogAndParent(capture: HookCapture, host: CaptureHost): HookCapture {
  const log = capture.transcript_path ?? locateGrokLog(capture.session_id, host);
  if (!log) return capture;
  const parent = capture.parent_session_id ?? parentOf(log, capture.session_id);
  return {
    ...capture,
    transcript_path: log,
    ...(parent ? { parent_session_id: parent } : {}),
  };
}

export const GROK_HOOKS: readonly HookHandler[] = SHARED.map((handler) => ({
  ...handler,
  parse(payload, host) {
    const result = handler.parse(payload, host);
    return { ...result, captures: result.captures.map((c) => withLogAndParent(c, host)) };
  },
}));

/** The folder a session ran in, from its group's name (the folder, URL-encoded) or, for a name
 * too long for that, the `.cwd` file grok writes in the group. */
export function groupFolder(group: string): string | undefined {
  try {
    const written = readFileSync(join(group, ".cwd"), "utf8").trim();
    if (written) return written;
  } catch {}
  const name = basename(group);
  if (!name.startsWith("%")) return undefined;
  try {
    return decodeURIComponent(name);
  } catch {
    return undefined;
  }
}

function firstLine(head: string): unknown {
  const first = head.split("\n").find((line) => line.trim() !== "");
  if (!first) return undefined;
  try {
    return JSON.parse(first);
  } catch {
    return undefined;
  }
}

/** Which session a grok log is: its folder's name, which its first update names too. */
export function identifyGrokLog(path: string, head: string): TranscriptInfo | null {
  if (basename(path) !== "updates.jsonl") return null;
  const id = basename(dirname(path));
  const row = firstLine(head);
  if (!isObject(row) || !isObject(row.params) || row.params.sessionId !== id) return null;
  const micros = row.timestamp_us;
  const cwd = groupFolder(dirname(dirname(path)));
  const parent = parentOf(path, id);
  return {
    session_id: id,
    ...(cwd ? { cwd } : {}),
    ...(typeof micros === "number" ? { started_at: new Date(micros / 1000).toISOString() } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
  };
}

export function locateGrokLog(sessionId: string, host: CaptureHost): string | undefined {
  if (!ID.test(sessionId)) return undefined;
  const root = sessionsDir(host);
  let groups: string[];
  try {
    groups = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const group of groups) {
    const file = join(root, group, sessionId, "updates.jsonl");
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** seshi's hook file, one of grok's. Entries someone else adds to it are kept. */
export function hookFilePath(host: CaptureHost): string {
  return join(grokHome(host), "hooks", "seshi.json");
}

function skillsDir(host: CaptureHost): string {
  return join(grokHome(host), "skills");
}

/** A matcher group's commands. */
function commandsOf(group: unknown): unknown[] {
  return isObject(group) && Array.isArray(group.hooks)
    ? group.hooks.map((hook) => (isObject(hook) ? hook.command : undefined))
    : [];
}

const isOurs = (group: unknown, own: readonly string[]) =>
  commandsOf(group).some((command) => isSeshiHook(command, AGENT, own));

/** `config`'s hooks less seshi's, by event, leaving out events with none left. */
function othersHooks(
  config: Record<string, unknown>,
  own: readonly string[],
): Record<string, unknown> {
  const hooks = isObject(config.hooks) ? config.hooks : {};
  const others: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = Array.isArray(groups) ? groups.filter((group) => !isOurs(group, own)) : groups;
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
  for (const event of GROK_EVENTS) {
    const ours = {
      hooks: [{ type: "command", command: `${own} hook ${AGENT} ${event}`, timeout: 30 }],
    };
    const others = hooks[event];
    hooks[event] = [...(Array.isArray(others) ? others : []), ours];
  }
  return { ...config, hooks };
}

/** The events whose hooks in `config` are seshi's. */
function ourEvents(config: Record<string, unknown>, context: InstallContext): string[] {
  const hooks = config.hooks;
  if (!isObject(hooks)) return [];
  const own = installedCommandLines(context, skillsDir(context));
  return GROK_EVENTS.filter((event) => {
    const groups = hooks[event];
    return Array.isArray(groups) && groups.some((group) => isOurs(group, own));
  });
}

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const path = hookFilePath(context);
  const config = existsSync(path) ? readJsonConfig(path) : {};
  if (ourEvents(config, context).length === 0) return [];
  const others = othersHooks(config, installedCommandLines(context, skillsDir(context)));
  const extra = Object.keys(config).some((key) => key !== "hooks");
  // Removed when nothing but seshi's was in it.
  return [
    Object.keys(others).length > 0 || extra
      ? { path, text: jsonText({ ...config, hooks: others }) }
      : { path },
  ];
}

export const grokInstaller: Installer = {
  legacyPrograms(context) {
    const table = readJsonConfig(hookFilePath(context)).hooks;
    return legacyHookPrograms(
      AGENT,
      GROK_EVENTS,
      (event) => {
        const groups = isObject(table) ? table[event] : undefined;
        return Array.isArray(groups) ? groups.flatMap(commandsOf) : [];
      },
      () => false,
      installedCommandLines(context, skillsDir(context)),
    );
  },

  detect: (host) => existsSync(grokHome(host)) || onPath(host, "grok"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hookFilePath(context);
    const hooked = writeJsonConfig(hooks, hookFile(readJsonConfig(hooks), context));
    const skill = installSkill(skillsDir(context), context.command);
    return { changed: [...(hooked ? [hooks] : []), ...skill.changed], notes: skill.notes };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(
          hookFilePath(context),
          hookFile(readJsonConfig(hookFilePath(context)), context),
          "seshi's hooks",
        ),
        ...skill.files,
      ],
      notes: skill.notes,
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    const changes = planUninstall(context);
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hookFilePath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsonConfig(path), context) : [];
    const missing = GROK_EVENTS.filter((event) => !ours.includes(event));
    const skill = skillStatus(skillsDir(context));
    return {
      installed: present && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...skill.notes,
      ],
    };
  },
};

export const GROK_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: GROK_HOOKS,
  sweep: [
    {
      root: "~/.grok/sessions",
      resolve: (host) => sessionsDir(host),
      depths: [3],
      match: (relative) => /^[^/]+\/[\w.-]+\/updates\.jsonl$/.test(relative),
    },
  ],
  identify: identifyGrokLog,
  locate: locateGrokLog,
  installer: grokInstaller,
};
