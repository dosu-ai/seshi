/** Capturing Cursor's local agent sessions, from the IDE and the CLI (F9): its hook payloads,
 * where its agent transcripts are, and the installer that merges seshi's hooks into
 * `~/.cursor/hooks.json`. Loaded alone by `seshi hook cursor <event>`, so it imports only
 * `@seshi/kit` and `node:` modules (X3.3).
 *
 * Cursor runs each hook in `hooks.json` (`{"version": 1, "hooks": {"<event>": [{"command"}]}}`)
 * with a JSON object on stdin: `conversation_id`, `generation_id`, `hook_event_name`,
 * `workspace_roots` and, in recent versions, `transcript_path`, which can be empty on a
 * conversation's first prompt (F9.2). So a session is keyed by its conversation id, and the
 * uploader finds its transcript, `~/.cursor/projects/<project>/agent-transcripts/<id>.jsonl`
 * (`<id>/<id>.jsonl` from Cursor 3), when the hook did not say. The transcript does not say where the agent ran, so the sweep
 * captures only conversations a hook has seen (the capture rules need the folder).
 *
 * The transcript holds no tool results: `postToolUse`, `postToolUseFailure` and `beforeReadFile`
 * keep them beside the session, and the uploader sends the transcript with them added
 * (`./results`). Nor does it hold tokens: `stop` keeps what each generation used, added the same
 * way (`./usage`). */

import { existsSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
  commandLine,
  detachStatusLine,
  expandTilde,
  type FileChange,
  type HookCapture,
  type HookHandler,
  type HookResult,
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
import { cursorComposer, keptResult, RESULT_EVENTS } from "./results";
import { redactCursorToolCalls } from "./tool-calls";
import { keptUsage } from "./usage";

export const AGENT = "cursor";

export const CURSOR_EVENTS = [
  "stop",
  "sessionEnd",
  "beforeSubmitPrompt",
  ...RESULT_EVENTS,
] as const;

export function cursorDir(host: CaptureHost): string {
  return join(host.home, ".cursor");
}

function capture(payload: unknown, final: boolean, host?: CaptureHost): HookCapture {
  const object = payloadObject(payload, AGENT);
  const conversation = stringField(object, "conversation_id") ?? stringField(object, "session_id");
  if (!conversation) throw new Error(`${AGENT}: the hook payload has no conversation_id`);
  // `transcript_path` can be null; Cursor also names the transcript in the hook's environment.
  const path =
    stringField(object, "transcript_path") ?? (host?.env.CURSOR_TRANSCRIPT_PATH || undefined);
  const roots = object.workspace_roots;
  const cwd =
    Array.isArray(roots) && typeof roots[0] === "string" && roots[0] !== ""
      ? (roots[0] as string)
      : stringField(object, "cwd");
  // Cursor's transcript names neither its version nor the model; every hook payload does.
  const version = stringField(object, "cursor_version");
  const model = stringField(object, "model");
  return {
    session_id: conversation,
    ...(path ? { transcript_path: path } : {}),
    ...(cwd ? { cwd } : {}),
    ...(final ? { final } : {}),
    ...(version ? { harness_version: version } : {}),
    ...(model ? { model } : {}),
  };
}

/** A hook that keeps what a tool returned, for the session's upload: nothing for a payload with no
 * tool id or result (`./results`). It prints nothing, so it never answers for Cursor: a
 * `beforeReadFile` hook that says nothing lets the read go ahead. */
function resultHook(event: (typeof RESULT_EVENTS)[number]): HookHandler {
  return {
    event,
    parse(payload, host) {
      const entry = keptResult(event, payloadObject(payload, AGENT));
      if (!entry) return { captures: [] };
      const { session_id, cwd } = capture(payload, false, host);
      return {
        captures: [],
        toolResult: { session: { session_id, ...(cwd ? { cwd } : {}) }, entry: { ...entry } },
      };
    },
  };
}

/** Whether `path` is a grok log under `$GROK_HOME/sessions/`. */
function inGrokHome(path: string, host: CaptureHost): boolean {
  const home = host.env.GROK_HOME;
  if (!home || basename(path) !== "updates.jsonl") return false;
  const inside = relative(join(expandTilde(home, host.home), "sessions"), path);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}

/** Why a call is from the grok CLI, which runs `~/.cursor/hooks.json` when its
 * `cursor_hook_entries` is on. grok sends Cursor's fields, its own session id as
 * `conversation_id`, with its log under `.grok/sessions/` or `$GROK_HOME/sessions/` (none before
 * a prompt) and its session in `GROK_SESSION_ID`. grok's own hooks capture it. */
function fromGrok(payload: unknown, host: CaptureHost): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const object = payload as Record<string, unknown>;
  const path = stringField(object, "transcript_path");
  if (path && (/[\\/]\.grok[\\/]sessions[\\/]/.test(path) || inGrokHome(path, host))) {
    return `its log ${path}`;
  }
  const id = stringField(object, "conversation_id") ?? stringField(object, "session_id");
  const env = host.env;
  if (env.GROK_HOOK_EVENT && id && id === env.GROK_SESSION_ID) {
    return "GROK_SESSION_ID names this session";
  }
  return undefined;
}

