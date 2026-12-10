import { base64Bytes, type SourceToolSize, type SourceToolSizes } from "@seshi/formats";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The decoded bytes of a content block list's base64 parts (`image`, `document`). */
function blockBytes(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0;
  let bytes = 0;
  for (const block of blocks) {
    if (!isObject(block) || !isObject(block.source)) continue;
    const { type, data } = block.source;
    if (type === "base64" && typeof data === "string") bytes += base64Bytes(data);
  }
  return bytes;
}

/** Each tool result in a Claude Code log, by `tool_use_id` in log order, with the bytes of the
 * images and documents it returned, which normalization keeps only as `[image]`. Every result
 * has an entry, so a repeated id's n-th result lines up with its n-th call. `undefined` for a
 * log without base64 tool output, which is most of them. */
export function claudeCodeToolSizes(transcript: string): SourceToolSizes | undefined {
  if (!transcript.includes('"base64"')) return undefined;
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
      const bytes = blockBytes(block.content);
      const list = sizes.get(block.tool_use_id) ?? [];
      list.push(bytes > 0 ? { bytes } : {});
      sizes.set(block.tool_use_id, list);
    }
  }
  return sizes;
}
