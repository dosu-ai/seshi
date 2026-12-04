/** JSON with comments and trailing commas, as Copilot CLI's `settings.json` allows: read, and
 * written by changing only the top-level keys that differ, so the rest of the text (comments,
 * layout) stays as it was. */

import type { PlannedFile } from "./capture";
import { jsonText, plannedText, readTextFile, writeChangedFile } from "./files";

/** The text with a leading byte-order mark, each comment and each trailing comma blanked to
 * spaces (valid JSON, every offset as in the text), and where the trailing commas were. */
function scanned(text: string): { plain: string; trailing: number[] } {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  // Copilot reads a file Windows tools saved with one.
  if (text.startsWith("\uFEFF")) out[0] = " ";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(text, i);
    } else if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else {
      i++;
    }
  }
  // Trailing commas, now that comments are gone.
  const once = out.join("");
  const trailing: number[] = [];
  i = 0;
  while (i < once.length) {
    if (once[i] === '"') {
      i = stringEnd(once, i);
      continue;
    }
    if (once[i] === ",") {
      const next = skipSpace(once, i + 1);
      if (once[next] === "}" || once[next] === "]") {
        out[i] = " ";
        trailing.push(i);
      }
    }
    i++;
  }
  return { plain: out.join(""), trailing };
}

const blanked = (text: string) => scanned(text).plain;

/** The index after the string that opens at `start`. */
function stringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

function skipSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i] as string)) i++;
  return i;
}

/** The index after the value that starts at `start`, in blanked text. */
function valueEnd(text: string, start: number): number {
  const open = text[start];
  if (open === '"') return stringEnd(text, start);
  if (open !== "{" && open !== "[") {
    let i = start;
    while (i < text.length && !/[\s,}\]]/.test(text[i] as string)) i++;
    return i;
  }
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(text, i);
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    i++;
    if (depth === 0) return i;
  }
  return i;
}

interface Property {
  key: string;
  start: number;
  valueStart: number;
  valueEnd: number;
}

/** The top-level object's properties, and where it opens, in blanked text. */
function properties(text: string): { open: number; props: Property[] } {
  const open = skipSpace(text, 0);
  const props: Property[] = [];
  let i = open + 1;
  for (;;) {
    i = skipSpace(text, i);
    if (i >= text.length || text[i] === "}") break;
    if (text[i] === ",") {
      i++;
      continue;
    }
    const keyEnd = stringEnd(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const end = valueEnd(text, valueStart);
    props.push({ key, start: i, valueStart, valueEnd: end });
    i = end;
  }
  return { open, props };
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(blanked(text));
}

/** `text`, a JSONC object, holding `updated`: each top-level key that differs replaced, added
 * after the last or removed, everything else as it was. */
export function editJsonc(text: string, updated: Record<string, unknown>): string {
  const { plain, trailing } = scanned(text);
  const before = JSON.parse(plain) as Record<string, unknown>;
  const { open, props } = properties(plain);
  const first = props[0];
  const lineStart = first ? plain.lastIndexOf("\n", first.start) + 1 : -1;
  const indent = first && lineStart > open ? plain.slice(lineStart, first.start) : "  ";
  const value = (v: unknown) => JSON.stringify(v, null, 2).split("\n").join(`\n${indent}`);
  const edits: { start: number; end: number; text: string }[] = [];
  const removed: { start: number; end: number }[] = [];
  props.forEach((prop, n) => {
    if (!Object.hasOwn(updated, prop.key)) {
      const after = skipSpace(plain, prop.valueEnd);
      if (plain[after] === ",") {
        // To the end of its line, so a comment above the next key stays with it.
        let end = after + 1;
        while (end < plain.length && /[ \t\r]/.test(plain[end] as string)) end++;
        if (plain[end] !== "\n") {
          removed.push({ start: prop.start, end });
          return;
        }
        const lineStart = plain.lastIndexOf("\n", prop.start - 1) + 1;
        const alone = /^[ \t]*$/.test(plain.slice(lineStart, prop.start));
        removed.push({ start: alone ? lineStart : prop.start, end: end + 1 });
        return;
      }
      // The last: from the comma after the last key kept before it, or with its own trailing
      // comma when none is.
      const kept = props.slice(0, n).filter((p) => Object.hasOwn(updated, p.key));
      const previous = kept[kept.length - 1];
      if (previous) {
        removed.push({ start: plain.indexOf(",", previous.valueEnd), end: prop.valueEnd });
      } else {
        // Its trailing comma, not a comma in a comment after it.
        const comma = trailing.find((at) => at >= prop.valueEnd && at < after);
        removed.push({ start: prop.start, end: comma === undefined ? prop.valueEnd : comma + 1 });
      }
    } else if (JSON.stringify(before[prop.key]) !== JSON.stringify(updated[prop.key])) {
      edits.push({ start: prop.valueStart, end: prop.valueEnd, text: value(updated[prop.key]) });
    }
  });
  // Removals that meet are one.
  for (const range of removed.sort((a, b) => a.start - b.start)) {
    const last = edits[edits.length - 1];
    if (last && last.text === "" && range.start <= last.end)
      last.end = Math.max(last.end, range.end);
    else edits.push({ ...range, text: "" });
  }
  const added = Object.keys(updated)
    .filter((key) => !Object.hasOwn(before, key))
    .map((key) => `${JSON.stringify(key)}: ${value(updated[key])}`);
  if (added.length > 0) {
    const kept = props.filter((p) => Object.hasOwn(updated, p.key));
    const last = kept[kept.length - 1];
    edits.push(
      last
        ? {
            start: last.valueEnd,
            end: last.valueEnd,
            text: `,\n${indent}${added.join(`,\n${indent}`)}`,
          }
        : { start: open + 1, end: open + 1, text: `\n${indent}${added.join(`,\n${indent}`)}\n` },
    );
  }
  let out = text;
  // From the end; at one place, a removal before what is added there.
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

/** `readJsonConfig` for a file that may hold comments and trailing commas. */
export function readJsoncConfig(path: string): Record<string, unknown> {
  const text = readTextFile(path);
  if (text === undefined || blanked(text).trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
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

/** What to write to `path` for `value`: the file's own text edited when it holds comments or
 * trailing commas, else `value` as `writeJsonConfig` writes it. */
export function jsoncConfigText(path: string, value: Record<string, unknown>): string {
  const text = readTextFile(path);
  if (text === undefined) return jsonText(value);
  try {
    JSON.parse(text);
    return jsonText(value);
  } catch {
    // Only comments: kept, the settings after them.
    return blanked(text).trim() === ""
      ? `${text.trimEnd()}\n${jsonText(value)}`
      : editJsonc(text, value);
  }
}

export function writeJsoncConfig(path: string, value: Record<string, unknown>): boolean {
  return writeChangedFile(path, jsoncConfigText(path, value));
}

export function plannedJsonc(
  path: string,
  value: Record<string, unknown>,
  summary: string,
): PlannedFile {
  return plannedText(path, jsoncConfigText(path, value), summary);
}
