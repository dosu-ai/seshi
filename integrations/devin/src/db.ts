/** Devin CLI's sessions, read from its database and rebuilt as the ATIF document Devin's own
 * `--export` writes, with each subagent's conversation embedded, which `--export` leaves out.
 *
 * Devin keeps a session as a tree of messages (`message_nodes`, each naming its parent): the
 * conversation is the path from the session's head (`sessions.main_chain_id`) to the root, and a
 * subagent's from its head (`subagent_heads`), through a compaction to the conversation it
 * summarized. Nodes off those paths are drafts and earlier forms of the system prompt; the nodes
 * Devin flags as the system prefix are left out too.
 *
 * Loaded by the uploader and by a hook only for a session it captures (`HookCapture.read`), never
 * with `seshi hook` itself. */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { CaptureHost, StoredSession } from "@seshi/kit";
import {
  devinDatabasePath,
  devinInstall,
  devinSessionKey,
  devinSessionName,
  devinVersion,
} from "./paths";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The ATIF version written: the one Devin's `--export` writes. */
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
  message_nodes: ["session_id", "node_id", "parent_node_id", "chat_message", "metadata"],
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
  newest?: number | null;
}

interface NodeRow {
  node_id: number;
  parent_node_id: number | null;
  chat_message: string;
  metadata: string | null;
  created_at: number;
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

const SESSION_COLUMNS = `s.id, s.working_directory, s.created_at, s.last_activity_at, s.main_chain_id,
  s.workspace_dirs, (SELECT max(n.created_at) FROM message_nodes n WHERE n.session_id = s.id) AS newest`;

/** When a session last changed, in milliseconds: its activity or its newest message. */
const changedMs = (row: SessionRow) => Math.max(row.last_activity_at, row.newest ?? 0) * 1000;

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** The node a compaction summary stands for: the head of the conversation it replaced. */
function summarizedFrom(node: NodeRow): number | undefined {
  const meta = parseJson(node.metadata);
  const from = isObject(meta) ? meta.summarized_from : undefined;
  return typeof from === "number" ? from : undefined;
}

/** The conversation ending at `head`, root first. Past a compaction it carries on from the
 * conversation the summary replaced, so the session only grows, as Devin's database keeps it
 * all: what came before the summary on its own path is the prompt Devin set up again. A loop or
 * a missing parent ends it. */
function chain(
  nodes: ReadonlyMap<number, NodeRow>,
  head: number | null,
  seen = new Set<number>(),
): NodeRow[] {
  const out: NodeRow[] = [];
  for (let at = head; at !== null && !seen.has(at); ) {
    const node = nodes.get(at);
    if (!node) break;
    seen.add(at);
    out.push(node);
    const from = summarizedFrom(node);
    if (from !== undefined && nodes.has(from) && !seen.has(from)) {
      return [...chain(nodes, from, seen), ...out.reverse()];
    }
    at = node.parent_node_id;
  }
  return out.reverse();
}

/** A message's text: Devin's content is a string, or parts of which text is kept. */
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
 * instructions in place of `/session-capture status`): the message's ACP content blocks. */
function typedText(extensions: Json): string | undefined {
  const blocks = extensions["chisel/acp-content-blocks"];
  if (!Array.isArray(blocks)) return undefined;
  const typed = messageText(blocks).trimEnd();
  return typed === "" ? undefined : typed;
}

/** A time as ATIF writes it, from a Devin metadata time or a node's seconds. */
function iso(value: unknown, seconds: number): string {
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return value;
  return new Date(seconds * 1000).toISOString();
}

interface Built {
  steps: Json[];
  /** Subagent ids the steps' `run_subagent` results name, in order. */
  subagents: string[];
}

/** One conversation's nodes as ATIF steps: a tool result joins the agent step that called it,
 * also past a message written in between. */
