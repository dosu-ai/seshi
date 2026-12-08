import type { FormatAdapter } from "@seshi/kit";

/** Whether a line is one the library reads a pi log by: the header, a message, or an extension's
 * `custom_message` with an id (which `injected` makes a message). */
function readable(line: string): boolean {
  // Parsed, not matched as text: a key may be written escaped (`"ty\u0070e"`).
  if (line.trim() === "") return false;
  try {
    const row = JSON.parse(line) as { type?: unknown; id?: unknown } | null;
    if (typeof row !== "object" || row === null) return false;
    if (row.type === "session" || row.type === "message") return true;
    return row.type === "custom_message" && typeof row.id === "string" && row.id !== "";
  } catch {
    return false;
  }
}

/** A chunk of a pi log with no header and no message, only other entries (omp's `model_usage`
 * and `custom` after a turn, a `model_change`), normalizes to no records, as those lines do in the
 * whole log: the library refuses a log with neither. */
export function withEmptyChunks(adapter: FormatAdapter): FormatAdapter {
  return {
    ...adapter,
    normalize(transcript, chunk, hints) {
      if (chunk && !transcript.split("\n").some(readable)) return [];
      return adapter.normalize(transcript, chunk, hints);
    },
  };
}
