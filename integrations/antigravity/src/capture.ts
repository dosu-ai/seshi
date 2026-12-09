/** Google Antigravity's capture: the agy CLI's, and its app's and IDE's, which share one hooks
 * file (`~/.gemini/config/hooks.json`) and keep each conversation's step log at
 * `~/.gemini/<surface>/brain/<conversation>/.system_generated/logs/transcript.jsonl`. Its hooks
 * get camelCase fields (`conversationId`, `transcriptPath`) and have no session end. Loaded by
 * `seshi hook`, so it imports only `@seshi/kit` and `node:` (X3.3). */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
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
  jsonText,
  legacyHookPrograms,
  legacyStatusLine,
  onPath,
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

import { antigravityChunk, messageSender } from "./format";
import type { Summary } from "./summaries";

export const AGENT = "antigravity";

/** Where each surface keeps its conversations, under `~/.gemini`. */
const SURFACES = ["antigravity-cli", "antigravity", "antigravity-ide"] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const geminiDir = (host: CaptureHost) => join(host.home, ".gemini");
const brainDir = (host: CaptureHost, surface: string) => join(geminiDir(host), surface, "brain");

/** The events seshi hooks, in the order install writes them. */
export const ANTIGRAVITY_EVENTS: readonly string[] = ["Stop", "PreInvocation"];

const [STOP] = claudeStyleHooks({
  agent: AGENT,
  events: { Stop: "turn" },
  fields: { session: "conversationId", transcript: "transcriptPath", cwd: "cwd" },
});

/** The step log seshi reads: `transcript.jsonl`, which the sweep finds too. agy's hooks name
 * `transcript_full.jsonl` beside it. */
function stepLog(path: string): string {
  if (basename(path) !== "transcript_full.jsonl") return path;
  const log = join(dirname(path), "transcript.jsonl");
  return existsSync(log) ? log : path;
}

/** The capture with what agy's payload says beyond Claude Code's fields: the step log seshi
 * reads, every workspace the conversation mounted (`workspacePaths`), and for a subagent its
 * parent. The payload names only the root (`rootConversationId`); a nested subagent's own parent
 * comes from the surface's summaries, the root standing in when they don't say yet. */
