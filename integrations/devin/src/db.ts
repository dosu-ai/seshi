/** Devin CLI's sessions, rebuilt from its database as the ATIF document `--export` writes, plus
 * each subagent's conversation, which `--export` leaves out.
 *
 * Devin keeps a session as a tree of messages. A conversation is the path from its head
 * (`sessions.main_chain_id`, or a subagent's in `subagent_heads`) to the root, continued through a
 * compaction into the conversation it summarized. Nodes off that path are drafts and earlier
 * system prompts.
 *
 * Loaded lazily, only for a captured session and by the sweep. */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type CaptureHost,
  isJsonObject as isObject,
  type StoredSession,
  stringAfter,
} from "@seshi/kit";
import {
  devinDatabasePath,
  devinInstall,
  devinSessionKey,
  devinSessionName,
  devinVersion,
} from "./paths";

type Json = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The version Devin's `--export` writes. */
export const DEVIN_ATIF_VERSION = "ATIF-v1.7";

const WANTED: Readonly<Record<string, readonly string[]>> = {
  sessions: [
    "id",
    "working_directory",
    "created_at",
    "last_activity_at",
    "main_chain_id",
    "workspace_dirs",
  ],
  message_nodes: ["row_id", "session_id", "node_id", "parent_node_id", "chat_message", "metadata"],
  subagent_heads: ["session_id", "agent_id", "chain_node_id"],
};

interface SessionRow {
  id: string;
  working_directory: string;
  created_at: number;
  last_activity_at: number;
  main_chain_id: number | null;
  workspace_dirs: string | null;
  /** The newest message's time, which `last_activity_at` can trail. */
  newest: number | null;
  /** The newest message's row: Devin numbers rows as it writes them. */
  through: number | null;
  /** A digest of the newest message, which an edit in place changes (`digested`). */
  last: string | null;
}

interface NodeRow {
  node_id: number;
  parent_node_id: number | null;
  chat_message: string;
  metadata: string | null;
  created_at: number;
}

/** A message node, its JSON parsed once. */
interface Node {
  id: number;
  parent: number | null;
  created_at: number;
  raw: string;
  message: unknown;
  meta: unknown;
}

