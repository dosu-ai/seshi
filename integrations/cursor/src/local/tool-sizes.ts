import type { SourceToolSize, SourceToolSizes } from "@seshi/formats";
import { codePoints } from "@seshi/model";
import { RESULT_MAX_CHARS } from "./results";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The marker `capText` puts where it cut a kept result, after the first half of what it kept
 * (one character less where that would split a surrogate pair). */
const SESHI_CUT = /\n\[… (\d+) characters cut by seshi …\]\n/gu;
const HALF = Math.floor(RESULT_MAX_CHARS / 2);

/** What to add to a kept result's length to get the result's before the hooks cut it: what its
 * marker says was cut, less the marker itself, where `capText` puts one; else 0. Negative when
 * the hooks cut less than their marker added. In code points (results kept before the hooks
 * counted them so count UTF-16 code units, a little high where their middle left the BMP). */
export function hookCut(text: string): number {
  for (const match of text.matchAll(SESHI_CUT)) {
    if (match.index === HALF || match.index === HALF - 1) {
      return Number(match[1]) - codePoints(match[0]);
    }
  }
  return 0;
}

/** Each tool result in a composed Cursor transcript, by `tool_use_id` in log order, with what the
 * hooks cut from it (they keep at most `RESULT_MAX_CHARS`): normalization cuts again, to 2,500,
 * and the hooks' marker sits in the part it drops. `undefined` for a transcript no result was
 * cut in. */
export function cursorToolSizes(transcript: string): SourceToolSizes | undefined {
  if (!transcript.includes("characters cut by seshi")) return undefined;
  const sizes = new Map<string, SourceToolSize[]>();
  for (const line of transcript.split("\n")) {
    if (!line.includes('"tool_result"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row) || !isObject(row.message) || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (!isObject(block) || block.type !== "tool_result") continue;
      if (typeof block.tool_use_id !== "string") continue;
      const cut = typeof block.content === "string" ? hookCut(block.content) : 0;
      const list = sizes.get(block.tool_use_id) ?? [];
      list.push(cut !== 0 ? { cut } : {});
      sizes.set(block.tool_use_id, list);
    }
  }
  return sizes;
}
