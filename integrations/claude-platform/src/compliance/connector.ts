/** The Compliance API poller: a `type = "claude-compliance"` source.
 *
 * Each poll lists the remote sessions created within `lookback` (threads in Claude's projects,
 * Cowork in the cloud, Claude Tag) and reads the transcript of each whose `updated_at` moved since
 * the last poll. The API has no `updated_at` filter, so the list is read whole every poll.
 *
 * A session's log holds one line per message (`claude-compliance-api`). Messages the session
 * gained after the last one stored are appended; when the last one stored is no longer in the
 * transcript (the API rewrote its history), the whole transcript is sent again, replacing it.
 *
 * The checkpoint keeps, per session: the `updated_at` it last read, the last message stored, the
 * log's length, and when the session was created (entries older than `lookback` leave it). */

import { createHash } from "node:crypto";
import {
  abortableSleep,
  apiUrlOverride,
  type Connector,
  type ConnectorContext,
  type Cursor,
  secretValue,
  serviceEnvelopeIdentity,
} from "@seshi/kit";
import { type Claims, ENVELOPE_SCHEMA, type Envelope } from "@seshi/model";
import { ComplianceApi, ComplianceApiError, type RemoteSession } from "./api";
import { CLAUDE_COMPLIANCE_API, type ComplianceMessage, messageLine } from "./format";

export const CLAUDE_COMPLIANCE_SOURCE = "claude-compliance";

const DAY = 86_400_000;

/** The fields of a `type = "claude-compliance"` source this connector reads
 * (`claudeComplianceSource` in `@seshi/config`; durations in milliseconds). */
export interface ClaudeComplianceSourceConfig {
  api_key: string;
  api_url?: string;
  lookback: number;
  product_surfaces: string[];
  organization_ids: string[];
  user_ids: string[];
  max_sessions: number;
}

interface SessionEntry {
  /** The session's `updated_at` when it was last read. */
  updated?: string;
  /** When the session was created: an entry older than `lookback` leaves the checkpoint. */
  created?: string;
  /** The last message stored. */
  last?: string;
  /** A hash of the last message as it was stored: when the API's copy differs (it was still
   * being written), the session is sent whole again. */
  hash?: string;
  /** Bytes of the session's log: where the next message's line is appended. */
  bytes: number;
  /** The stored session is not what the checkpoint says: the next read sends it whole. */
  replace?: boolean;
  /** How many times the session was replaced, so each replace has a key of its own. */
  gen?: number;
  /** Reads or stores that failed in a row, and when to try again (backing off). */
  fails?: number;
  retry?: string;
}

const BACKOFF_FIRST = 5 * 60_000;

/** A message's hash, to tell whether the stored copy is still the API's. */
export function messageHash(message: ComplianceMessage): string {
  return createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 32);
}

export interface ClaudeComplianceCursor {
  v: 1;
  sessions: Record<string, SessionEntry>;
}

export interface ClaudeComplianceConnectorOptions {
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  backoffMs?: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function stringList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || v === "")) {
    throw new Error(`the claude-compliance source's ${field} must be a list of strings`);
  }
  return raw as string[];
}

/** The source's config, checked: what the connector needs, the key revealed. */
export function readClaudeComplianceConfig(
  raw: Readonly<Record<string, unknown>>,
): ClaudeComplianceSourceConfig {
  const lookback = raw.lookback ?? 30 * DAY;
  if (typeof lookback !== "number" || !Number.isFinite(lookback) || lookback <= 0) {
    throw new Error("the claude-compliance source's lookback is not a duration");
  }
  const max = raw.max_sessions ?? 50;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 1000) {
    throw new Error("the claude-compliance source's max_sessions must be 1 to 1000");
  }
  const userIds = stringList(raw.user_ids, "user_ids");
  if (userIds.length > 10) {
    throw new Error("the claude-compliance source's user_ids holds at most 10 (the API's limit)");
  }
  const url = apiUrlOverride(raw.api_url, CLAUDE_COMPLIANCE_SOURCE, "the key");
  return {
    api_key: secretValue(raw.api_key, CLAUDE_COMPLIANCE_SOURCE, "api_key"),
    ...(url ? { api_url: url } : {}),
    lookback,
    product_surfaces: stringList(raw.product_surfaces, "product_surfaces"),
    organization_ids: stringList(raw.organization_ids, "organization_ids"),
    user_ids: userIds,
    max_sessions: max,
  };
}