function withAgyFacts(capture: HookCapture, payload: unknown, host: CaptureHost): HookCapture {
  const object = isObject(payload) ? payload : {};
  const path = capture.transcript_path
    ? stepLog(expandTilde(capture.transcript_path, host.home))
    : undefined;
  const workspaces = Array.isArray(object.workspacePaths)
    ? object.workspacePaths.filter((w): w is string => typeof w === "string" && w !== "")
    : [];
  const root = object.rootConversationId;
  const sub = typeof root === "string" && root !== "" && root !== capture.session_id;
  const known = sub && path ? summaryOf(path, capture.session_id)?.parent : undefined;
  const parent = sub ? (known ?? root) : undefined;
  return {
    ...capture,
    ...(path ? { transcript_path: path } : {}),
    ...(workspaces.some((w) => w !== capture.cwd) ? { folders: workspaces } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
    // The root, until the summaries say whose subagent it is (a nested one's own parent).
    ...(sub && !known ? { parent_stand_in: true } : {}),
  };
}

/** Whether the step just before this model call is one the person sent: a turn's first call, or
 * one agy makes after a message sent while the turn ran (its last step, `initialNumSteps - 1`,
 * is that message). */
function userSpokeLast(object: Record<string, unknown>, host: CaptureHost): boolean {
  // A turn's first call; also when the field is missing or not a number (the app and IDE may
  // send it otherwise): better to answer the command than let the model take it.
  const call = Number(object.invocationNum ?? 0);
  if (!Number.isFinite(call) || call === 0) return true;
  const steps = object.initialNumSteps;
  const path = stringField(object, "transcriptPath");
  if (typeof steps !== "number" || steps < 1 || !path) return false;
  const last = lastStep(stepLog(expandTilde(path, host.home)), steps - 1);
  return last?.type === "USER_INPUT";
}

/** Step `index` of a log, read from its end; undefined when it is not there. */
function lastStep(path: string, index: number): Record<string, unknown> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n").reverse();
    for (const line of lines) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (isObject(row) && row.step_index === index) return row;
      } catch {
        // The first line read may be cut.
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const ANTIGRAVITY_HOOKS: readonly HookHandler[] = [
  {
    // Once a turn's execution ends; a subagent's own conversation stops too.
    event: "Stop",
    parse(payload, host) {
      const result = (STOP as HookHandler).parse(payload, host);
      return { ...result, captures: result.captures.map((c) => withAgyFacts(c, payload, host)) };
    },
  },
  {
    // Before each model call. When the person just spoke (a turn's first call, or a message sent
    // while it ran), `/session-capture off|on|status|share|unshare` is carried out here and the
    // turn ends with seshi's answer: the model never sees it.
    event: "PreInvocation",
    reply: (message) => ({
      injectSteps: [{ errorMessage: { userMessage: message } }],
      terminationBehavior: "terminate",
    }),
    parse(payload, host) {
      const object = payloadObject(payload, AGENT);
      if (!userSpokeLast(object, host)) return { captures: [] };
      const asked = captureCommandPrompt(stringField(object, "lastUserInput") ?? "");
      if (!asked) return { captures: [] };
      const session = stringField(object, "conversationId");
      if (!session) throw new Error(`${AGENT}: PreInvocation has no conversationId`);
      const cwd = stringField(object, "cwd");
      const which = withAgyFacts({ session_id: session, ...(cwd ? { cwd } : {}) }, payload, host);
      return asked === "status"
        ? { captures: [], announce: which }
        : { captures: [], request: { action: asked, session: which } };
    },
  },
];

/** The first step's own fields, read from the start of its line: what is enough to know a log
 * by when that line is longer than the head read (a long opening prompt). */
function firstStep(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return isObject(row) ? row : undefined;
  } catch {
    const index = /"step_index":\s*(\d+)/.exec(line);
    const type = /"type":\s*"([A-Z_]+)"/.exec(line);
    if (!index || !type || !line.trimStart().startsWith("{")) return undefined;
    const created = /"created_at":\s*"([^"]+)"/.exec(line);
    return {
      step_index: Number(index[1]),
      type: type[1],
      ...(created ? { created_at: created[1] } : {}),
    };
  }
}

/** Which conversation a step log is: its folder, `brain/<conversation>/.system_generated/logs`.
 * The hooks' `transcript_full.jsonl` is known too; the sweep finds `transcript.jsonl`. */
export function identifyAntigravityLog(path: string, head: string): TranscriptInfo | null {
  const name = basename(path);
  if (name !== "transcript.jsonl" && name !== "transcript_full.jsonl") return null;
  const logs = dirname(path);
  const generated = dirname(logs);
  if (basename(logs) !== "logs" || basename(generated) !== ".system_generated") return null;
  const first = head.split("\n").find((line) => line.trim() !== "");
  const row = first ? firstStep(first) : undefined;
  if (!row || typeof row.step_index !== "number" || typeof row.type !== "string") return null;
  const started = row.created_at;
  const id = basename(dirname(generated));
  const summary = summaryOf(path, id);
  const parent = summary?.parent ?? openingSender(row, first ?? "");
  return {
    session_id: id,
    ...(summary?.cwd ? { cwd: summary.cwd } : {}),
    ...(summary?.folders && summary.folders.length > 1 ? { folders: summary.folders } : {}),
    ...(typeof started === "string" ? { started_at: started } : {}),
    ...(parent && parent !== id ? { parent_session_id: parent } : {}),
  };
}

/** Who sent a log's opening message: a subagent's log opens with its parent's instruction
 * (`sender=<parent>`), which names the parent before the summaries do. */
