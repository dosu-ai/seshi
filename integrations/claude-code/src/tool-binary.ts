import { type BinarySizes, base64Bytes } from "@seshi/formats";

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

/** Each tool result's binary bytes in a Claude Code log, by `tool_use_id`: the images and
 * documents a tool returned, which normalization keeps only as `[image]`. Lines without a
 * base64 tool result are not parsed. */
export function claudeCodeBinary(transcript: string): BinarySizes {
  const sizes = new Map<string, number>();
  for (const line of transcript.split("\n")) {
    if (!line.includes('"tool_result"') || !line.includes('"base64"')) continue;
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
      if (bytes > 0) sizes.set(block.tool_use_id, (sizes.get(block.tool_use_id) ?? 0) + bytes);
    }
  }
  return sizes;
}
