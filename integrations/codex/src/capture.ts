/** Capturing Codex sessions (F9): its `notify` program, where its rollouts are, and the installer
 * that points Codex's `notify` at seshi. Loaded alone by `seshi hook codex notify`, so it
 * imports only `@seshi/kit` and `node:` modules (X3.3), never the rollout adapter.
 *
 * Codex keeps its files in `~/.codex` (`CODEX_HOME` moves it): rollouts in
 * `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<thread id>.jsonl`, settings in `config.toml`. Codex
 * has one `notify` program, which it runs after every turn with a JSON argument
 * (`{"type": "agent-turn-complete", "thread-id", "turn-id", "cwd", …}`), not on stdin. Since
 * there is only one, the installer keeps whatever program was there by running it after seshi:
 * `notify = ["seshi", "hook", "codex", "notify", "--", <the old program>…]`. The rollouts are
 * also swept (F9.2), which catches turns that end without a notification. The plugin in
 * `plugin/` captures on lifecycle hooks instead, since a plugin can't set `notify`. */

import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import {
  applyFileChanges,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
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
  isSeshiCommand,
  isSeshiHook,
  jsonText,
  legacyHookPrograms,
  payloadObject,
  plannedJson,
  plannedText,
  planSkill,
  readJsonConfig,
  readTextFile,
  removeSkill,
  skillStatus,
  stringField,
  type TranscriptInfo,
  writeChangedFile,
  writeJsonConfig,
} from "@seshi/kit";
import { redactCodexToolCalls } from "./tool-calls";

export const AGENT = "codex";

export function codexDir(host: CaptureHost): string {
  const configured = host.env.CODEX_HOME;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".codex");
}

