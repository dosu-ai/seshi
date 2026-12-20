/** Devin CLI's capture. Its hooks name only the session, so the transcript is rebuilt from
 * Devin's database (`./db`). Loaded by `seshi hook`, so it imports only `@seshi/kit` and `node:`
 * (X3.3). */

import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
  applyFileChanges,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
  commandLine,
  eventHooks,
  eventsWithOurs,
  type FileChange,
  type HookCapture,
  type HookHandler,
  handedTranscriptDir,
  handedTranscriptPath,
  hookTable,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installedCommandLines,
  installSkill,
  isJsonObject as isObject,
  isSeshiHook,
  jsoncConfigText,
  legacyHookPrograms,
  type OwnHook,
  onPath,
  payloadObject,
  plannedJsonc,
  planSkill,
  readJsoncConfig,
  removeSkill,
  skillStatus,
  stringAfter,
  stringField,
  type TranscriptInfo,
  traceparentId,
  withHookTable,
  withOurHooks,
  withoutOurHooks,
  writeJsoncConfig,
} from "@seshi/kit";
import { devinConfigDir, devinDataDir, devinSessionKey } from "./paths";
import { redactDevinToolCalls } from "./tool-calls";

export const AGENT = "devin";

/** The events seshi hooks, in install's order. */
export const DEVIN_EVENTS: readonly string[] = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "PreCompact",
  "SessionEnd",
];

/** Devin's payloads carry no `cwd`; its hooks get `DEVIN_PROJECT_DIR`. */
function which(payload: unknown, host: CaptureHost, event: string): HookCapture {
  const name = stringField(payloadObject(payload, AGENT), "session_id");
  if (!name) throw new Error(`${AGENT}: ${event} has no session_id`);
  const cwd = host.env.DEVIN_PROJECT_DIR;
  return { session_id: devinSessionKey(name, host), ...(cwd ? { cwd } : {}) };
}

/** The transcript is read from Devin's database only once the session is captured. */
function captured(payload: unknown, host: CaptureHost, event: string, final = false): HookCapture {
  const session = which(payload, host, event);
  const read = async (kept?: () => string | undefined) =>
    (await import("./db")).readDevinSession(host, session.session_id, kept?.());
  return { ...session, read, ...(final ? { final } : {}) };
}

/** A reply in Claude Code's shape, which Devin's hooks take; Devin 3000.16 does not show it. */
const reply = (message: string) => ({ systemMessage: message });

export const DEVIN_HOOKS: readonly HookHandler[] = [
  {
    // Devin's commands see the run's trace id but not the session, so record which session it
    // is. Devin shows no hook output, so there is no notice.
    event: "SessionStart",
    parse(payload, host) {
      const session = which(payload, host, "SessionStart");
      const trace = traceparentId(host.env.DEVIN_TRACEPARENT);
      return {
        captures: [],
        ...(trace ? { traced: { trace, session_id: session.session_id } } : {}),
      };
    },
  },
  {
    // `/session-capture off|on|share|unshare` runs here, outside the sandbox Devin's commands may
    // run in. Devin shows no hook output, so the skill has the model read the result back.
    event: "UserPromptSubmit",
    reply,
    parse(payload, host) {
      const asked = captureCommandPrompt(
        stringField(payloadObject(payload, AGENT), "prompt") ?? "",
      );
      if (!asked || asked === "status") return { captures: [] };
      const session = which(payload, host, "UserPromptSubmit");
      return { captures: [], request: { action: asked, session } };
    },
  },
  { event: "Stop", reply, parse: (p, host) => ({ captures: [captured(p, host, "Stop")] }) },
  {
    event: "PreCompact",
    reply,
    parse: (p, host) => ({ captures: [captured(p, host, "PreCompact")] }),
  },
  {
    event: "SessionEnd",
    reply,
    parse: (p, host) => ({ captures: [captured(p, host, "SessionEnd", true)] }),
  },
];

/** Reads only the document's head, which holds `extra`: it is written before the steps. */
export function identifyDevinDocument(path: string, head: string): TranscriptInfo | null {
  if (!path.endsWith(".json") || !head.startsWith('{"schema_version":"ATIF-')) return null;
  const id = basename(path, ".json");
  if (stringAfter(head, "session_id") !== id) return null;
  const extra = head.slice(head.indexOf('"extra":'), head.indexOf('"steps":'));
  const cwd = stringAfter(extra, "cwd");
  const started = stringAfter(extra, "started_at");
  const folders = workspaces(extra);
  return {
    session_id: id,
    ...(cwd ? { cwd } : {}),
    ...(folders.length > 0 ? { folders } : {}),
    ...(started ? { started_at: started } : {}),
  };
}

/** The folders `extra.workspace_dirs` lists, read from `extra` whole: every one the rules judge
 * the session by. */