function openingSender(row: Record<string, unknown>, line: string): string | undefined {
  if (row.step_index !== 0 || row.type !== "SYSTEM_MESSAGE") return undefined;
  return messageSender(typeof row.content === "string" ? row.content : line);
}

/** What the surface's summaries say of conversation `id`, whose step log is `path`
 * (`<surface>/brain/<id>/.system_generated/logs/…`). */
function summaryOf(path: string, id: string): Summary | undefined {
  const surface = dirname(dirname(dirname(dirname(dirname(path)))));
  return summariesOf(join(surface, "conversation_summaries.db")).get(id);
}

/** `./summaries`, loaded the first time it is asked: it opens SQLite, which most hooks never
 * need (a subagent's Stop does, for its parent). */
function summariesOf(path: string): Map<string, Summary> {
  const { conversationSummaries } = require("./summaries") as typeof import("./summaries");
  return conversationSummaries(path);
}

export function locateAntigravityLog(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  for (const surface of SURFACES) {
    const file = join(
      brainDir(host, surface),
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** The hooks file every surface reads; seshi's hooks are its group named `seshi`. */
export function hooksPath(host: CaptureHost): string {
  return join(geminiDir(host), "config", "hooks.json");
}

/** The CLI's settings, whose `statusLine` takes Claude Code's shape. */
export function settingsPath(host: CaptureHost): string {
  return join(geminiDir(host), "antigravity-cli", "settings.json");
}

function skillsDir(host: CaptureHost): string {
  return join(geminiDir(host), "config", "skills");
}

const GROUP = "seshi";

const isOurs = (entry: unknown, own: readonly string[]) =>
  isObject(entry) && isSeshiHook(entry.command, AGENT, own);

/** The `seshi` group's handlers that are not seshi's, by event, leaving out events with none. */
function othersIn(
  config: Record<string, unknown>,
  own: readonly string[],
): Record<string, unknown> {
  const group = isObject(config[GROUP]) ? config[GROUP] : {};
  const others: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(group)) {
    const kept = Array.isArray(entries) ? entries.filter((e) => !isOurs(e, own)) : entries;
    if (!Array.isArray(kept) || kept.length > 0) others[event] = kept;
  }
  return others;
}

/** The `seshi` group with seshi's hooks in it, beside any handler someone else put there. */
function ourGroup(
  config: Record<string, unknown>,
  context: InstallContext,
): Record<string, unknown> {
  const own = commandLine(context.command);
  const group = othersIn(config, installedCommandLines(context, skillsDir(context)));
  for (const event of ANTIGRAVITY_EVENTS) {
    const ours = { type: "command", command: `${own} hook ${AGENT} ${event}`, timeout: 30 };
    const others = group[event];
    group[event] = [...(Array.isArray(others) ? others : []), ours];
  }
  return group;
}

/** The events whose hooks in the `seshi` group are seshi's. */
function ourEvents(config: Record<string, unknown>, context: InstallContext): string[] {
  const group = config[GROUP];
  if (!isObject(group)) return [];
  const own = installedCommandLines(context, skillsDir(context));
  return ANTIGRAVITY_EVENTS.filter((event) => {
    const entries = group[event];
    return (
      Array.isArray(entries) &&
      entries.some((entry) => isObject(entry) && isSeshiHook(entry.command, AGENT, own))
    );
  });
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return {
    label: "Antigravity CLI",
    chain: join(geminiDir(host), "antigravity-cli", "seshi-statusline.json"),
    args: ["--agent", AGENT],
    // agy runs it with `cmd /c` on Windows.
    windowsShell: "cmd",
  };
}

/** The agy CLI is here: its folder, or `agy` on the PATH. Only it shows a status line; the app
 * and IDE share the hooks but not its settings. */
function hasCli(host: CaptureHost): boolean {
  return existsSync(join(geminiDir(host), "antigravity-cli")) || onPath(host, "agy");
}

function statusLineSettings(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsonConfig(path);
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
  const hooks = hooksPath(context);
  if (existsSync(hooks)) {
    const config = readJsonConfig(hooks);
    if (ourEvents(config, context).length > 0) {
      // seshi's handlers only: the group stays while someone else's are in it.
      const others = othersIn(config, former);
      if (Object.keys(others).length > 0) config[GROUP] = others;
      else delete config[GROUP];
      changes.push(
        Object.keys(config).length > 0 ? { path: hooks, text: jsonText(config) } : { path: hooks },
      );
    }
  }
  const settings = settingsPath(context);
  if (existsSync(settings)) {
    const config = readJsonConfig(settings);
    const status = detachStatusLine(config, statusTarget(context), context.command, former);
    if (status.touched) changes.push({ path: settings, text: jsonText(config) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const antigravityInstaller: Installer = {
  legacyPrograms(context) {
    const known = installedCommandLines(context, skillsDir(context));
    const group = readJsonConfig(hooksPath(context))[GROUP];
    const hooks = ANTIGRAVITY_EVENTS.map((event) => {
      const entries = isObject(group) ? group[event] : undefined;
      return [
        event,
        Array.isArray(entries) ? entries.map((e) => (isObject(e) ? e.command : undefined)) : [],
      ] as const;
    });
    const evidence = legacyStatusLine(readJsonConfig(settingsPath(context)), statusTarget(context));
    return legacyHookPrograms(AGENT, hooks, evidence, known, skillsDir(context));
  },

  detect: (host) =>
    SURFACES.some((surface) => existsSync(join(geminiDir(host), surface))) || onPath(host, "agy"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hooksPath(context);
    const config = readJsonConfig(hooks);
    const hooked = writeJsonConfig(hooks, { ...config, [GROUP]: ourGroup(config, context) });
    // Without the CLI, no settings file of its own is made (which would make it look installed).
    const status = hasCli(context) ? statusLineSettings(context) : undefined;
    const chained =
      status?.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    const lined = status !== undefined && writeJsonConfig(status.path, status.settings);
    const skill = installSkill(skillsDir(context), context.command, context);
    return {
      changed: [
        ...(hooked ? [hooks] : []),
        ...(lined ? [status.path] : []),
        ...(chained ? [status.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...(status?.notes ?? []), ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const hooks = hooksPath(context);
    const config = readJsonConfig(hooks);
    const status = hasCli(context) ? statusLineSettings(context) : undefined;
    const skill = planSkill(skillsDir(context), context.command, context);
    return {
      files: [
        plannedJson(hooks, { ...config, [GROUP]: ourGroup(config, context) }, "seshi's hooks"),
        ...(status ? [plannedJson(status.path, status.settings, "seshi's status line")] : []),
        ...(status?.chain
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
      notes: [...(status?.notes ?? []), ...skill.notes],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    const changes = planUninstall(context);
    const skill = removeSkill(skillsDir(context), context);
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hooksPath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsonConfig(path), context) : [];
    const missing = ANTIGRAVITY_EVENTS.filter((event) => !ours.includes(event));
    const settings = settingsPath(context);
    const skill = skillStatus(skillsDir(context), context);
    return {
      installed: ours.length > 0 && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(existsSync(settings)
          ? statusLineNotes(
              readJsonConfig(settings),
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

export const ANTIGRAVITY_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  chunkOf: antigravityChunk,
  hooks: ANTIGRAVITY_HOOKS,
  sweep: SURFACES.map((surface) => ({
    root: `~/.gemini/${surface}/brain`,
    resolve: (host: CaptureHost) => brainDir(host, surface),
    depths: [4],
    match: (relative: string) =>
      /^[\w.-]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(relative),
  })),
  identify: identifyAntigravityLog,
  locate: locateAntigravityLog,
  installer: antigravityInstaller,
};
