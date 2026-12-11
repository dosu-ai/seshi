/** Devin CLI session databases for tests, with the tables and columns Devin 3000.16 creates. */

import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  working_directory TEXT NOT NULL,
  backend_type TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER,
  shell_last_seen_index INTEGER DEFAULT 0, cogs_json TEXT, workspace_dirs TEXT,
  hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
CREATE TABLE IF NOT EXISTS message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  parent_node_id INTEGER,
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL, metadata TEXT,
  UNIQUE(session_id, node_id));
CREATE INDEX IF NOT EXISTS idx_message_nodes_session ON message_nodes(session_id);
CREATE TABLE IF NOT EXISTS subagent_heads (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  chain_node_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id));`;

export interface DevinNode {
  node_id: number;
  parent_node_id: number | null;
  chat_message: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
  created_at: number;
}

/** One session's rows, as `testdata/*.rows.json` holds them. */
export interface DevinSessionRows {
  session: {
    id: string;
    working_directory: string;
    created_at: number;
    last_activity_at: number;
    main_chain_id: number;
    workspace_dirs?: string;
    title?: string;
  };
  message_nodes: DevinNode[];
  subagent_heads: { agent_id: string; chain_node_id: number; updated_at: number }[];
}

/** A recorded session's rows from `testdata/`, made synthetic. */
export function devinFixture(name: string): DevinSessionRows {
  const path = fileURLToPath(new URL(`../testdata/${name}.rows.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as DevinSessionRows;
}

/** Devin's own `--export` of a recorded session, made synthetic as its rows are. */
export function devinExport(name: string): Record<string, unknown> {
  const path = fileURLToPath(new URL(`../testdata/${name}.export.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** A database at `path` holding `sessions`, in WAL mode as Devin keeps it. */
export function writeDevinDb(path: string, sessions: readonly DevinSessionRows[] = []): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.run("PRAGMA journal_mode = WAL");
    db.run(SCHEMA);
    for (const rows of sessions) addSession(db, rows);
  } finally {
    db.close();
  }
}

function addSession(db: Database, rows: DevinSessionRows): void {
  const s = rows.session;
  db.query(
    `INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at,
       last_activity_at, title, main_chain_id, workspace_dirs, hidden)
     VALUES (?, ?, 'windsurf', 'swe-2-flash-medium', 'autonomous', ?, ?, ?, ?, ?, 0)`,
  ).run(
    s.id,
    s.working_directory,
    s.created_at,
    s.last_activity_at,
    s.title ?? null,
    s.main_chain_id,
    s.workspace_dirs ?? "[]",
  );
  for (const node of rows.message_nodes) addNode(db, s.id, node);
  for (const head of rows.subagent_heads) {
    db.query("INSERT INTO subagent_heads VALUES (?, ?, ?, ?)").run(
      s.id,
      head.agent_id,
      head.chain_node_id,
      head.updated_at,
    );
  }
}

function addNode(db: Database, session: string, node: DevinNode): void {
  db.query(
    "INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    session,
    node.node_id,
    node.parent_node_id,
    JSON.stringify(node.chat_message),
    node.created_at,
    node.metadata === null ? null : JSON.stringify(node.metadata),
  );
}

/** Add `nodes` to a session and move its head to the last, as Devin does on a turn (or, with a
 * parent earlier in the conversation, on a rewind). */
export function addDevinNodes(path: string, session: string, nodes: readonly DevinNode[]): void {
  const db = new Database(path);
  try {
    for (const node of nodes) addNode(db, session, node);
    const last = nodes.at(-1);
    if (last) {
      db.query("UPDATE sessions SET main_chain_id = ?, last_activity_at = ? WHERE id = ?").run(
        last.node_id,
        last.created_at,
        session,
      );
    }
  } finally {
    db.close();
  }
}

/** A user message or an assistant reply as Devin stores it. */
export function devinMessage(
  nodeId: number,
  parent: number | null,
  role: "user" | "assistant",
  content: string,
  at: number,
): DevinNode {
  const iso = new Date(at * 1000).toISOString();
  return {
    node_id: nodeId,
    parent_node_id: parent,
    chat_message: {
      message_id: `m-${nodeId}`,
      role,
      content,
      ...(role === "assistant" ? { tool_calls: [] } : {}),
      metadata: {
        created_at: iso,
        ...(role === "user" ? { is_user_input: true } : { generation_model: "swe-2-flash-medium" }),
      },
    },
    metadata: null,
    created_at: at,
  };
}
