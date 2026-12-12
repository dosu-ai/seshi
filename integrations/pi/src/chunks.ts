import type { FormatAdapter } from "@seshi/kit";

/** Whether a chunk holds only valid non-message JSONL entries (omp's `model_usage` and `custom`
 * after a turn, a `model_change`) and no header, message, `custom_message` with an id, or
 * malformed line. Malformed lines return false so the adapter rejects them instead of letting the
 * pipeline advance past corrupt input. */
function isEmptyChunk(transcript: string): boolean {
  let hasEntry = false;
  for (const line of transcript.split("\n")) {
    // Parsed, not matched as text: a key may be written escaped (`"ty\u0070e"`).
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return false;
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
    const { type, id } = row as { type?: unknown; id?: unknown };
    if (typeof type !== "string" || type === "") return false;
    if (type === "session" || type === "message") return false;
    if (type === "custom_message" && typeof id === "string" && id !== "") return false;
    hasEntry = true;
  }
  return hasEntry;
}

/** A chunk of a pi log with no header and no message, only other entries (omp's `model_usage`
 * and `custom` after a turn, a `model_change`), normalizes to no records, as those lines do in the
 * whole log: the library refuses a log with neither. */
export function withEmptyChunks(adapter: FormatAdapter): FormatAdapter {
  return {
    ...adapter,
    normalize(transcript, chunk, hints) {
      if (chunk && isEmptyChunk(transcript)) return [];
      return adapter.normalize(transcript, chunk, hints);
    },
  };
}
