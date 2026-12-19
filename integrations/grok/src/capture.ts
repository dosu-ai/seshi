/** xAI's grok CLI's capture. grok keeps each session at
 * `$GROK_HOME/sessions/<encoded cwd>/<id>/updates.jsonl` (`~/.grok` by default), runs every hook
 * file in `$GROK_HOME/hooks/` and gives hooks Claude Code's fields. A subagent is a session of its
 * own, under the folder it ran in, and its parent's folder holds `subagents/<id>/`. Loaded by
 * `seshi hook`, so it imports only `@seshi/kit` and `node:` (X3.3). */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
  applyFileChanges,
  attachStatusLine,
  type CaptureAgent,
  type CaptureHost,
  claudeStyleHooks,
  commandLine,
  detachStatusLine,
  eventHooks,
  eventsWithOurs,
  expandTilde,
  type FileChange,
  type HookCapture,
  type HookHandler,
  hookTable,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installedCommandLines,
  installSkill,
  isSeshiHook,
  isSeshiStatusline,
  jsonText,
  legacyHookPrograms,
  legacyStatusLine,
  type OwnHook,
  onPath,
  plannedJson,
  plannedRemoval,
  plannedText,
  planSkill,
  readJsonConfig,
  readTextFile,
  removeSkill,
  type StatusLineTarget,
  savedStatusLine,
  skillStatus,
  statusLineNotes,
  type TranscriptInfo,
  usesStatusLineChain,
  withHookTable,
  withOurHooks,
  withoutOurHooks,
  writeFileAtomic,
  writeJsonConfig,
} from "@seshi/kit";
import { redactGrokToolCalls } from "./tool-calls";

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

/** StopCancelled ends a turn that did not complete (an interrupt, a rejected permission);
 * SessionEnd runs for a subagent too. */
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

/** A resumed subagent can run in a different session from its own ID. */
function resumedIn(folder: string): string | undefined {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(folder, "meta.json"), "utf8"));
    return isObject(meta) && typeof meta.child_session_id === "string"
      ? meta.child_session_id
      : undefined;
  } catch {
    return undefined;
  }
}

