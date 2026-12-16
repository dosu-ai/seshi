import type { NormalizedRecord, ToolResultSize } from "@seshi/model";
import { DEFAULT_MAX_TOOL_CHARS, originalChars } from "@seshi/model";

/** What a source says of one tool result that normalization cannot see: the decoded `bytes` of
 * its binary parts (images, documents; the library keeps only `[image]`), and the code points a
 * capture hook `cut` from it before normalization did (Cursor keeps at most 32,000). */
export interface SourceToolSize {
  bytes?: number;
  cut?: number;
}

/** Each tool result's `SourceToolSize`, by its source tool call id, one entry per result line in
 * log order: `@letta-ai/trajectory` gives a repeated call id `<id>__2`, `<id>__3`, … and pairs
 * the n-th result of an id with its n-th call, so the n-th entry is that call's. */
export type SourceToolSizes = ReadonlyMap<string, readonly SourceToolSize[]>;

/** The decoded size of base64 `data`, in bytes. */
export function base64Bytes(data: string): number {
  const clean = data.replace(/\s/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

const RENAMED = /^(.*)__\d+$/s;

/** `records` with each tool result's `size`: its length before every cut, and the bytes of its
 * binary parts, as `source` says for its call. `limit` is the cap normalization cut results to
 * (`null` for none). */
export function withToolSizes(
  records: readonly NormalizedRecord[],
  source?: SourceToolSizes,
  limit: number | null = DEFAULT_MAX_TOOL_CHARS,
): NormalizedRecord[] {
  const taken = new Map<string, number>();
  return records.map((record) => {
    if (record.role !== "tool") return record;
    let id: string | undefined = record.tool_call_id;
    if (!source?.has(id)) {
      const base = RENAMED.exec(id)?.[1];
      id = base !== undefined && source?.has(base) ? base : undefined;
    }
    let extra: SourceToolSize | undefined;
    if (id !== undefined) {
      const n = taken.get(id) ?? 0;
      taken.set(id, n + 1);
      extra = source?.get(id)?.[n];
    }
    const size: ToolResultSize = {
      chars: originalChars(record.content, limit) + (extra?.cut ?? 0),
    };
    if (extra?.bytes) size.bytes = extra.bytes;
    return { ...record, size } as NormalizedRecord;
  });
}
