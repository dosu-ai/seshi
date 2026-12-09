import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { PlannedFile } from "./capture";

export function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export function writeFileAtomic(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  let keep = mode;
  if (keep === undefined) {
    try {
      keep = statSync(path).mode & 0o777;
    } catch {
      keep = 0o644;
    }
  }
  const temp = `${path}.seshi-${process.pid}-${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(temp, text, { mode: keep });
    if (process.platform !== "win32") chmodSync(temp, keep);
    renameSync(temp, path);
  } catch (error) {
    // No temporary file left behind for each try: the error is what the caller needs.
    try {
      rmSync(temp, { force: true });
    } catch {}
    throw error;
  }
}

export function readJsonConfig(path: string): Record<string, unknown> {
  const text = readTextFile(path);
  if (text === undefined || text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `${path} is not valid JSON (${(err as Error).message}); fix it or move it aside, then run again`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} does not hold a JSON object; fix it or move it aside, then run again`);
  }
  return parsed as Record<string, unknown>;
}

/** `value` as seshi writes a JSON config: two-space indented, ending in a newline. */
export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Write `text` to `path` unless the file already holds it, so a file that would not change keeps
 * its inode and modification time. Returns whether it wrote. */
export function writeChangedFile(path: string, text: string): boolean {
  if (readTextFile(path) === text) return false;
  writeFileAtomic(path, text);
  return true;
}

/** Write `value` as JSON to `path`, unless the file already holds exactly that. Returns whether it
 * wrote. */
export function writeJsonConfig(path: string, value: unknown): boolean {
  return writeChangedFile(path, jsonText(value));
}

/** A file to write (`text`) or, without `text`, to remove: what an uninstall works out before it
 * changes anything, so a file it cannot handle stops it with nothing changed. */
export interface FileChange {
  path: string;
  text?: string;
}

/** Every write, then every removal: a write that fails leaves the files a config still points at
 * (a saved status line) in place. */
export function applyFileChanges(changes: readonly FileChange[]): void {
  for (const { path, text } of changes) if (text !== undefined) writeFileAtomic(path, text);
  for (const { path, text } of changes) if (text === undefined) rmSync(path, { force: true });
}

/** How writing `text` to `path` would change it, read without writing. */
export function plannedText(path: string, text: string, summary: string): PlannedFile {
  const existing = readTextFile(path);
  const action = existing === undefined ? "create" : existing === text ? "unchanged" : "modify";
  return { path, action, summary };
}

/** `plannedText` for what `writeJsonConfig` would write. */
export function plannedJson(path: string, value: unknown, summary: string): PlannedFile {
  return plannedText(path, jsonText(value), summary);
}

/** Removing `path`: nothing to plan when it is not there. */
export function plannedRemoval(path: string, summary: string): PlannedFile[] {
  return existsSync(path) ? [{ path, action: "remove", summary }] : [];
}

/** `words` as one command line that sh (Git Bash, which runs Claude Code's hooks and Bash tool
 * on Windows), PowerShell's call operator and cmd all split back into the same words (F8.4).
 *
 * A Windows path (`C:\…`, `\\server\…`) is written with forward slashes, which all three take
 * for a program or a file: sh would strip its backslashes unquoted, and quoting a program for
 * PowerShell needs `&` in front. Any other word with a space, a quote, a backslash or another
 * character a shell treats specially is double-quoted, the backslashes before a quote (or the
 * closing one) doubled, which sh and Windows' argument rules both read back as one. */
export function commandLine(words: readonly string[]): string {
  return words.map(commandWord).join(" ");
}

/** Split a command line into words, honouring `"…"` (with `\"`) and `'…'`; quoted and unquoted
 * parts that touch make one word, as in a shell. */
export function commandWords(line: string): string[] {
  return [...line.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+|["'])+/g)].map((word) =>
    [...word[0].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^"']+|["'])/g)]
      .map((m) => m[1]?.replace(/\\(["\\])/g, "$1") ?? m[2] ?? (m[3] as string))
      .join(""),
  );
}

/** `line` as `commandLine` writes it, so programs compare whatever their quoting or spacing. */
export function normalCommandLine(line: string): string {
  return commandLine(commandWords(line));
}

function commandWord(word: string): string {
  const w = /^(?:[A-Za-z]:\\|\\\\)/.test(word) ? word.replace(/\\/g, "/") : word;
  if (/^[\w@%+=:,./-]+$/.test(w)) return w;
  const body = w.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${body}"`;
}

/** Whether `program` runs seshi: one of `known`, a `seshi` binary, or `seshi` through a package runner. */
export function isSeshiCommand(program: string, known: readonly string[]): boolean {
  const normal = normalCommandLine(program);
  if (
    known.some((k) => k === program || normalCommandLine(k) === normal) ||
    /^(?:npx(?: (?:-y|--yes))?|bunx|pnpm exec|npm exec --) seshi$/.test(normal)
  )
    return true;
  const quoted = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)')$/.exec(program);
  const path = quoted?.[1] ?? quoted?.[2] ?? program;
  if (!quoted && !/^[\w@%+=:,./\\-]+$/.test(path)) return false;
  return /^(?:.*[/\\])?seshi(?:\.exe)?$/i.test(path);
}

/** Whether `command` is `<program> hook <agent> <event>` with a program that runs seshi. */
export function isSeshiHook(
  command: unknown,
  agent: string,
  own: string | readonly string[] = [],
): boolean {
  if (typeof command !== "string") return false;
  const match = /^(.+?)\s+hook\s+([\w-]+)\s+[A-Za-z][\w-]*$/.exec(command);
  return (
    match?.[1] !== undefined &&
    match[2] === agent &&
    isSeshiCommand(match[1], typeof own === "string" ? [own] : own)
  );
}

export function isSeshiStatusline(command: unknown, own: string | readonly string[] = []): boolean {
  if (typeof command !== "string") return false;
  const programs = typeof own === "string" ? [own] : own;
  if (programs.some((p) => command === `${p} statusline` || command.startsWith(`${p} statusline `)))
    return true;
  const match = /^(.+?)\s+statusline(?:\s|$)/.exec(command);
  return match?.[1] !== undefined && isSeshiCommand(match[1], programs);
}