/** The sessions in a group folder, or none when it can't be read. */
function sessionsIn(group: string): string[] {
  try {
    return readdirSync(group, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

type Parents = Map<string, { parent: string; group: string; resumed: boolean }[]>;

/** A parent can record its child before the child has a summary, including
 * a resumed child or one filed in a different working directory's group. */
function indexParents(root: string, singleGroup?: string) {
  const parents: Parents = new Map();
  const stamps = new Map<string, string | undefined>();
  const track = (path: string) => {
    stamps.set(path, stamp(path));
    return path;
  };
  if (!singleGroup) track(root);
  for (const group of singleGroup ? [singleGroup] : sessionsIn(root)) {
    // Keep a manual export's index limited to recognizable session groups.
    if (
      !singleGroup &&
      basename(root) !== "sessions" &&
      groupFolder(join(root, group)) === undefined
    )
      continue;
    const folder = track(join(root, group));
    for (const parent of sessionsIn(folder)) {
      if (!ID.test(parent)) continue;
      const children = track(join(folder, parent, "subagents"));
      const add = (id: string, resumed: boolean) => {
        if (id === parent) return;
        const matches = parents.get(id) ?? [];
        matches.push({ parent, group, resumed });
        parents.set(id, matches);
      };
      for (const child of sessionsIn(children)) {
        add(child, false);
        track(join(children, child, "meta.json"));
        const resumed = resumedIn(join(children, child));
        if (resumed && resumed !== child) add(resumed, true);
      }
    }
  }
  return { parents, stamps, checked: false };
}

// A new subagent directory or rewritten resume metadata can appear while
// another session is being uploaded. Reuse only an unchanged directory tree.
function stamp(path: string) {
  try {
    const s = statSync(path, { throwIfNoEntry: false });
    return s && `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`;
  } catch {
    // A folder that can't be read, a symlink loop, a file in a folder's place: missing.
    return undefined;
  }
}
type ParentIndex = ReturnType<typeof indexParents>;
type ParentIndexes = Map<string, ParentIndex>;
function changed(index: ParentIndex) {
  if (index.checked) return false;
  for (const [path, was] of index.stamps) {
    if (was === undefined ? existsSync(path) : stamp(path) !== was) return true;
  }
  return false;
}

/** Whether `session`'s summary says it is not a subagent; one without a summary yet may be. */
function ordinary(session: string): boolean {
  try {
    const summary: unknown = JSON.parse(readFileSync(join(session, "summary.json"), "utf8"));
    return isObject(summary) && summary.session_kind !== "subagent";
  } catch {
    return false;
  }
}

/** The session whose folder holds `subagents/<id>/`, looked for beside `id`, then, unless `id`'s
 * summary says it is not a subagent, in every group and in resumed subagents' records. */
export function parentOf(log: string, id: string, indexes?: ParentIndexes): string | undefined {
  if (!ID.test(id) || id === "." || id === "..") return undefined;
  const folder = dirname(dirname(log));
  const beside = sessionsIn(folder).find(
    (parent) =>
      parent !== id && ID.test(parent) && existsSync(join(folder, parent, "subagents", id)),
  );
  if (beside || ordinary(join(folder, id))) return beside;
  const root = dirname(folder);
  const grouped = basename(root) === "sessions" || groupFolder(folder) !== undefined;
  const key = grouped ? `root:${root}` : `group:${folder}`;
  let index = indexes?.get(key);
  if (!index || changed(index)) {
    index = indexParents(root, grouped ? undefined : basename(folder));
    indexes?.set(key, index);
  }
  if (indexes && !index.checked) {
    index.checked = true;
    const current = index;
    queueMicrotask(() => {
      current.checked = false;
    });
  }
  const matches = index.parents.get(id);
  if (!matches) return undefined;
  for (const resumed of [false, true]) {
    const same = matches.find((m) => m.resumed === resumed && m.group === basename(folder));
    const found = same ?? matches.find((m) => m.resumed === resumed);
    if (found) return found.parent;
  }
  return undefined;
}

function withLogAndParent(
  capture: HookCapture,
  host: CaptureHost,
  indexes: ParentIndexes,
): HookCapture {
  const log = capture.transcript_path ?? locateGrokLog(capture.session_id, host);
  if (!log) return capture;
  const parent = capture.parent_session_id ?? parentOf(log, capture.session_id, indexes);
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
    const indexes: ParentIndexes = new Map();
    return { ...result, captures: result.captures.map((c) => withLogAndParent(c, host, indexes)) };
  },
}));

/** The folder a session ran in, from its group's name (the folder, URL-encoded) or, for a name
 * too long for that, the `.cwd` file grok writes in the group. */
export function groupFolder(group: string): string | undefined {
  try {
    const written = readFileSync(join(group, ".cwd"), "utf8").trim();
    if (written) return written;
  } catch {}
  // `/work/app` is `%2Fwork%2Fapp`, `C:\\work\\app` `C%3A%5Cwork%5Capp`: an absolute path once decoded.
  const name = basename(group);
  if (!name.includes("%")) return undefined;
  try {
    const folder = decodeURIComponent(name);
    return posix.isAbsolute(folder) || win32.isAbsolute(folder) ? folder : undefined;
  } catch {
    return undefined;
  }
}

/** The session and time the first update names, read from the start of its line: a first prompt
 * longer than the head read leaves the line cut short. grok writes both before the update. */
