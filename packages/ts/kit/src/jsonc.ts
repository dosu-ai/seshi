/** JSON with comments, trailing commas and a leading byte-order mark, as Copilot CLI's
 * `settings.json` allows: read, and written by changing only the keys that differ (inside an
 * container, its members are edited in place so comments among them stay).
 * The text is split into tokens, and only whole tokens are removed, so the rest of the file
 * (comments, layout) stays as it was. */

import type { PlannedFile } from "./capture";
import { jsonText, plannedText, readTextFile, writeChangedFile } from "./files";

type Kind = "space" | "comment" | "string" | "punct" | "literal";

interface Token {
  kind: Kind;
  start: number;
  end: number;
}

const PUNCT = "{}[]:,";

function tokens(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  // A byte-order mark, as Windows tools write one: kept, read as space.
  if (text.startsWith("﻿")) {
    out.push({ kind: "space", start: 0, end: 1 });
    i = 1;
  }
  while (i < text.length) {
    const c = text[i] as string;
    let end: number;
    let kind: Kind;
    if (/\s/.test(c)) {
      end = i;
      while (end < text.length && /\s/.test(text[end] as string)) end++;
      kind = "space";
    } else if (c === '"') {
      end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, text.length);
      kind = "string";
    } else if (c === "/" && text[i + 1] === "/") {
      // To the line's end: a line feed, or a carriage return alone, as Copilot reads it.
      end = i + 2;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
      kind = "comment";
    } else if (c === "/" && text[i + 1] === "*") {
      end = text.indexOf("*/", i + 2);
      if (end === -1) throw new SyntaxError("a /* comment is not closed");
      end += 2;
      kind = "comment";
    } else if (PUNCT.includes(c)) {
      end = i + 1;
      kind = "punct";
    } else {
      end = i;
      while (end < text.length && !/[\s{}[\]:,"/]/.test(text[end] as string)) end++;
      if (end === i) end = i + 1;
      kind = "literal";
    }
    out.push({ kind, start: i, end });
    i = end;
  }
  return out;
}

const significant = (t: Token) => t.kind !== "space" && t.kind !== "comment";

export function parseJsonc(text: string): unknown {
  const all = tokens(text);
  let plain = "";
  let before = "";
  all.forEach((t, n) => {
    // A comment parts what is on either side of it, as space does: `1/* c */2` is two values.
    if (t.kind === "comment") {
      plain += " ";
      return;
    }
    const part = text.slice(t.start, t.end);
    if (t.kind === "space") {
      plain += part.replace("﻿", "");
      return;
    }
    // A trailing comma goes: one after a value, before the bracket that closes it. One with no
    // value before it (`{,}`) stays, for JSON.parse to refuse as Copilot does.
    const trailing = part === "," && before !== "{" && before !== "[" && before !== ",";
    before = part;
    if (trailing) {
      const next = all.slice(n + 1).find(significant);
      const close = next ? text.slice(next.start, next.end) : "";
      if (close === "}" || close === "]") return;
    }
    plain += part;
  });
  return JSON.parse(plain);
}

interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  /** The comma after it, trailing or not. */
  comma?: Token;
}

/** Top-level members and delimiters of an object or array. */
function members(text: string, all: Token[]): { open: Token; close: Token; list: Member[] } {
  const sig = all.filter(significant);
  const at = (n: number) => sig[n] as Token;
  const word = (n: number) => (n < sig.length ? text.slice(at(n).start, at(n).end) : "");
  const array = word(0) === "[";
  if (!array && word(0) !== "{") throw new Error("not a JSON container");
  const list: Member[] = [];
  let n = 1;
  while (n < sig.length && word(n) !== (array ? "]" : "}")) {
    const key = array ? String(list.length) : (JSON.parse(word(n)) as string);
    const keyStart = at(n).start;
    if (!array) n += 2; // the key and its colon
    const valueStart = at(n).start;
    let depth = 0;
    do {
      const w = word(n);
      if (w === "{" || w === "[") depth++;
      if (w === "}" || w === "]") depth--;
      n++;
    } while (depth > 0 && n < sig.length);
    const member: Member = { key, keyStart, valueStart, valueEnd: at(n - 1).end };
    if (word(n) === ",") {
      member.comma = at(n);
      n++;
    }
    list.push(member);
  }
  return { open: at(0), close: at(n), list };
}

/** Where removing a member stops: past its comma, a comment on its line and the line's end. */
function removalEnd(text: string, all: Token[], from: number, wholeLine: boolean): number {
  let end = from;
  for (const t of all) {
    if (t.start < end) continue;
    const part = text.slice(t.start, t.end);
    if (t.kind === "comment" && !/[\r\n]/.test(part)) {
      end = t.end;
      continue;
    }
    if (t.kind === "space") {
      const newline = lineBreak(part);
      if (!newline) {
        end = t.end;
        continue;
      }
      if (wholeLine) end = t.start + newline.index + newline.length;
    }
    break;
  }
  return end;
}

/** Where keys added after a member go: the end of its line, past the comments on it (one that
 * runs on to other lines included); or, in an object on one line, past its comments. */
