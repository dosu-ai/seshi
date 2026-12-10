/** A git config file read without running git, the way git reads it: comments, quotes, escapes
 * and continued lines. Includes are not followed: git never writes the settings seshi reads into
 * an included file. */

/** One setting: its section and key lowercased, as git compares them, and its subsection
 * (`origin` in `[remote "origin"]`, lowercased in the older `[remote.origin]`). `value` is
 * undefined for a key with no `=`, which git reads as true. */
export interface GitConfigEntry {
  section: string;
  subsection?: string;
  key: string;
  value?: string;
}

const HEADER = /\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:[^"\\\n]|\\[^\n])*)")?\]/y;
const KEY = /([A-Za-z][A-Za-z0-9-]*)[ \t]*(=|\n|$)/y;
const ESCAPES: Record<string, string> = { t: "\t", b: "\b", n: "\n", "\\": "\\", '"': '"' };
/** A run of a value's plain text: no quote, escape or comment; in quotes, `#` and `;` are plain. */
const RUN = /[^"\\#;\n]+/y;
const QUOTED_RUN = /[^"\\\n]+/y;
const LEADING_SPACES = /^[ \t\v\f\r]+/;

const isSpace = (c: string | undefined) =>
  c === " " || c === "\t" || c === "\r" || c === "\v" || c === "\f";

/** The settings of a git config file, in order. Skipped: a line git would refuse (git refuses the
 * whole file), and a setting outside a section. */
export function gitConfig(configText: string): GitConfigEntry[] {
  const text = configText.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const entries: GitConfigEntry[] = [];
  let section: string | undefined;
  let subsection: string | undefined;
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\n" || isSpace(c)) {
      i++;
      continue;
    }
    if (c === "[") {
      HEADER.lastIndex = i;
      const header = HEADER.exec(text);
      // git's name for it: `remote.origin` for `[remote "origin"]` and `[remote.Origin]` alike.
      const name = header?.[1]?.toLowerCase();
      const quoted = header?.[2]?.replace(/\\(.)/g, "$1");
      const full = name === undefined || quoted === undefined ? name : `${name}.${quoted}`;
      const dot = full?.indexOf(".") ?? -1;
      section = dot < 0 ? full : full?.slice(0, dot);
      subsection = dot < 0 ? undefined : full?.slice(dot + 1);
      if (header) {
        i = HEADER.lastIndex;
        continue;
      }
    }
    KEY.lastIndex = i;
    const key = KEY.exec(text);
    if (!key || section === undefined) {
      i = lineEnd(text, i);
      continue;
    }
    const name = (key[1] as string).toLowerCase();
    if (key[2] !== "=") {
      entries.push({ section, subsection, key: name });
      i = KEY.lastIndex;
      continue;
    }
    const [value, end] = readValue(text, KEY.lastIndex);
    if (value !== undefined) entries.push({ section, subsection, key: name, value });
    i = end;
  }
  return entries;
}

/** A value from `start`, just past its `=`, and where its line ends; undefined for one git would
 * refuse (an open quote, an unknown escape). */
function readValue(text: string, start: number): [string | undefined, number] {
  let value = "";
  let kept: number | undefined; // the value's length before its trailing spaces
  let quoted = false;
  let i = start;
  while (i < text.length && text[i] !== "\n") {
    const c = text[i];
    const runs = quoted ? QUOTED_RUN : RUN;
    runs.lastIndex = i;
    const run = runs.exec(text)?.[0];
    if (run !== undefined) {
      i += run.length;
      const part = quoted || value ? run : run.replace(LEADING_SPACES, "");
      let end = part.length;
      while (!quoted && isSpace(part[end - 1])) end--;
      if (end > 0) kept = undefined;
      if (end < part.length) kept ??= value.length + end;
      value += part;
      continue;
    }
    if (c === "#" || c === ";") {
      i = lineEnd(text, i) - 1;
      break;
    }
    kept = undefined;
    if (c === '"') {
      quoted = !quoted;
    } else if (++i < text.length && text[i] !== "\n") {
      // A backslash at the end of a line, or of the file, continues the value.
      const escaped = ESCAPES[text[i] ?? ""];
      if (escaped === undefined) return [undefined, lineEnd(text, i)];
      value += escaped;
    }
    i++;
  }
  return [quoted ? undefined : value.slice(0, kept), i + 1];
}

/** Just past the end of the line `i` is on. */
function lineEnd(text: string, i: number): number {
  const end = text.indexOf("\n", i);
  return end < 0 ? text.length : end + 1;
}