function threadCapture(payload: unknown, event: string): HookCapture {
  const object = payloadObject(payload, AGENT);
  const session = stringField(object, "session_id");
  if (!session) throw new Error(`${AGENT}: ${event} has no session_id`);
  const path = stringField(object, "transcript_path");
  const cwd = stringField(object, "cwd");
  return {
    session_id: session,
    ...(path ? { transcript_path: path } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

/** The thread a rollout's file name ends in (`rollout-<time>-<thread id>.jsonl`). */
function rolloutThread(path: string | undefined): string | undefined {
  const name = path ? basename(path) : "";
  return /^rollout-.+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1];
}

/** Enough of a rollout for its `session_meta` line, often 20-30 KB. */
function readStart(path: string, bytes = 256 * 1024): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(bytes);
    return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const CODEX_HOOKS: readonly HookHandler[] = [
  {
    event: "notify",
    parse(payload) {
      const object = payloadObject(payload, AGENT);
      // Codex sends other kinds of notification too; only a finished turn has new content.
      if (object.type !== "agent-turn-complete") return { captures: [] };
      const thread = stringField(object, "thread-id");
      if (!thread) throw new Error(`${AGENT}: the notification has no thread-id`);
      const cwd = stringField(object, "cwd");
      return { captures: [{ session_id: thread, ...(cwd ? { cwd } : {}) }] };
    },
  },
  // The plugin's capture hooks, since a plugin can't set notify. Codex runs SubagentStop, not
  // Stop, for a subagent; SessionEnd catches an interrupted last turn before the next sweep.
  { event: "Stop", parse: (payload) => ({ captures: [threadCapture(payload, "Stop")] }) },
  {
    event: "SubagentStop",
    parse(payload, host) {
      const object = payloadObject(payload, AGENT);
      const thread = stringField(object, "agent_id");
      if (!thread) throw new Error(`${AGENT}: SubagentStop has no agent_id`);
      // With no rollout named, the thread's own if it has one; with none, there is nothing to
      // read (one written later is the sweep's).
      const path = stringField(object, "agent_transcript_path") ?? locateRollout(thread, host);
      if (!path) return { captures: [] };
      const cwd = stringField(object, "cwd");
      // `session_id` is the main session even for a subagent another one started; that one's
      // rollout is `transcript_path`, the main session's for a subagent it started. The
      // subagent's own rollout says best, then that; with neither, the main session is a
      // stand-in.
      const own = identifyRollout(path, readStart(path));
      const root = stringField(object, "session_id");
      const above = rolloutThread(stringField(object, "transcript_path"));
      const parent =
        own?.session_id === thread && own.parent_session_id
          ? { parent_session_id: own.parent_session_id }
          : above && above !== thread
            ? { parent_session_id: above }
            : root && root !== thread
              ? { parent_session_id: root, parent_stand_in: true as const }
              : {};
      return {
        captures: [
          { session_id: thread, transcript_path: path, ...(cwd ? { cwd } : {}), ...parent },
        ],
      };
    },
  },
  {
    event: "SessionEnd",
    parse: (payload) => ({ captures: [{ ...threadCapture(payload, "SessionEnd"), final: true }] }),
  },
  {
    // Codex's lifecycle hook (hooks.json): nothing to upload yet, but the notice of whether
    // the session is captured.
    event: "SessionStart",
    reply: (message) => ({ systemMessage: message }),
    parse(payload) {
      const object = payloadObject(payload, AGENT);
      const session = stringField(object, "session_id");
      if (!session) throw new Error(`${AGENT}: SessionStart has no session_id`);
      const cwd = stringField(object, "cwd");
      return { captures: [], announce: { session_id: session, ...(cwd ? { cwd } : {}) } };
    },
  },
  {
    // Codex's sandbox keeps the agent's commands from writing seshi's state (and, by default,
    // from the network), so `$session-capture off|on|share|unshare` typed by the person is done
    // here, by the hook, before the model sees the prompt.
    event: "UserPromptSubmit",
    reply: (message) => ({ systemMessage: message }),
    parse(payload) {
      const object = payloadObject(payload, AGENT);
      const asked = captureCommandPrompt(stringField(object, "prompt") ?? "");
      if (!asked) return { captures: [] };
      const session = stringField(object, "session_id");
      if (!session) throw new Error(`${AGENT}: UserPromptSubmit has no session_id`);
      const cwd = stringField(object, "cwd");
      const which = { session_id: session, ...(cwd ? { cwd } : {}) };
      return asked === "status"
        ? { captures: [], announce: which }
        : { captures: [], request: { action: asked, session: which } };
    },
  },
];

export { captureCommandPrompt };

/** The folders part of a rollout names: each `session_meta`'s and each turn's (`turn_context`),
 * which change when a session is resumed in another folder. */
export function rolloutFolders(text: string): string[] {
  const folders: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const record = row as { type?: unknown; payload?: { cwd?: unknown } };
    if (record.type !== "session_meta" && record.type !== "turn_context") continue;
    const cwd = record.payload?.cwd;
    if (typeof cwd === "string" && cwd !== "") folders.push(cwd);
  }
  return folders;
}

/** Which session a rollout is: its own `session_meta` (the first; a forked rollout repeats its
 * parent's after it). */
export function identifyRollout(path: string, head: string): TranscriptInfo | null {
  if (!basename(path).startsWith("rollout-") || !path.endsWith(".jsonl")) return null;
  for (const line of head.split("\n").slice(0, 20)) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const record = row as {
      type?: unknown;
      payload?: Record<string, unknown>;
      timestamp?: unknown;
    };
    if (record.type !== "session_meta" || typeof record.payload !== "object") continue;
    const meta = record.payload ?? {};
    const id = typeof meta.id === "string" ? meta.id : undefined;
    if (!id) return null;
    const cwd = typeof meta.cwd === "string" ? meta.cwd : undefined;
    const started =
      typeof meta.timestamp === "string"
        ? meta.timestamp
        : typeof record.timestamp === "string"
          ? record.timestamp
          : undefined;
    const parent =
      typeof meta.forked_from_id === "string"
        ? meta.forked_from_id
        : typeof meta.parent_thread_id === "string"
          ? meta.parent_thread_id
          : undefined;
    return {
      session_id: id,
      ...(cwd ? { cwd } : {}),
      ...(started ? { started_at: started } : {}),
      ...(parent ? { parent_session_id: parent } : {}),
    };
  }
  return null;
}

function sortedDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** A thread's rollout, newest day first: its name ends with the thread id. */
export function locateRollout(sessionId: string, host: CaptureHost): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const sessions = join(codexDir(host), "sessions");
  const suffix = `-${sessionId}.jsonl`;
  for (const year of sortedDirs(sessions)) {
    for (const month of sortedDirs(join(sessions, year))) {
      for (const day of sortedDirs(join(sessions, year, month))) {
        const dir = join(sessions, year, month, day);
        let files: string[] = [];
        try {
          files = readdirSync(dir);
        } catch {}
        const found = files.find((f) => f.startsWith("rollout-") && f.endsWith(suffix));
        if (found) return join(dir, found);
      }
    }
  }
  return undefined;
}

const HOOK_WORDS = ["hook", AGENT, "notify"];

/** Where seshi's hook words end, before a chained notifier (a wrapper's words may hold `--`). */
function notifyEnd(words: readonly string[], commands: readonly string[]): number {
  for (let i = 1; i <= words.length - HOOK_WORDS.length; i++) {
    const end = i + HOOK_WORDS.length;
    if (
      (end === words.length || words[end] === "--") &&
      HOOK_WORDS.every((word, j) => words[i + j] === word) &&
      isSeshiCommand(commandLine(words.slice(0, i)), commands)
    )
      return end;
  }
  return -1;
}

export function isSeshiNotify(
  notify: unknown,
  own: readonly string[] = [],
  commands: readonly string[] = [],
): notify is string[] {
  return (
    Array.isArray(notify) &&
    notify.every((w) => typeof w === "string") &&
    notifyEnd(notify, [commandLine(own), ...commands]) >= 0
  );
}

export function unwrapNestedSeshiNotify(
  notify: readonly string[],
  own: readonly string[] = [],
  commands: readonly string[] = [],
): string[] {
  const known = [commandLine(own), ...commands];
  let chain = [...notify];
  let end = notifyEnd(chain, known);
  if (end < 0) return chain;
  // A custom notifier can chain an independent default notifier. Only unwrap nested defaults
  // when the outer notifier or one of the known install commands is itself a default.
  const unwrapDefault = [...known, commandLine(chain.slice(0, end - HOOK_WORDS.length))].some(
    (program) => isSeshiCommand(program, []),
  );
  while (end >= 0) {
    chain = chain.slice(end + 1);
    end = notifyEnd(chain, known);
    if (
      end >= 0 &&
      !unwrapDefault &&
      isSeshiCommand(commandLine(chain.slice(0, end - HOOK_WORDS.length)), [])
    )
      break;
  }
  return chain;
}

/** Where a top-level `key = …` assignment is in TOML text (start and end offsets, the end after
 * its line), before the first table; null when there is none. Arrays may span lines. */
export function topLevelAssignment(
  text: string,
  key: string,
): { start: number; end: number } | null {
  const pattern = new RegExp(`^[ \\t]*${key}[ \\t]*=`, "m");
  const table = /^[ \t]*\[/m.exec(text);
  const limit = table ? table.index : text.length;
  const match = pattern.exec(text);
  if (!match || match.index >= limit) return null;
  let i = match.index + match[0].length;
  let depth = 0;
  let quote: string | null = null;
  for (; i < text.length; i++) {
    const c = text[i] as string;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
    else if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      if (depth === 0) break;
    } else if (c === "\n" && depth <= 0) break;
  }
  return { start: match.index, end: Math.min(text.length, i + 1) };
}

/** `text` with the top-level `notify` set to `value` (removed when null), checked by parsing it
 * back; anything else in the file is left as written. */
