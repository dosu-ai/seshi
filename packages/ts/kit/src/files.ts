import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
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

/** How much of a transcript `readHead` reads by default. */
export const HEAD_BYTES = 64 * 1024;

/** The most `readHead` reads to finish a file's first line. */
export const FIRST_LINE_BYTES = 1024 * 1024;

/** The first `bytes` of a file as text, or more, up to `FIRST_LINE_BYTES`, to finish its first
 * line: a log's opening record (a Codex `session_meta`, a Copilot `session.start`) can be longer
 * than `bytes`, and cut short it does not parse. Empty when it cannot be read. */
export function readHead(path: string, bytes = HEAD_BYTES): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let buffer = Buffer.alloc(bytes);
    let n = readSync(fd, buffer, 0, bytes, 0);
    while (n === buffer.length && buffer.length < FIRST_LINE_BYTES && !buffer.includes(0x0a)) {
      const longer = Buffer.alloc(Math.min(buffer.length * 2, FIRST_LINE_BYTES));
      buffer.copy(longer);
      buffer = longer;
      n += readSync(fd, buffer, n, buffer.length - n, n);
    }
    return buffer.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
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

const COMMAND_WORD = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+|["'])+/g;

/** Split a command line into words, honouring `"…"` (with `\"`) and `'…'`; quoted and unquoted
 * parts that touch make one word, as in a shell. */
export function commandWords(line: string): string[] {
  return [...line.matchAll(COMMAND_WORD)].map((word) =>
    [...word[0].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^"']+|["'])/g)]
      .map((m) => {
        const quoted = m[1];
        if (quoted === undefined) return m[2] ?? (m[3] as string);
        // A conventional UNC path starts with two literal backslashes inside the quotes.
        const start = /^\\\\[^\\]/.test(quoted) ? 2 : 0;
        return quoted.slice(0, start) + quoted.slice(start).replace(/\\(["\\])/g, "$1");
      })
      .join(""),
  );
}

/** Backslashes in whole drive and UNC paths are handled by commandWords and commandLine. */
function hasNonPathEscape(word: string): boolean {
  if (!word.includes("\\")) return false;
  const token = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s'"]+))$/.exec(word);
  const path = token?.[1] ?? token?.[2] ?? token?.[3];
  return !path || !/^(?:[A-Za-z]:\\|\\\\[^\\])/.test(path);
}

/** Return literal arguments only when quotes and separators can be normalized safely. */
function literalCommandWords(line: string): string[] | undefined {
  if (/[\r\n$`!%]/.test(line)) return undefined;
  if (line.includes("\\") && line.match(COMMAND_WORD)?.some(hasNonPathEscape)) return undefined;
  // Quoted wildcard and operator characters are literal; unquoted ones are shell syntax.
  const bare = line.replace(/"[^"]*"|'[^']*'/g, "x");
  if (/[^\w@+=:,./\\ \t-]/.test(bare)) return undefined;
  const words = commandWords(line);
  // Quoting the name in a leading assignment changes how the shell treats it.
  if (/^[A-Za-z_]\w*=/.test(words[0] ?? "") || words.some((word) => /['"]/.test(word)))
    return undefined;
  return words;
}

export function normalCommandLine(line: string): string {
  const words = literalCommandWords(line);
  return words ? commandLine(words) : line;
}

function commandWord(word: string): string {
  const w = /^(?:[A-Za-z]:\\|\\\\)/.test(word) ? word.replace(/\\/g, "/") : word;
  if (/^[\w@%+=:,./-]+$/.test(w)) return w;
  const body = w.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${body}"`;
}

/** Direct seshi executables and their standard package runners. */
function standardSeshiCommand(program: string): boolean {
  const words = literalCommandWords(program);
  if (!words) return false;
  if (words.length === 1) return /^(?:.*[/\\])?seshi(?:\.exe)?$/i.test(words[0] ?? "");
  return /^(?:npx(?: (?:-y|--yes))?|bunx|pnpm exec|npm exec --) seshi$/.test(commandLine(words));
}

/** Whether the program is a known launcher or runs a standard seshi command. */
export function isSeshiCommand(program: string, known: readonly string[]): boolean {
  const normal = normalCommandLine(program);
  if (known.some((k) => normalCommandLine(k) === normal)) return true;
  return standardSeshiCommand(program);
}

/** Whether `command` is `<program> hook <agent> <event>` with a program that runs seshi. */
export function isSeshiHook(
  command: unknown,
  agent: string,
  own: string | readonly string[] = [],
): boolean {
  if (typeof command !== "string") return false;
  const match = /^(.+?)[ \t]+hook[ \t]+([\w-]+)[ \t]+[A-Za-z][\w-]*[ \t]*$/.exec(command);
  return (
    match?.[1] !== undefined &&
    match[2] === agent &&
    isSeshiCommand(match[1], typeof own === "string" ? [own] : own)
  );
}

export function isSeshiStatusline(command: unknown, own: string | readonly string[] = []): boolean {
  if (typeof command !== "string") return false;
  const match = /^(.+?)[ \t]+statusline(?:[ \t]|$)/.exec(command);
  return (
    match?.[1] !== undefined && isSeshiCommand(match[1], typeof own === "string" ? [own] : own)
  );
}
