/** Where each Antigravity conversation ran (every workspace it mounted), and its parent's id,
 * from the surface's `conversation_summaries.db`: the step log names neither. Loaded lazily by
 * `capture.ts`, so a hook that never needs it never opens SQLite. */

import { constants, Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface Summary {
  /** Its first workspace. */
  cwd?: string;
  /** Every workspace it mounted, the first included. */
  folders?: string[];
  parent?: string;
}

const cache = new Map<string, { stamp: string; rows: Map<string, Summary> }>();

const QUERY =
  "SELECT conversation_id AS id, workspace_uris AS uris, parent_conversation_id AS parent FROM conversation_summaries";

/** What changes when agy writes: the database and its write-ahead log. */
function stampOf(path: string): string | undefined {
  try {
    const db = statSync(path);
    let wal = "";
    try {
      const log = statSync(`${path}-wal`);
      wal = `${log.mtimeMs}:${log.size}`;
    } catch {
      // No write-ahead log: agy is not running, or checkpointed.
    }
    return `${db.mtimeMs}:${db.size}:${wal}`;
  } catch {
    return undefined;
  }
}

/** The summaries in `path`, by conversation id; none when it cannot be read. Read only, with
 * what agy wrote to its write-ahead log while running; immutable, as it is on disk, when a
 * read-only connection cannot open it (no `-shm` it may create). `SQLITE_OPEN_URI` because
 * Bun's own SQLite, on Linux and Windows, reads a `file:` name as a plain path without it. */
export function conversationSummaries(path: string): Map<string, Summary> {
  const stamp = stampOf(path);
  if (stamp === undefined) return new Map();
  const hit = cache.get(path);
  if (hit?.stamp === stamp) return hit.rows;
  const rows = new Map<string, Summary>();
  const url = pathToFileURL(path).href;
  for (const mode of ["mode=ro", "immutable=1"]) {
    try {
      const db = new Database(
        `${url}?${mode}`,
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      );
      try {
        const all = db.query<{ id: string; uris: string; parent: string }, []>(QUERY).all();
        for (const row of all) rows.set(row.id, summaryOf(row.uris, row.parent));
      } finally {
        db.close();
      }
      break;
    } catch {
      // The next way of opening it; or, for an older or newer schema, no summaries.
      rows.clear();
    }
  }
  cache.set(path, { stamp, rows });
  return rows;
}

function summaryOf(uris: string, parent: string): Summary {
  const folders: string[] = [];
  try {
    const list: unknown = JSON.parse(uris);
    for (const uri of Array.isArray(list) ? list : []) {
      if (typeof uri === "string" && uri.startsWith("file:")) folders.push(fileURLToPath(uri));
    }
  } catch {
    // No folder.
  }
  const [cwd] = folders;
  return {
    ...(cwd ? { cwd, folders } : {}),
    ...(parent ? { parent } : {}),
  };
}