export function withNotify(text: string, value: readonly string[] | null): string {
  const found = topLevelAssignment(text, "notify");
  const line = value === null ? "" : `notify = ${JSON.stringify(value)}\n`;
  let next: string;
  if (found) next = text.slice(0, found.start) + line + text.slice(found.end);
  else if (value === null) next = text;
  else next = line + text;
  const parsed = Bun.TOML.parse(next) as { notify?: unknown };
  const ok =
    value === null
      ? parsed.notify === undefined
      : JSON.stringify(parsed.notify) === JSON.stringify(value);
  if (!ok) throw new Error("could not edit notify in Codex's config.toml safely; edit it by hand");
  return next;
}

/** Codex reads a user's skills from `~/.agents/skills` (Cursor does too). */
function skillsDir(host: CaptureHost): string {
  return join(host.home, ".agents", "skills");
}

function configPath(host: CaptureHost): string {
  return join(codexDir(host), "config.toml");
}

function readNotify(path: string): { text: string; notify: unknown } {
  const text = readTextFile(path) ?? "";
  let parsed: { notify?: unknown };
  try {
    parsed = Bun.TOML.parse(text) as { notify?: unknown };
  } catch (err) {
    throw new Error(
      `${path} is not valid TOML (${(err as Error).message}); fix it, then run again`,
    );
  }
  return { text, notify: parsed.notify };
}

interface CodexHookGroup {
  matcher?: string;
  hooks?: { type?: string; command?: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
}

/** Codex's lifecycle hooks: seshi adds one, on SessionStart, for the notice. */
function hooksPath(host: CaptureHost): string {
  return join(codexDir(host), "hooks.json");
}

function hooksTable(
  config: Record<string, unknown>,
  path: string,
): Record<string, CodexHookGroup[]> {
  const hooks = config.hooks;
  if (hooks === undefined) return {};
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error(`${path} has a 'hooks' that is not an object; fix it, then run again`);
  }
  return hooks as Record<string, CodexHookGroup[]>;
}

const groupsOf = (value: unknown): CodexHookGroup[] => (Array.isArray(value) ? value : []);

function ourHook(own: readonly string[]) {
  return (h: { command?: unknown }) => isSeshiHook(h.command, AGENT, own);
}

/** seshi's lifecycle hooks: the notice when a session starts, and `$session-capture
 * off|on|status|share|unshare`, with how many seconds Codex gives each. Every other prompt
 * returns at once; a share waits on the server, for the session and each subagent's. */
const LIFECYCLE: readonly { event: string; matcher?: string; timeout: number }[] = [
  { event: "SessionStart", matcher: "startup|resume", timeout: 5 },
  { event: "UserPromptSubmit", timeout: 20 },
];

/** `hooks.json` with seshi's lifecycle hooks in it, as install writes it: read, never written. */
function noticeConfig(context: InstallContext): { path: string; config: Record<string, unknown> } {
  const path = hooksPath(context);
  const config = readJsonConfig(path);
  const table = hooksTable(config, path);
  const commands = installedCommandLines(context, skillsDir(context));
  for (const { event, matcher, timeout } of LIFECYCLE) {
    const command = `${commandLine(context.command)} hook ${AGENT} ${event}`;
    const matchers = new Set<string | undefined>();
    // Rewrite seshi's hook in place; drop a duplicate under the same matcher.
    const groups = groupsOf(table[event]).flatMap((group) => {
      if (!Array.isArray(group.hooks)) return [group];
      const hooks = group.hooks.filter((hook) => {
        if (!ourHook(commands)(hook)) return true;
        if (matchers.has(group.matcher)) return false;
        Object.assign(hook, { command, timeout });
        matchers.add(group.matcher);
        return true;
      });
      return hooks.length > 0 || group.hooks.length === 0 ? [{ ...group, hooks }] : [];
    });
    if (matchers.size === 0)
      groups.push({
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: "command", command, timeout }],
      });
    table[event] = groups;
  }
  return { path, config: { ...config, hooks: table } };
}

/** `config.toml` with `notify` pointing at seshi, keeping the program that was there: read,
 * never written. */