function steps(nodes: readonly NodeRow[]): Built {
  const out: Json[] = [];
  const subagents: string[] = [];
  const calling = new Map<string, Json>();
  for (const node of nodes) {
    const meta = parseJson(node.metadata);
    if (isObject(meta) && meta.is_system_prefix === true) continue;
    const message = parseJson(node.chat_message);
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

/** A session as ATIF: its main conversation, and each subagent its steps name, embedded. */
function document(db: Database, row: SessionRow, key: string, version: string): Json {
  const nodes = new Map<number, NodeRow>(
    db
      .query<NodeRow, [string]>(
        "SELECT node_id, parent_node_id, chat_message, metadata, created_at FROM message_nodes WHERE session_id = ?",
      )
      .all(row.id)
      .map((n) => [n.node_id, n]),
  );
  const heads = new Map(
    db
      .query<{ agent_id: string; chain_node_id: number }, [string]>(
        "SELECT agent_id, chain_node_id FROM subagent_heads WHERE session_id = ?",
      )
      .all(row.id)
      .map((h) => [h.agent_id, h.chain_node_id]),
  );
  const main = steps(chain(nodes, row.main_chain_id));
  // Each subagent with those it ran in turn, each once.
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
          agent: { name: "devin", version, ...(model ? { model_name: model } : {}) },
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
    // ATIF requires a version, which Devin's database does not keep: the one installed here.
    agent: { name: "devin", version, ...(model ? { model_name: model } : {}) },
    // Where it ran: the hooks and the sweep say so, and `identify` reads it back from here.
    extra: {
      devin_session: row.id,
      cwd: row.working_directory,
      ...(Array.isArray(folders) && folders.length > 0 ? { workspace_dirs: folders } : {}),
      started_at: new Date(row.created_at * 1000).toISOString(),
    },
    steps: main.steps,
    ...(subagents.length > 0 ? { subagent_trajectories: subagents } : {}),
  };
}

/** One session, rebuilt, and when it last changed, for a hook that names only the session
 * (`HookCapture.read`). Throws when Devin keeps no such session (yet). */
export function readDevinSession(
  host: CaptureHost,
  key: string,
): { transcript: string; changedMs: number } {
  const path = devinDatabasePath(host);
  if (!existsSync(path)) throw new Error(`Devin keeps no session database at ${path}`);
  const db = open(path);
  try {
    const row = db
      .query<SessionRow, [string]>(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`)
      .get(devinSessionName(key));
    if (!row) throw new Error(`no Devin session ${devinSessionName(key)} in ${path}`);
    const version = devinVersion(host) ?? "unknown";
    return {
      transcript: JSON.stringify(document(db, row, key, version)),
      changedMs: changedMs(row),
    };
  } finally {
    db.close();
  }
}

/** Devin's sessions that changed at or after `sinceMs`, for the sweep. None when Devin keeps no
 * database here. */
export function storedDevinSessions(host: CaptureHost, sinceMs: number): StoredSession[] {
  const path = devinDatabasePath(host);
  if (!existsSync(path)) return [];
  const db = open(path);
  let rows: SessionRow[];
  try {
    rows = db
      .query<SessionRow, []>(`SELECT ${SESSION_COLUMNS} FROM sessions s`)
      .all()
      .filter((row) => changedMs(row) >= sinceMs);
  } finally {
    db.close();
  }
  const install = rows.length > 0 ? devinInstall(host) : "";
  return rows.map((row) => {
    const key = devinSessionKey(row.id, host, install);
    return {
      info: {
        session_id: key,
        cwd: row.working_directory,
        started_at: new Date(row.created_at * 1000).toISOString(),
      },
      updatedMs: changedMs(row),
      transcript: (copy?: string) => {
        const fresh = open(path);
        try {
          const now = fresh
            .query<SessionRow, [string]>(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`)
            .get(row.id);
          const version = devinVersion(host) ?? "unknown";
          const built = JSON.stringify(document(fresh, now ?? row, key, version));
          return copy === built ? copy : built;
        } finally {
          fresh.close();
        }
      },
    };
  });
}