function open(path: string): Database {
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    const gaps = Object.entries(WANTED).flatMap(([table, columns]) => {
      const have = new Set(
        db
          .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`)
          .all()
          .map((c) => c.name),
      );
      return columns.filter((c) => !have.has(c)).map((c) => `${table}.${c}`);
    });
    if (gaps.length > 0) {
      throw new Error(
        `${path} is not a Devin CLI session database seshi can read (no ${gaps.join(", ")})`,
      );
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function withDb<T>(path: string, use: (db: Database) => T): T {
  const db = open(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** Sessions with their newest message, by row: Devin numbers rows as it writes them, and its
 * session index finds a session's last row without reading the others. */
const sessions = (where: string) => `SELECT t.*,
  (SELECT n.created_at FROM message_nodes n WHERE n.row_id = t.through) AS newest,
  (SELECT n.chat_message FROM message_nodes n WHERE n.row_id = t.through) AS last
  FROM (SELECT s.id, s.working_directory, s.created_at, s.last_activity_at, s.main_chain_id,
    s.workspace_dirs, (SELECT max(n.row_id) FROM message_nodes n WHERE n.session_id = s.id) AS through
    FROM sessions s ${where}) t`;

/** `row` with its newest message reduced to a digest, so a listing keeps no message text. */
function digested(row: SessionRow): SessionRow {
  const last = createHash("sha256")
    .update(row.last ?? "")
    .digest("base64url")
    .slice(0, 12);
  return { ...row, last };
}

function sessionRow(db: Database, name: string): SessionRow | undefined {
  const row = db.query<SessionRow, [string]>(sessions("WHERE s.id = ?")).get(name);
  return row ? digested(row) : undefined;
}

const changedMs = (row: SessionRow) => Math.max(row.last_activity_at, row.newest ?? 0) * 1000;

/** What the document was built from, kept in it: a copy that names the session's revision now
 * needs no rebuild. Rows tell turns within one second apart, which the times cannot; a digest of
 * the newest message tells it rewritten in place. */
function revision(row: SessionRow): string {
  return `${row.through ?? 0}:${row.last ?? ""}:${row.last_activity_at}`;
}

function current(row: SessionRow, kept: string | undefined): boolean {
  if (kept === undefined) return false;
  const steps = kept.indexOf('"steps":');
  return stringAfter(steps < 0 ? kept : kept.slice(0, steps), "devin_revision") === revision(row);
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** The node a compaction summary stands for: the head of the conversation it replaced. */
function summarizedFrom(node: Node): number | undefined {
  const from = isObject(node.meta) ? node.meta.summarized_from : undefined;
  return typeof from === "number" ? from : undefined;
}

/** The conversation ending at `head`, root first. At a compaction it carries on from the
 * conversation the summary replaced, so the session only grows: the summary's own path holds
 * just the prompt Devin set up again. */
function chain(
  nodes: ReadonlyMap<number, Node>,
  head: number | null,
  seen = new Set<number>(),
): Node[] {
  const out: Node[] = [];
  for (let at = head; at !== null && !seen.has(at); ) {
    const node = nodes.get(at);
    if (!node) break;
    seen.add(at);
    out.push(node);
    const from = summarizedFrom(node);
    if (from !== undefined && nodes.has(from) && !seen.has(from)) {
      return [...chain(nodes, from, seen), ...out.reverse()];
    }
    at = node.parent;
  }
  return out.reverse();
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      isObject(part) && typeof part.text === "string"
        ? part.text
        : isObject(part) && part.type === "image"
          ? "[image]"
          : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** What the person typed, where Devin replaced it before the model saw it (a skill's
 * instructions in place of `/session-capture status`). */
function typedText(extensions: Json): string | undefined {
  const blocks = extensions["chisel/acp-content-blocks"];
  if (!Array.isArray(blocks)) return undefined;
  const typed = messageText(blocks).trimEnd();
  return typed === "" ? undefined : typed;
}

function iso(value: unknown, seconds: number): string {
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return value;
  return new Date(seconds * 1000).toISOString();
}

/** A system message lists Devin's skills with its release's docs folder,
 * `…/<release>/share/devin/docs`. */
const RELEASE_DOCS = /(\d+(?:\.\d+)+)[\\/]+share[\\/]+devin[\\/]+docs/;

/** The release the conversation's newest system message names, which ran it. */
function namedRelease(nodes: readonly Node[]): string | undefined {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i] as Node;
    if (!isObject(node.message) || node.message.role !== "system") continue;
    const release = RELEASE_DOCS.exec(node.raw)?.[1];
    if (release) return release;
  }
  return undefined;
}

interface Built {
  steps: Json[];
  /** Subagent ids the steps' `run_subagent` results name, in order. */
  subagents: string[];
}

/** A tool result joins the step that called it, even past a message written in between. */
function steps(nodes: readonly Node[]): Built {
  const out: Json[] = [];
  const subagents: string[] = [];
  const calling = new Map<string, Json>();
  for (const node of nodes) {
    if (isObject(node.meta) && node.meta.is_system_prefix === true) continue;
    const message = node.message;
    if (!isObject(message)) continue;
    const info = isObject(message.metadata) ? message.metadata : {};
    const role = message.role;
    if (role === "tool") {
      const id = text(message.tool_call_id);
      const caller = id ? calling.get(id) : undefined;
      if (!id || !caller) continue;
      calling.delete(id);
      const extensions = isObject(info.extensions) ? info.extensions : {};
      const outcome = extensions["chisel/tool_result_meta"];
      const success = isObject(outcome) ? outcome.success : undefined;
      const subagent = text(extensions["subagent/agent_id"]);
      if (subagent) subagents.push(subagent);
      const observation = caller.observation as { results: Json[] };
      observation.results.push({
        source_call_id: id,
        content: messageText(message.content),
        ...(subagent ? { subagent_trajectory_ref: [{ trajectory_id: subagent }] } : {}),
        ...(typeof success === "boolean" ? { extra: { is_error: !success } } : {}),
      });
      continue;
    }
    const step: Json = { step_id: out.length + 1 };
    if (role === "assistant") {
      const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).filter(isObject);
      const metrics = isObject(info.metrics) ? info.metrics : undefined;
      const thinking = isObject(message.thinking) ? text(message.thinking.thinking) : undefined;
      const model = text(info.generation_model);
      Object.assign(step, {
        timestamp: iso(info.started_generation_at ?? info.created_at, node.created_at),
        source: "agent",
        message: messageText(message.content),
        ...(model ? { model_name: model } : {}),
        ...(thinking ? { reasoning_content: thinking } : {}),
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((call) => ({
                tool_call_id: call.id,
                function_name: call.name,
                arguments: call.arguments ?? {},
              })),
              observation: { results: [] },
            }
          : {}),
        ...(metrics
          ? {
              metrics: {
                ...(typeof metrics.context_input_tokens === "number"
                  ? { prompt_tokens: metrics.context_input_tokens }
                  : {}),
                ...(typeof metrics.output_tokens === "number"
                  ? { completion_tokens: metrics.output_tokens }
                  : {}),
                ...(typeof metrics.cache_read_tokens === "number"
                  ? { cached_tokens: metrics.cache_read_tokens }
                  : {}),
              },
            }
          : {}),
      });
      for (const call of calls) calling.set(String(call.id), step);
    } else if (role === "user" || role === "system") {
      const extensions = isObject(info.extensions) ? info.extensions : {};
      Object.assign(step, {
        timestamp: iso(info.created_at, node.created_at),
        source: role,
        message: (role === "user" && typedText(extensions)) || messageText(message.content),
      });
    } else {
      continue;
    }
    out.push(step);
  }
  return { steps: out, subagents };
}

const modelOf = (built: Built) =>
  built.steps.find((s) => s.source === "agent" && typeof s.model_name === "string")?.model_name;

function document(db: Database, row: SessionRow, key: string, installed: string): Json {
  const nodes = new Map<number, Node>(
    db
      .query<NodeRow, [string]>(
        "SELECT node_id, parent_node_id, chat_message, metadata, created_at FROM message_nodes WHERE session_id = ?",
      )
      .all(row.id)
      .map((n) => [
        n.node_id,
        {
          id: n.node_id,
          parent: n.parent_node_id,
          created_at: n.created_at,
          raw: n.chat_message,
          message: parseJson(n.chat_message),
          meta: parseJson(n.metadata),
        },
      ]),
  );
  const heads = new Map(
    db
      .query<{ agent_id: string; chain_node_id: number }, [string]>(
        "SELECT agent_id, chain_node_id FROM subagent_heads WHERE session_id = ?",
      )
      .all(row.id)
      .map((h) => [h.agent_id, h.chain_node_id]),
  );
  const conversation = chain(nodes, row.main_chain_id);
  const main = steps(conversation);
  const release = namedRelease(conversation) ?? installed;
  // Subagents' own subagents too, each once.
  const embedded = new Set<string>();
  const embed = (ids: readonly string[]): Json[] =>
    ids.flatMap((id) => {
      const head = heads.get(id);
      if (head === undefined || embedded.has(id)) return [];
      embedded.add(id);
      const built = steps(chain(nodes, head));
      const model = modelOf(built);
      const nested = embed(built.subagents);
      return [
        {
          trajectory_id: id,
          agent: { name: "devin", version: release, ...(model ? { model_name: model } : {}) },
          steps: built.steps,
          ...(nested.length > 0 ? { subagent_trajectories: nested } : {}),
        },
      ];
    });
  const subagents = embed(main.subagents);
  const model = modelOf(main);
  const folders = parseJson(row.workspace_dirs);
  return {
    schema_version: DEVIN_ATIF_VERSION,
    session_id: key,
    // ATIF requires a version: the release the session names, else the installed one.
    agent: { name: "devin", version: release, ...(model ? { model_name: model } : {}) },
    // Before `steps`: `identifyDevinDocument` reads it from the head.
    extra: {
      devin_session: row.id,
      cwd: row.working_directory,
      ...(Array.isArray(folders) && folders.length > 0 ? { workspace_dirs: folders } : {}),
      started_at: new Date(row.created_at * 1000).toISOString(),
      devin_revision: revision(row),
    },
    steps: main.steps,
    ...(subagents.length > 0 ? { subagent_trajectories: subagents } : {}),
  };
}

interface Read {
  transcript: string;
  changedMs: number;
}

/** For `HookCapture.read`: undefined when `kept`, the head of seshi's copy, is built from the
 * session as it is now. Throws when Devin has no such session yet. */
export function readDevinSession(host: CaptureHost, key: string): Read;
export function readDevinSession(host: CaptureHost, key: string, kept?: string): Read | undefined;
export function readDevinSession(host: CaptureHost, key: string, kept?: string): Read | undefined {
  const path = devinDatabasePath(host);
  if (!existsSync(path)) throw new Error(`Devin keeps no session database at ${path}`);
  return withDb(path, (db) => {
    const row = sessionRow(db, devinSessionName(key));
    if (!row) throw new Error(`no Devin session ${devinSessionName(key)} in ${path}`);
    if (current(row, kept)) return undefined;
    const version = devinVersion(host) ?? "unknown";
    return {
      transcript: JSON.stringify(document(db, row, key, version)),
      changedMs: changedMs(row),
    };
  });
}

/** For the sweep: the sessions changed at or after `sinceMs`. */
export function storedDevinSessions(host: CaptureHost, sinceMs: number): StoredSession[] {
  const path = devinDatabasePath(host);
  if (!existsSync(path)) return [];
  // One row at a time, each message reduced to its digest as it is read.
  const rows = withDb(path, (db) => {
    const out: SessionRow[] = [];
    const query = db.query<SessionRow, [number]>(
      `SELECT * FROM (${sessions("")}) WHERE max(last_activity_at, coalesce(newest, 0)) * 1000 >= ?`,
    );
    for (const row of query.iterate(sinceMs)) out.push(digested(row));
    return out;
  });
  if (rows.length === 0) return [];
  const install = devinInstall(host);
  const version = devinVersion(host) ?? "unknown";
  return rows.map((row) => {
    const key = devinSessionKey(row.id, host, install);
    const folders = parseJson(row.workspace_dirs);
    return {
      info: {
        session_id: key,
        cwd: row.working_directory,
        // Every workspace, so the rules judge the session by each.
        ...(Array.isArray(folders) && folders.length > 0
          ? { folders: folders.filter((f): f is string => typeof f === "string") }
          : {}),
        started_at: new Date(row.created_at * 1000).toISOString(),
      },
      updatedMs: changedMs(row),
      current: (head: string) => current(row, head),
      transcript: (copy?: string) =>
        withDb(path, (db) => {
          const now = sessionRow(db, row.id) ?? row;
          if (copy !== undefined && current(now, copy)) return copy;
          return JSON.stringify(document(db, now, key, version));
        }),
    };
  });
}