function notifyConfig(context: InstallContext): { path: string; text: string; notes: string[] } {
  const path = configPath(context);
  const { text, notify } = readNotify(path);
  const commands = installedCommandLines(context, skillsDir(context));
  const notes: string[] = [];
  let chain: string[] = [];
  if (isSeshiNotify(notify, context.command, commands)) {
    chain = unwrapNestedSeshiNotify(notify, context.command, commands);
  } else if (Array.isArray(notify) && notify.every((w) => typeof w === "string")) {
    chain = notify as string[];
    if (chain.length > 0) {
      notes.push("Codex's existing notify program still runs after seshi's hook");
    }
  } else if (notify !== undefined) {
    throw new Error(`${path}: notify is not a list of words; fix it, then run again`);
  }
  const value = [...context.command, ...HOOK_WORDS, ...(chain.length > 0 ? ["--", ...chain] : [])];
  return { path, text: withNotify(text, value), notes };
}

/** The change uninstall makes to `hooks.json`, worked out without making it. */
function planNotice(context: InstallContext): FileChange[] {
  const path = hooksPath(context);
  if (!existsSync(path)) return [];
  const config = readJsonConfig(path);
  const table = hooksTable(config, path);
  const commands = installedCommandLines(context, skillsDir(context));
  let touched = false;
  for (const { event } of LIFECYCLE) {
    const kept: CodexHookGroup[] = [];
    let ours = false;
    for (const group of groupsOf(table[event])) {
      const hooks = (group.hooks ?? []).filter((h) => !ourHook(commands)(h));
      if (hooks.length !== (group.hooks ?? []).length) ours = true;
      if (hooks.length > 0 || group.hooks === undefined) kept.push({ ...group, hooks });
    }
    if (!ours) continue;
    touched = true;
    if (kept.length > 0) table[event] = kept;
    else delete table[event];
  }
  if (!touched) return [];
  const { hooks: _hooks, ...rest } = config;
  const next = Object.keys(table).length > 0 ? { ...rest, hooks: table } : rest;
  return [Object.keys(next).length === 0 ? { path } : { path, text: jsonText(next) }];
}

function hasNotice(context: InstallContext): boolean {
  const path = hooksPath(context);
  if (!existsSync(path)) return false;
  const table = hooksTable(readJsonConfig(path), path);
  const commands = installedCommandLines(context, skillsDir(context));
  return LIFECYCLE.every(({ event }) =>
    groupsOf(table[event]).some((g) => (g.hooks ?? []).some(ourHook(commands))),
  );
}

