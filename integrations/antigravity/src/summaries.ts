/** Where each Antigravity conversation ran, and its parent's id, from the surface's
 * `conversation_summaries.db`: the step log names neither. Read only for a sweep, never by a
 * hook, so `capture.ts` loads this module lazily. */

import { constants, Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface Summary {
  cwd?: string;
  parent?: string;
}

const cache = new Map<string, { mtimeMs: number; rows: Map<string, Summary> }>();

/** The summaries in `path`, by conversation id; none when it cannot be read. Opened immutable:
 * agy keeps it in WAL mode, which a read-only open cannot join. `SQLITE_OPEN_URI` because Bun's
 * own SQLite, on Linux and Windows, reads a `file:` name as a plain path without it. */
export function conversationSummaries(path: string): Map<string, Summary> {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return new Map();
  }
  const hit = cache.get(path);
  if (hit?.mtimeMs === mtimeMs) return hit.rows;
  const rows = new Map<string, Summary>();
  try {
    const db = new Database(
      `${pathToFileURL(path).href}?immutable=1`,
      constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
    );
    try {
      const all = db
        .query<{ id: string; uris: string; parent: string }, []>(
          "SELECT conversation_id AS id, workspace_uris AS uris, parent_conversation_id AS parent FROM conversation_summaries",
        )
        .all();
      for (const row of all) rows.set(row.id, summaryOf(row.uris, row.parent));
    } finally {
      db.close();
    }
  } catch {
    // An older or newer schema: no summaries, as for a missing file.
  }
  cache.set(path, { mtimeMs, rows });
  return rows;
}

function summaryOf(uris: string, parent: string): Summary {
  let cwd: string | undefined;
  try {
    const list: unknown = JSON.parse(uris);
    const first = Array.isArray(list) ? list.find((u) => typeof u === "string") : undefined;
    if (typeof first === "string" && first.startsWith("file:")) cwd = fileURLToPath(first);
  } catch {
    // No folder.
  }
  return { ...(cwd ? { cwd } : {}), ...(parent ? { parent } : {}) };
}
