/** Google Antigravity's capture: the agy CLI's, and its app's and IDE's, which share one hooks
 * file (`~/.gemini/config/hooks.json`) and keep each conversation's step log at
 * `~/.gemini/<surface>/brain/<conversation>/.system_generated/logs/transcript.jsonl`. Its hooks
 * get camelCase fields (`conversationId`, `transcriptPath`) and have no session end. Loaded by
 * `seshi hook`, so it imports only `@seshi/kit` and `node:` (X3.3). */

import { existsSync } from "node:fs";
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
  installSkill,
  isSeshiHook,
  jsonText,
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

/** A subagent's conversation names its parent's as `rootConversationId`. */
function withParent(capture: HookCapture, payload: unknown, host: CaptureHost): HookCapture {
  const root = isObject(payload) ? payload.rootConversationId : undefined;
  const path = capture.transcript_path;
  return {
    ...capture,
    ...(path ? { transcript_path: expandTilde(path, host.home) } : {}),
    ...(typeof root === "string" && root !== "" && root !== capture.session_id
      ? { parent_session_id: root }
      : {}),
  };
}

export const ANTIGRAVITY_HOOKS: readonly HookHandler[] = [
  {
    // Once a turn's execution ends; a subagent's own conversation stops too.
    event: "Stop",
    parse(payload, host) {
      const result = (STOP as HookHandler).parse(payload, host);
      return { ...result, captures: result.captures.map((c) => withParent(c, payload, host)) };
    },
  },
  {
    // Before each model call. On a turn's first, `/session-capture off|on|status|share|unshare`
    // is carried out here and the turn ends with seshi's answer: the model never sees it.
    event: "PreInvocation",
    reply: (message) => ({
      injectSteps: [{ errorMessage: { userMessage: message } }],
      terminationBehavior: "terminate",
    }),
    parse(payload, host) {
      const object = payloadObject(payload, AGENT);
      if (object.invocationNum !== 0) return { captures: [] };
      const asked = captureCommandPrompt(stringField(object, "lastUserInput") ?? "");
      if (!asked) return { captures: [] };
      const session = stringField(object, "conversationId");
      if (!session) throw new Error(`${AGENT}: PreInvocation has no conversationId`);
      const cwd = stringField(object, "cwd");
      const which = withParent({ session_id: session, ...(cwd ? { cwd } : {}) }, payload, host);
      return asked === "status"
        ? { captures: [], announce: which }
        : { captures: [], request: { action: asked, session: which } };
    },
  },
];

/** Which conversation a step log is: its folder, `brain/<conversation>/.system_generated/logs`. */
export function identifyAntigravityLog(path: string, head: string): TranscriptInfo | null {
  if (basename(path) !== "transcript.jsonl") return null;
  const logs = dirname(path);
  const generated = dirname(logs);
  if (basename(logs) !== "logs" || basename(generated) !== ".system_generated") return null;
  const first = head.split("\n").find((line) => line.trim() !== "");
  let row: unknown;
  try {
    row = first ? JSON.parse(first) : undefined;
  } catch {
    return null;
  }
  if (!isObject(row) || typeof row.step_index !== "number" || typeof row.type !== "string") {
    return null;
  }
  const started = row.created_at;
  const id = basename(dirname(generated));
  // `<surface>/brain/<id>/.system_generated/logs`: the surface keeps where each conversation ran.
  const surface = dirname(dirname(dirname(generated)));
  const summary = summariesOf(join(surface, "conversation_summaries.db")).get(id);
  return {
    session_id: id,
    ...(summary?.cwd ? { cwd: summary.cwd } : {}),
    ...(typeof started === "string" ? { started_at: started } : {}),
    ...(summary?.parent ? { parent_session_id: summary.parent } : {}),
  };
}

/** `./summaries`, loaded the first time a sweep asks: it opens SQLite, which hooks never need. */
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

function ourGroup(context: InstallContext): Record<string, unknown> {
  const own = commandLine(context.command);
  return Object.fromEntries(
    ANTIGRAVITY_EVENTS.map((event) => [
      event,
      [{ type: "command", command: `${own} hook ${AGENT} ${event}`, timeout: 30 }],
    ]),
  );
}

/** The events whose hooks in the `seshi` group are seshi's. */
function ourEvents(config: Record<string, unknown>, context: InstallContext): string[] {
  const group = config[GROUP];
  if (!isObject(group)) return [];
  const own = commandLine(context.command);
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
  };
}

function statusLineSettings(context: InstallContext) {
  const path = settingsPath(context);
  const settings = readJsonConfig(path);
  const target = statusTarget(context);
  return { path, settings, target, ...attachStatusLine(settings, context.command, target) };
}

/** The changes uninstall makes, worked out without making them. */
function planUninstall(context: InstallContext): FileChange[] {
  const changes: FileChange[] = [];
  const hooks = hooksPath(context);
  if (existsSync(hooks)) {
    const config = readJsonConfig(hooks);
    if (ourEvents(config, context).length > 0) {
      delete config[GROUP];
      changes.push(
        Object.keys(config).length > 0 ? { path: hooks, text: jsonText(config) } : { path: hooks },
      );
    }
  }
  const settings = settingsPath(context);
  if (existsSync(settings)) {
    const config = readJsonConfig(settings);
    const status = detachStatusLine(config, statusTarget(context));
    if (status.touched) changes.push({ path: settings, text: jsonText(config) });
    changes.push(...status.remove.map((file) => ({ path: file })));
  }
  return changes;
}

export const antigravityInstaller: Installer = {
  detect: (host) =>
    SURFACES.some((surface) => existsSync(join(geminiDir(host), surface))) || onPath(host, "agy"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hooksPath(context);
    const config = readJsonConfig(hooks);
    const status = statusLineSettings(context);
    const hooked = writeJsonConfig(hooks, { ...config, [GROUP]: ourGroup(context) });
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
    const hooks = hooksPath(context);
    const status = statusLineSettings(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(
          hooks,
          { ...readJsonConfig(hooks), [GROUP]: ourGroup(context) },
          "seshi's hooks",
        ),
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
    const path = hooksPath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsonConfig(path), context) : [];
    const missing = ANTIGRAVITY_EVENTS.filter((event) => !ours.includes(event));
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
          ? statusLineNotes(readJsonConfig(settings), statusTarget(context), AGENT)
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