export const codexInstaller: Installer = {
  legacyPrograms(context) {
    const known = installedCommandLines(context, skillsDir(context));
    const path = hooksPath(context);
    const table = hooksTable(readJsonConfig(path), path);
    const { notify } = readNotify(configPath(context));
    const candidates: string[] = [];
    let words: string[] =
      Array.isArray(notify) && notify.every((w) => typeof w === "string") ? notify : [];
    const knownDefault = known.some((program) => isSeshiCommand(program, []));
    while (words.length) {
      // Walk nested wrappers; a notify-only install predates the hooks and the skill.
      const recognized = notifyEnd(words, known);
      const at =
        recognized >= 0
          ? recognized - HOOK_WORDS.length
          : words.findIndex(
              (_, i) =>
                i > 0 &&
                HOOK_WORDS.every((w, j) => words[i + j] === w) &&
                (i + HOOK_WORDS.length === words.length || words[i + HOOK_WORDS.length] === "--"),
            );
      if (at < 0) break;
      const program = commandLine(words.slice(0, at));
      candidates.push(program);
      // A restored default notifier owns its downstream chain, including hook-shaped callbacks.
      if (!knownDefault && isSeshiCommand(program, [])) break;
      words = words.slice(at + HOOK_WORDS.length + 1);
    }
    const legacy = legacyHookPrograms(
      AGENT,
      LIFECYCLE.map(({ event }) => event),
      (event) => groupsOf(table[event]).flatMap((g) => (g.hooks ?? []).map((h) => h.command)),
      (p) => candidates.includes(p),
      known,
    );
    const identified = [...known, ...legacy.programs];
    const outer = candidates[0];
    // Naming a previously unknown outer wrapper identifies that wrapper only.
    const before = context.recorded ? [commandLine(context.recorded)] : known;
    const unknownNotifier = outer !== undefined && !isSeshiCommand(outer, before);
    for (const program of candidates) {
      if (
        unknownNotifier &&
        !isSeshiCommand(program, known) &&
        !legacy.possibleReplacements.includes(program)
      )
        legacy.possibleReplacements.push(program);
      if (!isSeshiCommand(program, identified) && !legacy.unresolved.includes(program))
        legacy.unresolved.push(program);
    }
    return { ...legacy, nested: candidates.slice(1) };
  },

  detect: (host) => existsSync(codexDir(host)),

  async install(context: InstallContext): Promise<InstallReport> {
    const notify = notifyConfig(context);
    const notice = noticeConfig(context);
    const notified = writeChangedFile(notify.path, notify.text);
    const noticed = writeJsonConfig(notice.path, notice.config);
    const skill = installSkill(skillsDir(context), context.command);
    return {
      changed: [
        ...(notified ? [notify.path] : []),
        ...(noticed ? [notice.path] : []),
        ...skill.changed,
      ],
      notes: [...notify.notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const notify = notifyConfig(context);
    const notice = noticeConfig(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedText(notify.path, notify.text, "notify runs seshi's hook after every turn"),
        plannedJson(notice.path, notice.config, "seshi's session-start and prompt hooks"),
        ...skill.files,
      ],
      notes: [...notify.notes, ...skill.notes],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    const path = configPath(context);
    // Work out every change, then remove the skill, then write: a config seshi cannot handle fails
    // the uninstall with nothing changed, and a skill seshi cannot remove (a read-only store only
    // adds a note) fails it with notify and the hooks in place.
    const changes: FileChange[] = [];
    const notes: string[] = [];
    const commands = installedCommandLines(context, skillsDir(context));
    const current = existsSync(path) ? readNotify(path) : undefined;
    if (current && isSeshiNotify(current.notify, context.command, commands)) {
      const chain = unwrapNestedSeshiNotify(current.notify, context.command, commands);
      changes.push({ path, text: withNotify(current.text, chain.length > 0 ? chain : null) });
      if (chain.length > 0) notes.push("Codex's original notify program is restored");
      if (isSeshiNotify(chain))
        notes.push(
          "The restored notifier still runs seshi capture. To remove it, run seshi capture uninstall codex --command seshi.",
        );
    }
    changes.push(...planNotice(context));
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return {
      changed: [...changes.map((c) => c.path), ...skill.changed],
      notes: [...notes, ...skill.notes],
    };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = configPath(context);
    const present = existsSync(path);
    const commands = installedCommandLines(context, skillsDir(context));
    const ours = present && isSeshiNotify(readNotify(path).notify, context.command, commands);
    const skill = skillStatus(skillsDir(context));
    const notice = hasNotice(context);
    return {
      installed: ours,
      files: [
        { path, present, ours },
        { path: hooksPath(context), present: existsSync(hooksPath(context)), ours: notice },
        skill.file,
      ],
      notes: [
        ...(ours && !notice
          ? [
              "the session-start notice or the $session-capture hook is missing: run seshi capture install codex",
            ]
          : []),
        ...skill.notes,
      ],
    };
  },
};

export const CODEX_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: CODEX_HOOKS,
  sweep: [
    {
      root: "~/.codex/sessions",
      resolve: (host) => join(codexDir(host), "sessions"),
      depths: [4],
      match: (relative) => /^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(relative),
    },
  ],
  identify: identifyRollout,
  folders: rolloutFolders,
  locate: locateRollout,
  installer: codexInstaller,
  redactToolCalls: redactCodexToolCalls,
};