/** `stop`: the session, and what the generation used (`./usage`), kept beside it. */
function stopHook(payload: unknown, host: CaptureHost): HookResult {
  const captured = capture(payload, false, host);
  // Looked for only when the payload has tokens to keep.
  const entry = keptUsage(
    payloadObject(payload, AGENT),
    () => captured.transcript_path ?? locateCursorTranscript(captured.session_id, host),
  );
  if (!entry) return { captures: [captured] };
  const { session_id, cwd } = captured;
  return {
    captures: [captured],
    toolResult: { session: { session_id, ...(cwd ? { cwd } : {}) }, entry: { ...entry } },
  };
}

const HOOKS: readonly HookHandler[] = [
  { event: "stop", parse: stopHook },
  { event: "sessionEnd", parse: (payload, host) => ({ captures: [capture(payload, true, host)] }) },
  {
    // `/session-capture off|on|status|share|unshare` typed as a message of its own: the hook does it, outside the
    // agent's sandbox, and stops the message there. Cursor shows a hook's `user_message` only
    // when the hook blocks the prompt, and the model has nothing to do.
    event: "beforeSubmitPrompt",
    reply: (message) => ({ continue: false, user_message: message }),
    blocks: true,
    parse(payload) {
      const asked = captureCommandPrompt(
        stringField(payloadObject(payload, AGENT), "prompt") ?? "",
      );
      const { session_id, cwd } = capture(payload, false);
      const which = { session_id, ...(cwd ? { cwd } : {}) };
      if (!asked) return { captures: [], active: which };
      return asked === "status"
        ? { captures: [], active: which, announce: which }
        : { captures: [], active: which, request: { action: asked, session: which } };
    },
  },
  ...RESULT_EVENTS.map(resultHook),
];

export const CURSOR_HOOKS: readonly HookHandler[] = HOOKS.map((handler) => ({
  ...handler,
  parse(payload, host) {
    const grok = fromGrok(payload, host);
    if (grok)
      return {
        captures: [],
        ignored: `${AGENT} ${handler.event}: ignored a call from grok (${grok})`,
      };
    return handler.parse(payload, host);
  },
}));

/** Which conversation an agent transcript is: its file name. The first records must look like
 * Cursor's (`{role, message}`). */
export function identifyCursorTranscript(path: string, head: string): TranscriptInfo | null {
  if (!path.endsWith(".jsonl")) return null;
  const line = head.split("\n").find((l) => l.trim() !== "");
  if (!line) return null;
  try {
    const row = JSON.parse(line) as { role?: unknown; message?: unknown };
    if ((row.role !== "user" && row.role !== "assistant") || typeof row.message !== "object") {
      return null;
    }
  } catch {
    return null;
  }
  return { session_id: basename(path, ".jsonl") };
}

