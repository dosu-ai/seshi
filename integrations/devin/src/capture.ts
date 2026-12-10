/** Devin CLI's capture: hooks in Devin's user config, which name only the session, sessions
 * rebuilt from Devin's database (`./db`, loaded only for a captured session and by the sweep),
 * the skill and an installer. Loaded by `seshi hook`, so it imports only `@seshi/kit` and `node:`
 * (X3.3). */

import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
  applyFileChanges,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
  commandLine,
  type FileChange,
  type HookCapture,
  type HookHandler,
  handedTranscriptDir,
  handedTranscriptPath,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installedCommandLines,
  installSkill,
  isSeshiHook,
  jsoncConfigText,
  legacyHookPrograms,
  onPath,
  payloadObject,
  plannedJsonc,
  planSkill,
  readJsoncConfig,
  removeSkill,
  skillStatus,
  stringField,
  type TranscriptInfo,
  writeJsoncConfig,
} from "@seshi/kit";
import { devinConfigDir, devinDataDir, devinSessionKey } from "./paths";
import { redactDevinToolCalls } from "./tool-calls";

export const AGENT = "devin";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The events seshi hooks, in install's order. */
export const DEVIN_EVENTS: readonly string[] = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "PreCompact",
  "SessionEnd",
];

/** The session a payload names, under seshi's key, and the folder it runs in: Devin's payloads
 * carry no `cwd`, its hooks get `DEVIN_PROJECT_DIR`. */
function which(payload: unknown, host: CaptureHost, event: string): HookCapture {
  const name = stringField(payloadObject(payload, AGENT), "session_id");
  if (!name) throw new Error(`${AGENT}: ${event} has no session_id`);
  const cwd = host.env.DEVIN_PROJECT_DIR;
  return { session_id: devinSessionKey(name, host), ...(cwd ? { cwd } : {}) };
}

/** A capture whose transcript is read from Devin's database once the session is captured. */
function captured(payload: unknown, host: CaptureHost, event: string, final = false): HookCapture {
  const session = which(payload, host, event);
  const read = async () => (await import("./db")).readDevinSession(host, session.session_id);
  return { ...session, read, ...(final ? { final } : {}) };
}

/** A reply in Claude Code's shape, which Devin's hooks take; Devin 3000.16 does not show it. */
const reply = (message: string) => ({ systemMessage: message });

export const DEVIN_HOOKS: readonly HookHandler[] = [
  {
    // Devin's commands see the run's trace id but not the session: the hook records which it
    // is. Devin shows no hook output, so there is no notice to give.
    event: "SessionStart",
    parse(payload, host) {
      const session = which(payload, host, "SessionStart");
      const trace = /^[0-9a-f]{2}-([0-9a-f]{32})-/.exec(host.env.DEVIN_TRACEPARENT ?? "")?.[1];
      return {
        captures: [],
        ...(trace ? { traced: { trace, session_id: session.session_id } } : {}),
      };
    },
  },
  {
    // `/session-capture off|on|share|unshare`, typed by the person, is done here, outside the
    // sandbox Devin's commands may run in, for the session the payload names. Devin shows no hook
    // output: the skill then has the model read the result back (and answer a bare status).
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

/** A JSON string value right after `"key":` in `text`, decoded. */
function stringAfter(text: string, key: string): string | undefined {
  const match = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
}

/** Which session a document seshi rebuilt is, from its head: its key names the file, and its
 * `extra` (written before the steps) says where it ran and when it started. */
export function identifyDevinDocument(path: string, head: string): TranscriptInfo | null {
  if (!path.endsWith(".json") || !head.startsWith('{"schema_version":"ATIF-')) return null;
  const id = basename(path, ".json");
  if (stringAfter(head, "session_id") !== id) return null;
  const extra = head.slice(head.indexOf('"extra":'), head.indexOf('"steps":'));
  const cwd = stringAfter(extra, "cwd");
  const started = stringAfter(extra, "started_at");
  return { session_id: id, ...(cwd ? { cwd } : {}), ...(started ? { started_at: started } : {}) };
}

export function locateDevinDocument(sessionId: string, host: CaptureHost): string | undefined {
  const path = handedTranscriptPath(host, DEVIN_CAPTURE, sessionId);
  return path && existsSync(path) ? path : undefined;
}

/** Where seshi's hooks go: Devin's user config. */
export function configPath(host: CaptureHost): string {
  return join(devinConfigDir(host), "config.json");
}

function skillsDir(host: CaptureHost): string {
  return join(devinConfigDir(host), "skills");
}

interface HookGroup {
  matcher?: unknown;
  hooks?: unknown[];
  [key: string]: unknown;
}

type HooksTable = Record<string, unknown>;

function hooksOf(config: Record<string, unknown>): HooksTable {
  const hooks = config.hooks;
  if (hooks === undefined) return {};
  if (!isObject(hooks)) throw new Error("Devin's config.json has a 'hooks' that is not an object");
  return hooks;
}

const isOurs = (entry: unknown, own: readonly string[]) =>
  isObject(entry) && isSeshiHook(entry.command, AGENT, own);

/** `table` without seshi's hooks; a group or event emptied by that goes, one already empty stays. */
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

/** The config with seshi's hooks: moved in place to this command (keeping a timeout), one per
 * matcher, or added after anyone else's. */
function withOurHooks(
  config: Record<string, unknown>,
  context: InstallContext,
  commands: readonly string[],
): Record<string, unknown> {
  const own = commandLine(context.command);
  const table = hooksOf(config);
  const hooks: HooksTable = { ...table };
  for (const event of DEVIN_EVENTS) {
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
  return { ...config, hooks };
}

function eventHooks(table: HooksTable, event: string): unknown[] {
  const groups = table[event];
  return Array.isArray(groups)
    ? groups.flatMap((group) => (isObject(group) && Array.isArray(group.hooks) ? group.hooks : []))
    : [];
}

/** The events whose hooks in `config` are seshi's. */
function ourEvents(config: Record<string, unknown>, own: readonly string[]): string[] {
  const hooks = config.hooks;
  if (!isObject(hooks)) return [];
  return DEVIN_EVENTS.filter((event) => eventHooks(hooks, event).some((hook) => isOurs(hook, own)));
}

function prepare(context: InstallContext) {
  const path = configPath(context);
  const commands = installedCommandLines(context, skillsDir(context));
  const config = withOurHooks(readJsoncConfig(path), context, commands);
  return { path, config };
}

/** The change uninstall makes to Devin's config, worked out without making it. The file stays:
 * Devin writes it itself. */
function planUninstall(context: InstallContext): FileChange[] {
  const path = configPath(context);
  if (!existsSync(path)) return [];
  const config = readJsoncConfig(path);
  const commands = installedCommandLines(context, skillsDir(context));
  if (ourEvents(config, commands).length === 0) return [];
  const hooks = othersHooks(hooksOf(config), commands);
  const { hooks: _, ...rest } = config;
  const left = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
  return [{ path, text: jsoncConfigText(path, left) }];
}

export const devinInstaller: Installer = {
  legacyPrograms(context) {
    const table = hooksOf(readJsoncConfig(configPath(context)));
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
  // Sessions no hook handed over, read from Devin's database. Imported here, not at the top:
  // `seshi hook` loads this module and never sweeps.
  stored: async (host, sinceMs) => (await import("./db")).storedDevinSessions(host, sinceMs),
  embedded: async (text, id) => (await import("./embedded")).embeddedDevinSessions(text, id),
  installer: devinInstaller,
  redactToolCalls: redactDevinToolCalls,
};