function firstUpdate(head: string): { session?: unknown; micros?: unknown } {
  const line = head.split("\n").find((l) => l.trim() !== "") ?? "";
  try {
    const row: unknown = JSON.parse(line);
    if (!isObject(row) || !isObject(row.params)) return {};
    return { session: row.params.sessionId, micros: row.timestamp_us };
  } catch {
    if (!line.trimStart().startsWith("{")) return {};
    const session = /"sessionId":\s*"([^"\\]*)"/.exec(line);
    const micros = /"timestamp_us":\s*(\d+)/.exec(line);
    return { session: session?.[1], micros: micros ? Number(micros[1]) : undefined };
  }
}

/** Which session a grok log is: its folder's name, which its first update names too. */
export function identifyGrokLog(
  path: string,
  head: string,
  indexes?: ParentIndexes,
): TranscriptInfo | null {
  if (basename(path) !== "updates.jsonl") return null;
  const id = basename(dirname(path));
  const { session, micros } = firstUpdate(head);
  if (session !== id) return null;
  const cwd = groupFolder(dirname(dirname(path)));
  const parent = parentOf(path, id, indexes);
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

/** seshi's hook file, one of grok's. */
export function hookFilePath(host: CaptureHost): string {
  return join(grokHome(host), "hooks", "seshi.json");
}

function skillsDir(host: CaptureHost): string {
  return join(grokHome(host), "skills");
}

const HOOK_FILE = "grok's hooks/seshi.json";

/** seshi's hook, under any command line seshi was installed with. */
const ourHook =
  (own: readonly string[]): OwnHook =>
  (hook) =>
    isObject(hook) && isSeshiHook(hook.command, AGENT, own);

/** `table` without seshi's hooks on events it no longer hooks. */
function withoutStale(table: Record<string, unknown>, ours: OwnHook): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(table).flatMap(([event, groups]) =>
      GROK_EVENTS.includes(event)
        ? [[event, groups]]
        : Object.entries(withoutOurHooks({ [event]: groups }, ours).table),
    ),
  );
}

/** The hook file with seshi's hooks in it: moved in place or added after anyone else's, and gone
 * from events seshi no longer hooks. */
function hookFile(
  config: Record<string, unknown>,
  context: InstallContext,
): Record<string, unknown> {
  const own = commandLine(context.command);
  const ours = ourHook(installedCommandLines(context, skillsDir(context)));
  const hooks = withOurHooks(
    withoutStale(hookTable(config, HOOK_FILE), ours),
    GROK_EVENTS,
    ours,
    (event, found) => {
      const command = `${own} hook ${AGENT} ${event}`;
      return found ? { ...found, command } : { type: "command", command, timeout: 30 };
    },
    HOOK_FILE,
  );
  return { ...config, hooks };
}

function ourEvents(config: Record<string, unknown>, context: InstallContext): string[] {
  const hooks = config.hooks;
  return isObject(hooks)
    ? eventsWithOurs(
        hooks,
        GROK_EVENTS,
        ourHook(installedCommandLines(context, skillsDir(context))),
      )
    : [];
}

/** grok's own config, whose `[ui.status_line]` takes Claude Code's fields (`type`, `command`,
 * `padding`) and gets its payload. seshi changes only that table. */
export function configPath(host: CaptureHost): string {
  return join(grokHome(host), "config.toml");
}

function statusTarget(host: CaptureHost): StatusLineTarget {
  return {
    label: "grok",
    chain: join(grokHome(host), "seshi-statusline.json"),
    args: ["--agent", AGENT],
  };
}

type Table = Record<string, unknown>;

/** The multi-line string still open after `line` (`"""` or `'''`), given the one open before it.
 * Quotes in a comment, a one-line string or an escape open nothing. */
function openAfter(line: string, before: string | undefined): string | undefined {
  let open = before;
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (open) {
      if (open === '"""' && c === "\\") i += 2;
      else if (line.startsWith(open, i)) {
        // Up to two quotes before the closing three are the string's own.
        i += 3;
        while (i < line.length && line[i] === open[0]) i++;
        open = undefined;
      } else i++;
    } else if (c === "#") break;
    else if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      open = line.slice(i, i + 3);
      i += 3;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < line.length && line[i] !== c) i += c === '"' && line[i] === "\\" ? 2 : 1;
      i++;
    } else i++;
  }
  return open;
}

