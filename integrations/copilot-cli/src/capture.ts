/** GitHub Copilot CLI's capture: its hooks, its session logs, a status line, the
 * `/session-capture` skill and an installer. Copilot keeps each session at
 * `$COPILOT_HOME/session-state/<id>/events.jsonl` (`~/.copilot` by default), shared with the
 * GitHub Copilot app, and runs every hook file in `$COPILOT_HOME/hooks/`. Under Claude Code's
 * event names its hooks get Claude Code's fields. Loaded by `seshi hook`, so it imports only
 * `@seshi/kit` and `node:` (X3.3). */

import { existsSync } from "node:fs";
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
  type HookHandler,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installSkill,
  isSeshiHook,
  jsonText,
  onPath,
  plannedJson,
  planSkill,
  readJsonConfig,
  removeSkill,
  type StatusLineTarget,
  skillStatus,
  statusLineNotes,
  type TranscriptInfo,
  writeJsonConfig,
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

export const COPILOT_CLI_HOOKS: readonly HookHandler[] = SHARED.map((handler) =>
  handler.event === "Stop"
    ? {
        event: "Stop",
        parse: (payload, host) =>
          subagentStop(payload) ? { captures: [] } : handler.parse(payload, host),
      }
    : handler,
);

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
  return {
    session_id: id,
    ...(typeof cwd === "string" && cwd !== "" ? { cwd } : {}),
    ...(typeof started === "string" ? { started_at: started } : {}),
  };
}

export function locateCopilotLog(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const file = join(copilotHome(host), "session-state", sessionId, "events.jsonl");
  return existsSync(file) ? file : undefined;
}

/** seshi's hook file: one of Copilot's, and seshi's alone. */
export function hookFilePath(host: CaptureHost): string {
  return join(copilotHome(host), "hooks", "seshi.json");
}

function hookFile(context: InstallContext): Record<string, unknown> {
  const own = commandLine(context.command);
  const hooks: Record<string, unknown[]> = {};
  for (const event of COPILOT_CLI_EVENTS) {
    const command = `${own} hook ${AGENT} ${event}`;
    hooks[event] = [{ type: "command", bash: command, powershell: `& ${command}`, timeoutSec: 30 }];
  }
  return { version: 1, hooks };
}

/** The events whose hooks in `path` are seshi's. */
function ourEvents(path: string, context: InstallContext): string[] {
  const hooks = readJsonConfig(path).hooks;
  if (!isObject(hooks)) return [];
  const own = commandLine(context.command);
  return COPILOT_CLI_EVENTS.filter((event) => {
    const entries = hooks[event];
    return (
      Array.isArray(entries) &&
      entries.some((entry) => isObject(entry) && isSeshiHook(entry.bash, AGENT, own))
    );
  });
}

/** Copilot's user settings, whose `statusLine` takes Claude Code's shape. */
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
  };
}

/** The settings with seshi's status line in them, and someone else's to keep beside it: read,
 * never written. */
function statusLineSettings(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsonConfig(path);
  const target = statusTarget(context);
  return { path, settings, target, ...attachStatusLine(settings, context.command, target) };
}

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const changes: FileChange[] = [];
  const hooks = hookFilePath(context);
  if (existsSync(hooks) && ourEvents(hooks, context).length > 0) changes.push({ path: hooks });
  const path = settingsPath(context);
  if (existsSync(path)) {
    const settings = readJsonConfig(path);
    const status = detachStatusLine(settings, statusTarget(context));
    if (status.touched) changes.push({ path, text: jsonText(settings) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const copilotCliInstaller: Installer = {
  detect: (host) => existsSync(copilotHome(host)) || onPath(host, "copilot"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hookFilePath(context);
    const status = statusLineSettings(context);
    const hooked = writeJsonConfig(hooks, hookFile(context));
    const chained =
      status.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    const lined = writeJsonConfig(status.path, status.settings);
    const skill = installSkill(skillsDir(context), context.command);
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
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(hookFilePath(context), hookFile(context), "seshi's hooks"),
        plannedJson(status.path, status.settings, "seshi's status line"),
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
    const path = hookFilePath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(path, context) : [];
    const missing = COPILOT_CLI_EVENTS.filter((event) => !ours.includes(event));
    const settings = settingsPath(context);
    const skill = skillStatus(skillsDir(context));
    return {
      installed: present && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(existsSync(settings)
          ? statusLineNotes(readJsonConfig(settings), statusTarget(context), AGENT)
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
  locate: locateCopilotLog,
  installer: copilotCliInstaller,
};
