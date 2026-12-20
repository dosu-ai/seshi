/** Token usage in Cursor sessions. Cursor's agent transcript records no tokens, but its `stop`
 * hook says what a generation (one prompt's turn) used: `input_tokens` (with the cache reads and
 * writes in it), `output_tokens`, `cache_read_tokens`, `cache_write_tokens` and the `model`. So
 * the `stop` hook keeps that beside the session, as the tool hooks keep results (`./results`),
 * and the uploaded file carries it as a line of its own, `{"type": "seshi_cursor_usage", …}`,
 * placed after the turn it belongs to. The adapter (`./calls`) makes each such line an LLM call
 * that the turn's records name.
 *
 * The CLI's non-interactive runs (`agent -p`) fire no `stop`, so they record no usage.
 *
 * Loaded alone by `seshi hook cursor <event>`, so it imports only `@seshi/kit` and `node:`
 * modules (X3.3). */

import { statSync } from "node:fs";

/** The `type` of a usage line in the uploaded file. */
export const USAGE_LINE = "seshi_cursor_usage";

/** The token counts a `stop` payload carries, under Cursor's names. */
export const USAGE_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
] as const;

export type CursorUsage = Partial<Record<(typeof USAGE_FIELDS)[number], number>>;

/** One generation's usage, as kept beside the session. */
export interface KeptUsage {
  v: 1;
  event: "stop";
  /** Cursor's `generation_id`, when the payload has one. */
  id?: string;
  model?: string;
  usage: CursorUsage;
  /** The transcript's size in bytes when the hook ran: the turn's prompt is before it, so the
   * usage goes before the first prompt that starts at or after it (the next turn's). */
  offset?: number;
  at?: string;
}

type Json = Record<string, unknown>;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The token counts a payload or usage line carries, or undefined for one with none. */
export function usageOf(object: Json): CursorUsage | undefined {
  const usage: CursorUsage = {};
  for (const field of USAGE_FIELDS) {
    const n = count(object[field]);
    if (n !== undefined) usage[field] = n;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** The size of the file at `path`, or undefined when it cannot be read. */
export function sizeOf(path: string | undefined): number | undefined {
  if (!path) return undefined;
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
}

/** What a `stop` payload keeps, or undefined for one that says nothing of tokens (Cursor before
 * it sent them, or a generation with no usage). `transcript` finds the session's agent transcript,
 * where the hook knows it: it is asked only for a payload with tokens. */
export function keptUsage(
  payload: Json,
  transcript?: string | (() => string | undefined),
): KeptUsage | undefined {
  const usage = usageOf(payload);
  if (!usage) return undefined;
  const id = str(payload.generation_id);
  const model = str(payload.model);
  const offset = sizeOf(typeof transcript === "function" ? transcript() : transcript);
  return {
    v: 1,
    event: "stop",
    ...(id ? { id } : {}),
    ...(model ? { model } : {}),
    usage,
    ...(offset !== undefined ? { offset } : {}),
  };
}

/** Whether a kept entry is a usage entry, and readable. */
export function isKeptUsage(value: unknown): value is KeptUsage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Json;
  return (
    v.v === 1 &&
    v.event === "stop" &&
    typeof v.usage === "object" &&
    v.usage !== null &&
    !Array.isArray(v.usage)
  );
}

/** The line a kept entry is in the uploaded file. */
export function usageLine(entry: KeptUsage): string {
  return JSON.stringify({
    type: USAGE_LINE,
    ...(entry.id ? { generation_id: entry.id } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...entry.usage,
    ...(entry.at ? { at: entry.at } : {}),
  });
}