export function locateCursorTranscript(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const projects = join(cursorDir(host), "projects");
  let names: string[] = [];
  try {
    names = readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const project of names) {
    const dir = join(projects, project, "agent-transcripts");
    for (const file of [
      join(dir, sessionId, `${sessionId}.jsonl`),
      join(dir, `${sessionId}.jsonl`),
    ]) {
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

/** A transcript under a project's `agent-transcripts`: `<id>.jsonl`, or, from Cursor 3,
 * `<id>/<id>.jsonl`. */
export function isCursorTranscript(relative: string): boolean {
  const nested = /^[^/]+\/agent-transcripts\/([^/]+)\/([^/]+)\.jsonl$/.exec(relative);
  if (nested) return nested[1] === nested[2];
  return /^[^/]+\/agent-transcripts\/[^/]+\.jsonl$/.test(relative);
}

interface CursorHook {
  command?: unknown;
  [key: string]: unknown;
}

/** The Cursor CLI's config, whose `statusLine` takes the same shape as Claude Code's. */
function cliConfigPath(host: CaptureHost): string {
  return join(cursorDir(host), "cli-config.json");
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return {
    label: "The Cursor CLI",
    chain: join(cursorDir(host), "seshi-statusline.json"),
    args: ["--agent", AGENT],
  };
}

/** The CLI's config with seshi's status line in it, and someone else's status line to keep beside
 * it: read, never written. */
function statusLineConfig(context: InstallContext) {
  const path = cliConfigPath(context);
  const config = readJsonConfig(path);
  const target = statusTarget(context);
  return {
    path,
    config,
    target,
    ...attachStatusLine(
      config,
      context.command,
      target,
      installedCommandLines(context, skillsDir(context)),
    ),
  };
}

/** The change uninstall makes to the CLI's config, worked out without making it. */
function planStatusLine(context: InstallContext): FileChange[] {
  const path = cliConfigPath(context);
  if (!existsSync(path)) return [];
  const config = readJsonConfig(path);
  const status = detachStatusLine(
    config,
    statusTarget(context),
    context.command,
    installedCommandLines(context, skillsDir(context)),
  );
  if (!status.touched) return [];
  return [{ path, text: jsonText(config) }, ...status.remove.map((file) => ({ path: file }))];
}

export const EXTENSION_ID = "dosu.seshi-cursor";

/** Whether the status bar extension is installed: Cursor keeps each extension in
 * `~/.cursor/extensions/<publisher>.<name>-<version>`. */
function hasExtension(host: CaptureHost): boolean {
  try {
    return readdirSync(join(cursorDir(host), "extensions")).some((n) =>
      n.toLowerCase().startsWith(`${EXTENSION_ID}-`),
    );
  } catch {
    return false;
  }
}

const EXTENSION_NOTE = `for Session Capture in Cursor's status bar, install the "seshi Session Capture" extension (${EXTENSION_ID}) from the Extensions view`;

function skillsDir(host: CaptureHost): string {
  return join(cursorDir(host), "skills");
}

function hooksPath(host: CaptureHost): string {
  return join(cursorDir(host), "hooks.json");
}

function hooksTable(config: Record<string, unknown>, path: string): Record<string, CursorHook[]> {
  const hooks = config.hooks;
  if (hooks === undefined) return {};
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error(`${path} has a 'hooks' that is not an object`);
  }
  return hooks as Record<string, CursorHook[]>;
}

const list = (value: unknown): CursorHook[] => (Array.isArray(value) ? value : []);

/** The change uninstall makes to `hooks.json`, worked out without making it. */
function planHooks(context: InstallContext): FileChange[] {
  const path = hooksPath(context);
  if (!existsSync(path)) return [];
  const config = readJsonConfig(path);
  const table = hooksTable(config, path);
  const commands = installedCommandLines(context, skillsDir(context));
  let touched = false;
  for (const event of Object.keys(table)) {
    const hooks = list(table[event]);
    const kept = hooks.filter((h) => !isSeshiHook(h.command, AGENT, commands));
    if (kept.length === hooks.length) continue;
    touched = true;
    if (kept.length > 0) table[event] = kept;
    else delete table[event];
  }
  return touched ? [{ path, text: jsonText({ ...config, hooks: table }) }] : [];
}

/** `hooks.json` with seshi's hooks in it, as install writes it: read, never written. */
function hooksConfig(context: InstallContext): { path: string; config: Record<string, unknown> } {
  const path = hooksPath(context);
  const config = readJsonConfig(path);
  const table = hooksTable(config, path);
  const commands = installedCommandLines(context, skillsDir(context));
  for (const event of CURSOR_EVENTS) {
    const command = `${commandLine(context.command)} hook ${AGENT} ${event}`;
    const hooks = list(table[event]);
    // Move seshi's hook in place; drop a duplicate.
    const ours = hooks.filter((h) => isSeshiHook(h.command, AGENT, commands));
    const kept = hooks.filter((h) => h === ours[0] || !ours.includes(h));
    if (ours[0]) ours[0].command = command;
    else kept.push({ command });
    table[event] = kept;
  }
  return { path, config: { version: config.version ?? 1, ...config, hooks: table } };
}

export const cursorInstaller: Installer = {
  legacyPrograms(context) {
    const path = hooksPath(context);
    const table = hooksTable(readJsonConfig(path), path);
    return legacyHookPrograms(
      AGENT,
      CURSOR_EVENTS,
      (event) => list(table[event]).map((h) => h.command),
      legacyStatusLine(readJsonConfig(cliConfigPath(context)), statusTarget(context)),
      installedCommandLines(context, skillsDir(context)),
    );
  },

  detect: (host) => existsSync(cursorDir(host)),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hooksConfig(context);
    const status = statusLineConfig(context);
    const hooked = writeJsonConfig(hooks.path, hooks.config);
    const chained =
      status.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    const lined = writeJsonConfig(status.path, status.config);
    const skill = installSkill(skillsDir(context), context.command);
    return {
      changed: [
        ...(hooked ? [hooks.path] : []),
        ...(lined ? [status.path] : []),
        ...(chained ? [status.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...status.notes, ...skill.notes, ...(hasExtension(context) ? [] : [EXTENSION_NOTE])],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const hooks = hooksConfig(context);
    const status = statusLineConfig(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(hooks.path, hooks.config, "seshi's hooks"),
        plannedJson(status.path, status.config, "seshi's status line in the Cursor CLI"),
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
      notes: [...status.notes, ...skill.notes, ...(hasExtension(context) ? [] : [EXTENSION_NOTE])],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    // Work out every change, then remove the skill, then write: a config seshi cannot handle fails
    // the uninstall with nothing changed, and a skill seshi cannot remove (a read-only store only
    // adds a note) fails it with the hooks and the status line in place.
    const changes = [...planHooks(context), ...planStatusLine(context)];
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return { changed: [...changes.map((c) => c.path), ...skill.changed], notes: skill.notes };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hooksPath(context);
    const present = existsSync(path);
    const table = present ? hooksTable(readJsonConfig(path), path) : {};
    const commands = installedCommandLines(context, skillsDir(context));
    const missing = CURSOR_EVENTS.filter(
      (e) => !list(table[e]).some((h) => isSeshiHook(h.command, AGENT, commands)),
    );
    const skill = skillStatus(skillsDir(context));
    return {
      installed: present && missing.length === 0,
      files: [
        { path, present, ours: present && missing.length < CURSOR_EVENTS.length },
        skill.file,
      ],
      notes: [
        ...(present && missing.length > 0 && missing.length < CURSOR_EVENTS.length
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install cursor`]
          : []),
        ...(existsSync(cliConfigPath(context))
          ? statusLineNotes(
              readJsonConfig(cliConfigPath(context)),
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

export const CURSOR_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: CURSOR_HOOKS,
  sweep: [
    {
      root: "~/.cursor/projects",
      resolve: (host) => join(cursorDir(host), "projects"),
      depths: [3, 4],
      match: isCursorTranscript,
    },
  ],
  identify: identifyCursorTranscript,
  locate: locateCursorTranscript,
  installer: cursorInstaller,
  compose: cursorComposer,
  redactToolCalls: redactCursorToolCalls,
};