/** The lines of `text` that start outside a multi-line string, each with where it starts: a line
 * inside one (`[build]` in a `'''` command) is the string's, not a table. */
function tomlLines(text: string): { at: number; line: string }[] {
  const out: { at: number; line: string }[] = [];
  let open: string | undefined;
  let at = 0;
  for (const line of text.split("\n")) {
    if (open === undefined) out.push({ at, line });
    open = openAfter(line, open);
    at += line.length + 1;
  }
  return out;
}

const STATUS_LINE_HEADER = /^[ \t]*\[[ \t]*ui[ \t]*\.[ \t]*status_line[ \t]*\][ \t]*(#.*)?\r?$/;

/** The `[ui.status_line]` table in `text`: from its header to its last setting, with the comment
 * lines between. Comments and blank lines after that (`# MCP servers` over `[mcp.x]`) are the next
 * table's, unless it has no setting. */
function statusLineBlock(text: string): { start: number; end: number; notes: string[] } | null {
  const lines = tomlLines(text);
  const i = lines.findIndex(({ line }) => STATUS_LINE_HEADER.test(line));
  const header = lines[i];
  if (!header) return null;
  const rest = lines.slice(i + 1);
  const n = rest.findIndex(({ line }) => /^[ \t]*\[/.test(line));
  const body = n < 0 ? rest : rest.slice(0, n);
  const setting = body.findLastIndex(({ line }) => !/^[ \t]*(#.*)?\r?$/.test(line));
  // A table with no settings holds the comments right under its header.
  const comments = body.findIndex(({ line }) => !/^[ \t]*#/.test(line));
  const last = setting >= 0 ? setting : (comments < 0 ? body.length : comments) - 1;
  return {
    start: header.at,
    end: rest[last + 1]?.at ?? text.length,
    notes: body
      .slice(0, last + 1)
      .map(({ line }) => line.replace(/\r$/, ""))
      .filter((line) => /^[ \t]*#/.test(line)),
  };
}

/** A TOML value for one of the table's settings: a string, a number, a boolean or a list of
 * strings, which is all grok reads there. */
function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
  }
  throw new Error(
    `grok's [ui.status_line] holds a value seshi cannot write: ${JSON.stringify(value)}`,
  );
}

function parsedStatusLine(text: string, path: string): Table | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (err) {
    throw new Error(
      `${path} is not valid TOML (${(err as Error).message}); fix it, then run again`,
    );
  }
  const ui = isObject(parsed) ? parsed.ui : undefined;
  const line = isObject(ui) ? ui.status_line : undefined;
  return isObject(line) ? line : undefined;
}

/** `text` with `[ui.status_line]` set to `table` (removed when undefined), checked by parsing it
 * back; the rest of the file is left as written. A table that goes keeps the comments in it under
 * its header, as an empty table, which grok reads as off. */
export function withStatusLine(text: string, path: string, table: Table | undefined): string {
  const block = statusLineBlock(text);
  if (!block && parsedStatusLine(text, path) !== undefined) {
    throw new Error(
      `${path} sets ui.status_line outside a [ui.status_line] table; edit it by hand`,
    );
  }
  // Comments inside a table seshi rewrites stay, under its header. A file written with CRLF
  // (on Windows) stays so; one that mixes endings gets its last line's, near where seshi writes.
  const notes = block?.notes ?? [];
  const eol = /\r\n[^\n]*$/.test(text) ? "\r\n" : "\n";
  const settings = Object.entries(table ?? {}).map(
    ([key, value]) => `${key} = ${tomlValue(value)}`,
  );
  const expected = table ?? (notes.length > 0 ? {} : undefined);
  const written = expected ? `${["[ui.status_line]", ...notes, ...settings].join(eol)}${eol}` : "";
  let next: string;
  if (block) {
    let head = text.slice(0, block.start);
    let tail = text.slice(block.end);
    // A table that goes takes one blank line beside it with it: the one install put before a
    // table it added at the end, or the one after it.
    if (!written && (head === "" || /\r?\n\r?\n$/.test(head))) {
      if (tail === "") head = head.replace(/\r?\n$/, "");
      else tail = tail.replace(/^[ \t]*\r?\n/, "");
    }
    next = head + written + tail;
  } else if (!table) next = text;
  else {
    // After one blank line, which uninstall takes away again.
    next = `${text}${text === "" ? "" : text.endsWith("\n") ? eol : eol + eol}${written}`;
  }
  if (JSON.stringify(parsedStatusLine(next, path)) !== JSON.stringify(expected)) {
    throw new Error(`could not edit [ui.status_line] in ${path} safely; edit it by hand`);
  }
  return next;
}

/** Whether grok shows no row for `line`: its `type` is `disabled` (the default) or a spelling of it. */
const isOff = (line: Table) => /^(disabled|off|none|hidden)$/.test(String(line.type ?? "disabled"));

/** grok's status line as the kit's helpers take it: absent when off. */
function statusSettings(path: string): {
  text: string;
  settings: Record<string, unknown>;
  /** A row that is off, as written. */
  off?: Table;
} {
  const text = readTextFile(path) ?? "";
  const line = parsedStatusLine(text, path);
  if (!line) return { text, settings: {} };
  return isOff(line) ? { text, settings: {}, off: line } : { text, settings: { statusLine: line } };
}

/** grok's status line, or why seshi can't read it: grok runs on with a config.toml it can't read,
 * so the hooks still count, and only the status line goes unchecked. */
function readStatus(path: string): { settings: Record<string, unknown>; problem?: string } {
  try {
    return { settings: statusSettings(path).settings };
  } catch (err) {
    return {
      settings: {},
      problem: `${(err as Error).message}; seshi's status line is not checked`,
    };
  }
}

/** Settings of seshi's line it did not put there, kept on a disabled row when it goes and no row
 * that was off is kept to put back: `padding = 0`, grok's default, is seshi's. */
function leftOver(line: Table): Table | undefined {
  const { type: _type, command: _command, padding, ...rest } = line;
  const kept = padding === 0 || padding === undefined ? rest : { ...rest, padding };
  return Object.keys(kept).length > 0 ? { type: "disabled", ...kept } : undefined;
}

const isBuiltin = (settings: Record<string, unknown>) =>
  isObject(settings.statusLine) && settings.statusLine.type === "builtin";

const BUILTIN_NOTE =
  "grok's status line is its built-in row, which seshi leaves as it is: set [ui.status_line] type = \"command\" in grok's config.toml, then run seshi capture install grok to show Session Capture";

/** The config with seshi's status line in it (`next`, when that changes it), and someone else's
 * line to keep beside it: one seshi's runs first, or a row that was off (`off`), which only
 * uninstall reads. A kept line left by an earlier install goes (`retireChain`) unless seshi's row
 * is still there to take it back from. A config seshi can't edit leaves only a note, so the hooks
 * and the skill still install. */
function statusLineConfig(context: InstallContext): {
  path: string;
  target: StatusLineTarget;
  next?: string;
  chain?: Record<string, unknown>;
  off?: boolean;
  retireChain?: boolean;
  notes: string[];
} {
  const path = configPath(context);
  const target = statusTarget(context);
  try {
    const { text, settings, off } = statusSettings(path);
    if (isBuiltin(settings)) return { path, target, notes: [BUILTIN_NOTE] };
    const former = installedCommandLines(context, skillsDir(context));
    const lines = [commandLine(context.command), ...former];
    const before = (settings.statusLine ?? off) as Table | undefined;
    const reinstall =
      before !== undefined &&
      (isSeshiStatusline(before.command, lines) || usesStatusLineChain(before.command, target));
    const attached = attachStatusLine(settings, context.command, target, former);
    // A row that was off keeps its other settings, its padding too, on seshi's.
    const { type: _type, command: _command, ...rest } = off ?? {};
    const line = {
      ...rest,
      ...(settings.statusLine as Table),
      ...(rest.padding !== undefined ? { padding: rest.padding } : {}),
    };
    const next = withStatusLine(text, path, line);
    // grok runs no command on a row that is off, so seshi's doesn't either; uninstall puts it back.
    const kept = off && !isSeshiStatusline(off.command, lines) ? { statusLine: off } : undefined;
    const retireChain =
      !reinstall && !kept && !attached.chain && savedStatusLine(target.chain) !== undefined;
    return {
      path,
      target,
      ...(next !== text ? { next } : {}),
      ...attached,
      ...(kept ? { chain: kept, off: true } : {}),
      ...(retireChain ? { retireChain } : {}),
    };
  } catch (err) {
    return { path, target, notes: [`${(err as Error).message}; seshi's status line is not added`] };
  }
}

/** Uninstall's changes to grok's status line: seshi's line out of config.toml, and the line it
 * kept put back. Throws when config.toml can't be read or the line can't be written back. */
function statusLineRemoval(context: InstallContext, former: readonly string[]): FileChange[] {
  const toml = configPath(context);
  if (!existsSync(toml)) return [];
  const { text, settings } = statusSettings(toml);
  const target = statusTarget(context);
  const ours = settings.statusLine as Table | undefined;
  const saved = savedStatusLine(target.chain);
  const status = detachStatusLine(settings, target, context.command, former);
  const changes: FileChange[] = [];
  if (status.touched) {
    // A row that was off, kept by install, with what was added to seshi's since.
    const off = saved && !usesStatusLineChain(ours?.command, target) && isOff(saved);
    const { type: _type, ...added } = (ours && leftOver(ours)) ?? {};
    const restored =
      (settings.statusLine as Table | undefined) ??
      (off ? { ...saved, ...added } : ours && leftOver(ours));
    let next: string;
    try {
      next = withStatusLine(text, toml, restored);
    } catch (err) {
      // What was added can't be written back: the kept row alone.
      if (!off) throw err;
      next = withStatusLine(text, toml, saved);
    }
    // A config.toml that held only seshi's line goes with it.
    changes.push(next.trim() === "" ? { path: toml } : { path: toml, text: next });
  }
  return [...changes, ...status.remove.map((file) => ({ path: file }))];
}

/** The changes uninstall makes, worked out without making them, and what it leaves. */
function planUninstall(context: InstallContext): { changes: FileChange[]; notes: string[] } {
  const changes: FileChange[] = [];
  const notes: string[] = [];
  const former = installedCommandLines(context, skillsDir(context));
  const path = hookFilePath(context);
  const config = existsSync(path) ? readJsonConfig(path) : {};
  // Every event, those grok no longer hooks included; a `hooks` that is no table stays as it is.
  const hooks = config.hooks;
  if (isObject(hooks)) {
    const { table, touched } = withoutOurHooks(hooks, ourHook(former));
    const left = withHookTable(config, table);
    // Removed when nothing but seshi's was in it.
    if (touched)
      changes.push(Object.keys(left).length > 0 ? { path, text: jsonText(left) } : { path });
  }
  try {
    changes.push(...statusLineRemoval(context, former));
  } catch (err) {
    // The hooks still go; the status line, and the one seshi kept, wait for a config it can edit.
    const chain = statusTarget(context).chain;
    const kept = existsSync(chain) ? `, and yours stays in ${chain}` : "";
    notes.push(`${(err as Error).message}; seshi's status line is left in it${kept}`);
  }
  return { changes, notes };
}

export const grokInstaller: Installer = {
  legacyPrograms(context) {
    // A table it can't read names no program; uninstall leaves that file as it is.
    const hooks = readJsonConfig(hookFilePath(context)).hooks;
    const table = isObject(hooks) ? hooks : {};
    return legacyHookPrograms(
      AGENT,
      GROK_EVENTS,
      (event) =>
        eventHooks(table, event).map((hook) => (isObject(hook) ? hook.command : undefined)),
      legacyStatusLine(readStatus(configPath(context)).settings, statusTarget(context)),
      installedCommandLines(context, skillsDir(context)),
    );
  },

  detect: (host) => existsSync(grokHome(host)) || onPath(host, "grok"),

  async install(context: InstallContext): Promise<InstallReport> {
    const hooks = hookFilePath(context);
    const status = statusLineConfig(context);
    const hooked = writeJsonConfig(hooks, hookFile(readJsonConfig(hooks), context));
    const skill = installSkill(skillsDir(context), context.command);
    const chained =
      status.chain !== undefined && writeJsonConfig(status.target.chain, status.chain);
    if (status.retireChain) applyFileChanges([{ path: status.target.chain }]);
    if (status.next !== undefined) writeFileAtomic(status.path, status.next);
    return {
      changed: [
        ...(hooked ? [hooks] : []),
        ...(status.next !== undefined ? [status.path] : []),
        ...(chained || status.retireChain ? [status.target.chain] : []),
        ...skill.changed,
      ],
      notes: [...status.notes, ...skill.notes],
    };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const status = statusLineConfig(context);
    const skill = planSkill(skillsDir(context), context.command);
    return {
      files: [
        plannedJson(
          hookFilePath(context),
          hookFile(readJsonConfig(hookFilePath(context)), context),
          "seshi's hooks",
        ),
        ...(status.next !== undefined
          ? [plannedText(status.path, status.next, "seshi's status line")]
          : []),
        ...(status.chain
          ? [
              plannedJson(
                status.target.chain,
                status.chain,
                status.off
                  ? "your status line that was off, which uninstall puts back"
                  : "your status line, which seshi's runs first",
              ),
            ]
          : []),
        ...(status.retireChain
          ? plannedRemoval(status.target.chain, "obsolete status-line backup")
          : []),
        ...skill.files,
      ],
      notes: [...status.notes, ...skill.notes],
    };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    const { changes, notes } = planUninstall(context);
    const skill = removeSkill(skillsDir(context));
    applyFileChanges(changes);
    return {
      changed: [...changes.map((c) => c.path), ...skill.changed],
      notes: [...notes, ...skill.notes],
    };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const path = hookFilePath(context);
    const present = existsSync(path);
    const ours = present ? ourEvents(readJsonConfig(path), context) : [];
    const missing = GROK_EVENTS.filter((event) => !ours.includes(event));
    const skill = skillStatus(skillsDir(context));
    const { settings, problem } = readStatus(configPath(context));
    return {
      installed: present && missing.length === 0,
      files: [{ path, present, ours: ours.length > 0 }, skill.file],
      notes: [
        ...(ours.length > 0 && missing.length > 0
          ? [`hooks missing for ${missing.join(", ")}: run seshi capture install ${AGENT}`]
          : []),
        ...(problem
          ? [problem]
          : isBuiltin(settings)
            ? [BUILTIN_NOTE]
            : statusLineNotes(
                settings,
                statusTarget(context),
                AGENT,
                context.command,
                installedCommandLines(context, skillsDir(context)),
              )),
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
  identifyBatch() {
    const indexes: ParentIndexes = new Map();
    return (path, head) => identifyGrokLog(path, head, indexes);
  },
  locate: locateGrokLog,
  installer: grokInstaller,
  redactToolCalls: redactGrokToolCalls,
};
