import { DEFAULT_NORMALIZATION_BOUNDS } from "@letta-ai/trajectory";
import type { NormalizedRecord, ToolResultSize } from "@seshi/model";

/** The most code points `@letta-ai/trajectory` keeps of a tool result, marker included. */
const RESULT_LIMIT = DEFAULT_NORMALIZATION_BOUNDS.toolResults.maxCharacters;

/** The marker `@letta-ai/trajectory` puts where it cut a tool result: `N` is the code points it
 * left out. With its default strategy (`head-tail`) the marker sits between the kept head and
 * tail, the head being the larger half; with `head`, at the end. */
const CUT_MARKER = /\n… \[truncated, (\d+) more chars\]/gu;

/** A tool call's binary parts' decoded size, in bytes, by tool call id. */
export type BinarySizes = ReadonlyMap<string, number>;

export function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** A tool result's length before normalization cut it, in code points: what was kept plus the
 * `N more chars` its marker names when it was cut, else its own length. A marker counts only
 * where the library puts one (after the larger half of what it kept, or at the end) in a result
 * that fits the limit, so the same words in a tool's own output are not read as a cut. */
export function originalChars(content: string, limit: number | null = RESULT_LIMIT): number {
  const length = codePoints(content);
  if (limit !== null && length > limit) return length;
  for (const match of content.matchAll(CUT_MARKER)) {
    const kept = length - codePoints(match[0]);
    const at = codePoints(content.slice(0, match.index));
    if (at === Math.ceil(kept / 2) || at === kept) return kept + Number(match[1]);
  }
  return length;
}

/** The decoded size of base64 `data`, in bytes. */
export function base64Bytes(data: string): number {
  const clean = data.replace(/\s/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** `records` with each tool result's `size`: its length before the cut, and the bytes of its
 * binary parts when `binary` names its call. */
export function withToolSizes(
  records: readonly NormalizedRecord[],
  binary?: BinarySizes,
): NormalizedRecord[] {
  return records.map((record) => {
    if (record.role !== "tool") return record;
    const size: ToolResultSize = { chars: originalChars(record.content) };
    const bytes = binary?.get(record.tool_call_id);
    if (bytes !== undefined && bytes > 0) size.bytes = bytes;
    return { ...record, size } as NormalizedRecord;
  });
}