/** The checkpoint as this connector wrote it; empty before the first run. Another shape is
 * refused, so a source never silently starts over and appends messages twice. */
export function readClaudeComplianceCursor(raw: Cursor | null): ClaudeComplianceCursor {
  if (raw === null) return { v: 1, sessions: {} };
  const problem = (why: string) =>
    new Error(`the claude-compliance checkpoint is not one this version wrote (${why})`);
  if (raw.v !== 1) throw problem(`version ${JSON.stringify(raw.v)}`);
  if (!isObject(raw.sessions)) throw problem("sessions");
  const sessions: Record<string, SessionEntry> = {};
  for (const [id, value] of Object.entries(raw.sessions)) {
    if (!isObject(value) || typeof value.bytes !== "number" || value.bytes < 0) {
      throw problem(`session ${id}`);
    }
    const entry: SessionEntry = { bytes: value.bytes };
    if (typeof value.updated === "string") entry.updated = value.updated;
    if (typeof value.created === "string") entry.created = value.created;
    if (typeof value.last === "string") entry.last = value.last;
    if (value.replace === true) entry.replace = true;
    if (typeof value.hash === "string") entry.hash = value.hash;
    if (typeof value.gen === "number" && value.gen >= 0) entry.gen = value.gen;
    if (typeof value.fails === "number" && value.fails > 0) entry.fails = value.fails;
    if (typeof value.retry === "string") entry.retry = value.retry;
    sessions[id] = entry;
  }
  return { v: 1, sessions };
}

/** Read every session again from its start, replacing what is stored (`seshi reprocess`). */
export function rewindClaudeCompliance(cursor: Cursor | null): Cursor {
  let current: ClaudeComplianceCursor;
  try {
    current = readClaudeComplianceCursor(cursor);
  } catch {
    current = { v: 1, sessions: {} };
  }
  for (const entry of Object.values(current.sessions)) {
    delete entry.updated;
    delete entry.fails;
    delete entry.retry;
    if (entry.bytes > 0) entry.replace = true;
  }
  return current as unknown as Cursor;
}

/** Who the session belongs to in Claude, as claims; the owner stays `svc:<id>` (X5.4). A Claude
 * Tag session (or an agent's) is the person who started it; any other is its user. Each field
 * falls back to the other person when the first has none. */
export function sessionClaims(session: RemoteSession): Claims | undefined {
  const tag = session.product_surface === "claude_tag" || Boolean(session.agent_id);
  const people = (
    tag ? [session.started_by_user, session.user] : [session.user, session.started_by_user]
  ).filter((p) => p !== null && p !== undefined);
  const pick = (field: "email_address" | "id") => {
    for (const p of people) {
      const value = p?.[field];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
    return "";
  };
  const claims: Claims = {};
  const email = pick("email_address");
  if (email !== "" && email.length <= 320) claims.email = email;
  const id = pick("id");
  if (id !== "" && id.length <= 256) claims.account_ids = { anthropic: id };
  return Object.keys(claims).length > 0 ? claims : undefined;
}

/** Labels saying where in Claude the session ran. */
export function sessionLabels(session: RemoteSession): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  if (session.product_surface) labels["claude.surface"] = session.product_surface;
  if (session.claude_project_id) labels["claude.project"] = session.claude_project_id;
  if (session.scheduled_task_id) labels["claude.scheduled_task"] = session.scheduled_task_id;
  if (session.agent_id) labels["claude.agent"] = session.agent_id;
  return Object.keys(labels).length > 0 ? labels : undefined;
}

/** What to send of `messages` after `entry`: the messages after the last one stored, or all of
 * them, replacing the session, when that one is gone. */