function workspaces(extra: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extra.slice(extra.indexOf("{"), extra.lastIndexOf("}") + 1));
  } catch {
    return [];
  }
  const folders = isObject(parsed) ? parsed.workspace_dirs : undefined;
  return Array.isArray(folders) ? folders.filter((f): f is string => typeof f === "string") : [];
}

export function locateDevinDocument(sessionId: string, host: CaptureHost): string | undefined {
  const path = handedTranscriptPath(host, DEVIN_CAPTURE, sessionId);
  return path && existsSync(path) ? path : undefined;
}

export function configPath(host: CaptureHost): string {
  return join(devinConfigDir(host), "config.json");
}

function skillsDir(host: CaptureHost): string {
  return join(devinConfigDir(host), "skills");
}

const CONFIG = "Devin's config.json";

/** seshi's hook, under any command line seshi was installed with. */
const ourHook =
  (own: readonly string[]): OwnHook =>
  (hook) =>
    isObject(hook) && isSeshiHook(hook.command, AGENT, own);

/** The events with seshi's hooks; none when `hooks` cannot be read. */
function ourEvents(config: Record<string, unknown>, own: readonly string[]): string[] {
  const hooks = config.hooks;
  return isObject(hooks) ? eventsWithOurs(hooks, DEVIN_EVENTS, ourHook(own)) : [];
}

/** seshi's hooks rewritten in place (keeping their timeout), one per matcher, or added after
 * anyone else's. */
function prepare(context: InstallContext) {
  const path = configPath(context);
  const read = readJsoncConfig(path);
  const own = commandLine(context.command);
  const hooks = withOurHooks(
    hookTable(read, CONFIG),
    DEVIN_EVENTS,
    ourHook(installedCommandLines(context, skillsDir(context))),
    (event, found) => {
      const command = `${own} hook ${AGENT} ${event}`;
      return found ? { ...found, command } : { type: "command", command, timeout: 30 };
    },
    CONFIG,
  );
  return { path, config: { ...read, hooks } };
}

/** The file stays even when emptied: Devin writes it itself. */
function planUninstall(context: InstallContext): FileChange[] {
  const path = configPath(context);
  if (!existsSync(path)) return [];
  const config = readJsoncConfig(path);
  // Hooks it cannot read hold none of seshi's to take out.
  if (config.hooks !== undefined && !isObject(config.hooks)) return [];
  const commands = installedCommandLines(context, skillsDir(context));
  const { table, touched } = withoutOurHooks(hookTable(config, CONFIG), ourHook(commands));
  if (!touched) return [];
  return [{ path, text: jsoncConfigText(path, withHookTable(config, table)) }];
}

export const devinInstaller: Installer = {
  legacyPrograms(context) {
    const table = hookTable(readJsoncConfig(configPath(context)), CONFIG);
    // Devin has recorded the install command since its first release.
    return legacyHookPrograms(
      AGENT,
      DEVIN_EVENTS,
      (event) =>
        eventHooks(table, event).map((hook) => (isObject(hook) ? hook.command : undefined)),
      () => false,
      installedCommandLines(context, skillsDir(context)),
    );
  },

  detect: (host) =>
    existsSync(devinConfigDir(host)) || existsSync(devinDataDir(host)) || onPath(host, "devin"),

  async install(context: InstallContext): Promise<InstallReport> {
    const { path, config } = prepare(context);
    const hooked = writeJsoncConfig(path, config);
    const skill = installSkill(skillsDir(context), context.command);
    return { changed: [...(hooked ? [path] : []), ...skill.changed], notes: skill.notes };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const { path, config } = prepare(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [plannedJsonc(path, config, "seshi's hooks"), ...skill.files],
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
    const path = configPath(context);
    const present = existsSync(path);
    const config = present ? readJsoncConfig(path) : {};
    const ours = ourEvents(config, installedCommandLines(context, skillsDir(context)));
    const missing = DEVIN_EVENTS.filter((event) => !ours.includes(event));
    const skill = skillStatus(skillsDir(context));
    return {
      installed: ours.length > 0 && missing.length === 0,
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

export const DEVIN_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "json",
  chunkable: false,
  hooks: DEVIN_HOOKS,
  sweep: [
    {
      root: `~/.local/state/seshi/transcripts/${AGENT}`,
      resolve: (host) => handedTranscriptDir(host, AGENT),
      depths: [1],
      match: (relative) => /^[\w.-]+\.json$/.test(relative),
    },
  ],
  identify: identifyDevinDocument,
  locate: locateDevinDocument,
  // Imported lazily: `seshi hook` loads this module and never sweeps.
  stored: async (host, sinceMs) => (await import("./db")).storedDevinSessions(host, sinceMs),
  embedded: async (text, id) => (await import("./embedded")).embeddedDevinSessions(text, id),
  installer: devinInstaller,
  redactToolCalls: redactDevinToolCalls,
};