function insertAt(text: string, all: Token[], from: number): { at: number; newline: boolean } {
  let at = from;
  for (const t of all) {
    if (t.start < from) continue;
    if (t.kind === "comment") {
      at = t.end;
      continue;
    }
    const newline = t.kind === "space" ? lineBreak(text.slice(t.start, t.end)) : undefined;
    if (newline) return { at: t.start + newline.index, newline: true };
    if (t.kind !== "space") break;
  }
  return { at, newline: false };
}

/** The first line break in `text`: \r\n, \n or a carriage return alone. */
function lineBreak(text: string): { index: number; length: number } | undefined {
  const found = /\r\n|\r|\n/.exec(text);
  return found ? { index: found.index, length: found[0].length } : undefined;
}

/** `at`, moved back over the spaces before it on its line. */
function spaceBefore(text: string, at: number): number {
  let start = at;
  while (start > 0 && (text[start - 1] === " " || text[start - 1] === "\t")) start--;
  return start;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Edit = { start: number; end: number; text: string };
function applyEdits(text: string, edits: Edit[]): string {
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return text;
}

function editValue(
  text: string,
  before: unknown,
  next: unknown,
  format: (v: unknown) => string,
): string {
  if (isObject(before) && isObject(next)) return editJsonc(text, next);
  if (Array.isArray(before) && Array.isArray(next)) return editArray(text, before, next, format);
  return format(next);
}

/** Retain unchanged elements, editing the changed span recursively. Remove only value and
 * comma tokens so comments on neighbouring elements survive insertions and deletions. */
function editArray(
  text: string,
  before: unknown[],
  next: unknown[],
  format: (v: unknown) => string,
): string {
  const { list, close } = members(text, tokens(text));
  const old = before.map((v) => JSON.stringify(v));
  const updated = next.map((v) => JSON.stringify(v));
  let first = 0;
  while (first < old.length && first < updated.length && old[first] === updated[first]) first++;
  let end = old.length;
  let nextEnd = updated.length;
  while (end > first && nextEnd > first && old[end - 1] === updated[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  const edits: Edit[] = [];
  for (let i = first; i < end; i++) {
    const member = list[i] as Member;
    if (i < nextEnd) {
      if (old[i] !== updated[i])
        edits.push({
          start: member.valueStart,
          end: member.valueEnd,
          text: editValue(
            text.slice(member.valueStart, member.valueEnd),
            before[i],
            next[i],
            format,
          ),
        });
    } else {
      edits.push({ start: member.valueStart, end: member.valueEnd, text: "" });
      if (member.comma) edits.push({ ...member.comma, text: "" });
    }
  }
  if (nextEnd > end) {
    const following = list[end];
    const previous = list[end - 1];
    const at = following?.valueStart ?? close.start;
    let prefix = "";
    if (previous && !previous.comma) {
      if (previous.valueEnd === at) prefix = ", ";
      else edits.push({ start: previous.valueEnd, end: previous.valueEnd, text: "," });
    }
    const suffix = following || previous?.comma ? "," : "";
    edits.push({
      start: at,
      end: at,
      text: prefix + next.slice(end, nextEnd).map(format).join(", ") + suffix,
    });
  } else if (nextEnd < end && end === old.length && !list.at(-1)?.comma) {
    const comma = list[nextEnd - 1]?.comma;
    if (comma) edits.push({ ...comma, text: "" });
  }
  return applyEdits(text, edits);
}

/** `text`, a JSONC object, holding `updated`: each top-level key that differs replaced, added or
 * removed, everything else as it was. An object that holds keys on both sides is edited the same
 * way inside, so comments among its keys stay. */
export function editJsonc(text: string, updated: Record<string, unknown>): string {
  const before = parseJsonc(text) as Record<string, unknown>;
  const all = tokens(text);
  const { open, close, list } = members(text, all);
  const lineStart = (at: number) =>
    Math.max(text.lastIndexOf("\n", at - 1), text.lastIndexOf("\r", at - 1)) + 1;
  // New lines as the file breaks its own: \r\n, \n or a carriage return alone.
  const eol = /\r\n/.test(text) ? "\r\n" : /\n/.test(text) ? "\n" : /\r/.test(text) ? "\r" : "\n";
  const aloneFrom = (at: number) => {
    const start = lineStart(at);
    return start > open.start && /^[ \t]*$/.test(text.slice(start, at)) ? start : undefined;
  };
  const first = list[0];
  const firstLine = first ? aloneFrom(first.keyStart) : undefined;
  const indent = first && firstLine !== undefined ? text.slice(firstLine, first.keyStart) : "  ";
  const value = (v: unknown) => JSON.stringify(v, null, 2).split("\n").join(`${eol}${indent}`);
  const edits: Edit[] = [];

  // The file's own style at its end: a trailing comma after its last key, or none.
  const trailing = list[list.length - 1]?.comma !== undefined;
  const kept = list.filter((m) => Object.hasOwn(updated, m.key));
  const last = kept[kept.length - 1];

  const removed: { start: number; end: number }[] = [];
  for (const m of list) {
    if (!Object.hasOwn(updated, m.key)) {
      // The member, its own comma, and a comment after it on its line: whole tokens only.
      // Its line too when nothing else is on it: then the line's indent and break go with it.
      const alone = aloneFrom(m.keyStart);
      let end = removalEnd(text, all, m.comma?.end ?? m.valueEnd, alone !== undefined);
      const whole = alone !== undefined && /[\r\n]/.test(text[end - 1] ?? "");
      // On a line it shares, the last key takes the space before it too, and leaves the space
      // before the brace.
      const next = all.find((t) => t.start >= end && significant(t));
      const closes = next !== undefined && text[next.start] === "}";
      const start = whole
        ? (alone as number)
        : alone === undefined && closes
          ? spaceBefore(text, m.keyStart)
          : m.keyStart;
      if (!whole && start < m.keyStart)
        end = Math.max(spaceBefore(text, end), m.comma?.end ?? m.valueEnd);
      removed.push({ start, end });
    } else if (JSON.stringify(before[m.key]) !== JSON.stringify(updated[m.key])) {
      const old = before[m.key];
      const next = updated[m.key];
      const inside = editValue(text.slice(m.valueStart, m.valueEnd), old, next, value);
      edits.push({ start: m.valueStart, end: m.valueEnd, text: inside });
    }
  }

  // Removals that meet are one.
  for (const range of removed.sort((a, b) => a.start - b.start)) {
    const prior = edits.findLast((e) => e.text === "" && e.end >= range.start);
    if (prior) prior.end = Math.max(prior.end, range.end);
    else edits.push({ ...range, text: "" });
  }

  const added = Object.keys(updated)
    .filter((key) => !Object.hasOwn(before, key))
    .map((key) => `${JSON.stringify(key)}: ${value(updated[key])}`);
  const end = trailing ? "," : "";
  if (added.length > 0 && !last) {
    // After the brace and the comments on its line, on lines of their own, so removing them
    // gives back the file as it was. In `{}`, the closing brace goes on a line of its own.
    const place = insertAt(text, all, open.end);
    const keys = `${eol}${indent}${added.join(`,${eol}${indent}`)}${end}`;
    // An object on one line with comments in it (`{ /* c */ }`) keeps them on that line: the
    // keys go there too, as they do in one with keys.
    const commented = all.some(
      (t) => t.kind === "comment" && t.start > open.start && t.start < close.start,
    );
    edits.push({
      start: place.at,
      end: place.at,
      text: place.newline ? keys : commented ? ` ${added.join(", ")}${end}` : `${keys}${eol}`,
    });
  } else if (added.length > 0 && last) {
    // After the last kept key's line, so a comment on it stays with it; the new keys end as the
    // file's last key did, so removing them gives back the file as it was.
    const place = insertAt(text, all, last.comma?.end ?? last.valueEnd);
    const comma = last.comma ? "" : ",";
    const body = place.newline
      ? `${eol}${indent}${added.join(`,${eol}${indent}`)}${end}`
      : ` ${added.join(", ")}${end}`;
    // The comma after its value, then the new keys: one edit when both are at one place.
    if (comma && last.valueEnd < place.at) {
      edits.push({ start: last.valueEnd, end: last.valueEnd, text: comma });
      edits.push({ start: place.at, end: place.at, text: body });
    } else {
      edits.push({ start: place.at, end: place.at, text: comma + body });
    }
  } else if (last?.comma && last !== list[list.length - 1] && !trailing) {
    // The keys after the last kept one are gone, and the file had no trailing comma: its comma
    // (the one install added) goes too.
    edits.push({ start: last.comma.start, end: last.comma.end, text: "" });
  }

  // From the end; at one place, a removal before what is added there.
  let out = applyEdits(text, edits);
  // Every key gone and nothing but space left between the braces: `{}`, as it was before keys
  // were added to it.
  if (list.length > 0 && kept.length === 0 && added.length === 0) {
    const left = members(out, tokens(out));
    if (/^\s*$/.test(out.slice(left.open.end, left.close.start))) {
      out = out.slice(0, left.open.end) + out.slice(left.close.start);
    }
  }
  return out;
}

/** `readJsonConfig` for a file that may hold comments, trailing commas and a byte-order mark. */
export function readJsoncConfig(path: string): Record<string, unknown> {
  const text = readTextFile(path);
  if (text === undefined || onlyComments(text)) return {};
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

function onlyComments(text: string): boolean {
  return tokens(text).every((t) => !significant(t));
}

/** What to write to `path` for `value`: the file's own text edited when it holds comments,
 * trailing commas or a byte-order mark, else `value` as `writeJsonConfig` writes it. */
export function jsoncConfigText(path: string, value: Record<string, unknown>): string {
  const text = readTextFile(path);
  if (text === undefined || text.trim() === "") return jsonText(value);
  try {
    JSON.parse(text);
    return jsonText(value);
  } catch {
    // Only comments: kept, the settings after them.
    return onlyComments(text) ? `${text.trimEnd()}\n${jsonText(value)}` : editJsonc(text, value);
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