export function plan(
  entry: SessionEntry | undefined,
  messages: readonly ComplianceMessage[],
): { messages: readonly ComplianceMessage[]; offset: number; replace: boolean } {
  if (entry && !entry.replace && entry.bytes > 0 && entry.last !== undefined) {
    const at = messages.findIndex((m) => m.id === entry.last);
    const same = at >= 0 && (entry.hash === undefined || entry.hash === messageHash(messages[at]));
    if (same) return { messages: messages.slice(at + 1), offset: entry.bytes, replace: false };
  }
  return { messages, offset: 0, replace: (entry?.bytes ?? 0) > 0 || entry?.replace === true };
}

/** A failed read or store: try the session again later, waiting longer each time (5 min,
 * doubling, at most a day), so a session that keeps failing never holds up the others. */
function backOff(entry: SessionEntry, now: number): SessionEntry {
  const fails = (entry.fails ?? 0) + 1;
  const wait = Math.min(BACKOFF_FIRST * 2 ** Math.min(fails - 1, 20), DAY);
  return { ...entry, fails, retry: new Date(now + wait).toISOString() };
}

interface Tally {
  sessions: number;
  stored: number;
  filtered: number;
  refused: number;
  missing: number;
  skipped: number;
}

export function claudeComplianceConnector(
  options: ClaudeComplianceConnectorOptions = {},
): Connector {
  return {
    kind: CLAUDE_COMPLIANCE_SOURCE,

    rewind: (cursor) => rewindClaudeCompliance(cursor),

    async run(ctx: ConnectorContext) {
      const config = readClaudeComplianceConfig(ctx.source.config);
      const cursor = readClaudeComplianceCursor(ctx.checkpoint.read());
      const api = new ComplianceApi({
        apiKey: config.api_key,
        ...(config.api_url ? { baseUrl: config.api_url } : {}),
        fetch: (input, init) => ctx.fetch(input, init),
        signal: ctx.signal,
        sleep: options.sleep ?? abortableSleep,
        ...(options.backoffMs !== undefined ? { backoffMs: options.backoffMs } : {}),
      });
      const id = ctx.source.id;
      const now = ctx.now().getTime();
      const since = new Date(now - config.lookback).toISOString();
      const tally: Tally = {
        sessions: 0,
        stored: 0,
        filtered: 0,
        refused: 0,
        missing: 0,
        skipped: 0,
      };
      const surfaces = new Set(config.product_surfaces);

      const listed = await api.listSessions({
        since,
        organizationIds: config.organization_ids,
        userIds: config.user_ids,
      });
      // Oldest first: a poll cut short by max_sessions leaves the newest for the next one.
      const due = listed
        .filter((s) => surfaces.size === 0 || surfaces.has(s.product_surface ?? ""))
        .filter((s) => s.status !== "pending")
        .filter((s) => {
          const known = cursor.sessions[s.id];
          if (known?.retry !== undefined && Date.parse(known.retry) > now) return false;
          return !known || known.updated === undefined || known.updated !== s.updated_at;
        })
        .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
      let more = false;

      for (const session of due) {
        ctx.signal.throwIfAborted();
        if (tally.sessions >= config.max_sessions) {
          more = true;
          break;
        }
        tally.sessions++;
        const known = cursor.sessions[session.id];
        let messages: ComplianceMessage[] | undefined;
        try {
          messages = await api.messages(session.id);
        } catch (err) {
          if (err instanceof ComplianceApiError && (err.status === 401 || err.status === 403)) {
            throw err;
          }
          const entry = backOff(known ?? { bytes: 0 }, now);
          if (session.created_at) entry.created = session.created_at;
          ctx.log.error(
            `session ${session.id}: ${(err as Error).message}; read again after ${entry.retry}`,
          );
          cursor.sessions[session.id] = entry;
          await ctx.checkpoint.write(cursor as unknown as Cursor);
          continue;
        }
        const entry: SessionEntry = known ? { ...known } : { bytes: 0 };
        delete entry.fails;
        delete entry.retry;
        if (session.created_at) entry.created = session.created_at;
        if (messages === undefined || messages.length === 0) {
          // Pending, deleted since it was listed, or nothing said yet: read it when it changes.
          tally.missing++;
          if (session.updated_at) entry.updated = session.updated_at;
          cursor.sessions[session.id] = entry;
          await ctx.checkpoint.write(cursor as unknown as Cursor);
          continue;
        }
        const send = plan(known, messages);
        const lastMessage = messages.at(-1) as ComplianceMessage;
        const lastId = lastMessage.id;
        if (send.messages.length === 0) {
          tally.skipped++;
          if (session.updated_at) entry.updated = session.updated_at;
          cursor.sessions[session.id] = entry;
          await ctx.checkpoint.write(cursor as unknown as Cursor);
          continue;
        }
        // Each replace is a new key: an earlier one with the same last message (an earlier
        // reprocess, a recovery) must not answer for it.
        if (send.replace) entry.gen = (entry.gen ?? 0) + 1;
        const text = send.messages.map((m) => messageLine(session.id, m)).join("");
        const claims = sessionClaims(session);
        const labels = sessionLabels(session);
        const where = `${session.id}/${lastId}`;
        const envelope: Envelope = {
          schema: ENVELOPE_SCHEMA,
          source: CLAUDE_COMPLIANCE_SOURCE,
          source_id: id,
          format: CLAUDE_COMPLIANCE_API,
          session_key: session.id,
          payload: { kind: "log", encoding: "jsonl", text, offset: send.offset },
          ...(send.replace ? { replace: true } : {}),
          ...serviceEnvelopeIdentity(id),
          ...(claims ? { claims } : {}),
          ...(labels ? { labels } : {}),
          idempotency_key: `claude-compliance:${where}${send.replace ? `~replace${entry.gen}` : ""}`,
          provenance: { cursor: where },
          received_at: ctx.now().toISOString(),
        };
        const outcome = await ctx.submit(envelope);
        if (outcome.status === "failed" && outcome.code === "offset_mismatch") {
          // The stored session is not the length the checkpoint says: send it whole next poll.
          ctx.log.warn(
            `session ${session.id}: the stored log is not where the checkpoint says; sent whole next poll`,
          );
          cursor.sessions[session.id] = {
            bytes: 0,
            replace: true,
            ...(entry.gen !== undefined ? { gen: entry.gen } : {}),
            ...(entry.created ? { created: entry.created } : {}),
          };
          await ctx.checkpoint.write(cursor as unknown as Cursor);
          continue;
        }
        if (outcome.status === "failed") {
          // Refused: keep what is stored and read the session again later.
          tally.refused++;
          const failed = backOff(entry, now);
          ctx.log.error(
            `session ${session.id}: refused (${outcome.code}${"message" in outcome && outcome.message ? `: ${outcome.message}` : ""}); sent again after ${failed.retry}`,
          );
          cursor.sessions[session.id] = failed;
          await ctx.checkpoint.write(cursor as unknown as Cursor);
          continue;
        }
        if (session.updated_at) entry.updated = session.updated_at;
        if (outcome.status === "filtered") {
          // Nothing kept yet (too short, X4.10): the whole transcript goes again when it grows.
          tally.filtered++;
          entry.bytes = 0;
          delete entry.last;
          delete entry.hash;
          delete entry.replace;
        } else {
          tally.stored++;
          const total = "bytes_total" in outcome ? outcome.bytes_total : undefined;
          entry.bytes =
            typeof total === "number" ? total : send.offset + Buffer.byteLength(text, "utf8");
          entry.last = lastId;
          entry.hash = messageHash(lastMessage);
          delete entry.replace;
        }
        cursor.sessions[session.id] = entry;
        await ctx.checkpoint.write(cursor as unknown as Cursor);
      }

      // Sessions created before the window are no longer listed: their entries go.
      let pruned = false;
      for (const [key, entry] of Object.entries(cursor.sessions)) {
        if (entry.created !== undefined && Date.parse(entry.created) < now - config.lookback) {
          delete cursor.sessions[key];
          pruned = true;
        }
      }
      if (pruned) await ctx.checkpoint.write(cursor as unknown as Cursor);

      ctx.log.info(
        `${listed.length} sessions listed, ${tally.sessions} read: ${tally.stored} stored, ${tally.filtered} filtered, ${tally.refused} refused, ${tally.skipped} unchanged, ${tally.missing} without a transcript${more ? "; more next poll" : ""}`,
      );
      return more ? { more: true } : undefined;
    },
  };
}
