/** The Devin Cloud poller: a `type = "devin-cloud"` source.
 *
 * A source holds one member's personal access token and one Devin organization. Each poll asks
 * `/v3/self` who the token is, lists the organization's sessions over ACP, and keeps those the
 * member started. A session with new activity (`sortUpdatedAt`; Devin's suspensions and web views
 * move only `updatedAt`) that is not running is replayed from its start, converted to the ATIF
 * document the `devin` format reads, and sent whole with `replace`: the pipeline appends it when
 * it extends what is stored and rewrites the session when it does not. A child session (one
 * Devin started) names its parent.
 *
 * The checkpoint keeps, per session, the activity last handled, the revision sent and whether its
 * outputs were whole; the window the listing starts at, which moves only once every listed
 * session was handled; and the sessions to read again (running, failed, or sent without some
 * output). A session whose repository the org excludes is passed over for good: Devin replays a
 * whole session, so one read after the entry goes would bring back what was written while it
 * was excluded. */

import {
  apiUrlOverride,
  type Connector,
  type ConnectorContext,
  type Cursor,
  normalizeRemote,
  repoLabel,
  secretValue,
  serviceEnvelopeIdentity,
} from "@seshi/kit";
import { type Claims, ENVELOPE_SCHEMA, type Envelope } from "@seshi/model";
import {
  AcpClient,
  acpUrl,
  DevinAuthError,
  devinSelf,
  devinSessionOwner,
  type ListedSession,
  type Replay,
  type SocketFactory,
} from "./acp";
import { convertSession, linkedKeys, namedRepos, parentOf } from "./convert";

export const DEVIN_CLOUD_SOURCE = "devin-cloud";
const DEVIN_FORMAT_ID = "devin";
const DEFAULT_API = "https://api.devin.ai";

const DAY = 86_400_000;
/** A session untouched this long leaves the checkpoint, unless it is excluded: that mark stays. */
const PRUNE_AFTER_MS = 90 * DAY;
/** How far behind the newest activity seen the next listing starts, for clocks and pages that
 * disagree by a little. */
const OVERLAP_MS = 5 * 60_000;
/** Polls a session sent without some of its output is read again for, before what it has is
 * kept as it is. */
const OUTPUT_ATTEMPTS = 5;

/** The fields of a `type = "devin-cloud"` source this connector reads (`devinCloudSource` in
 * `@seshi/config`; durations in milliseconds). */
export interface DevinCloudSourceConfig {
  token: string;
  org_id: string;
  api_url: string;
  lookback: number;
  max_sessions: number;
  full_output: boolean;
}

export function readDevinCloudConfig(
  raw: Readonly<Record<string, unknown>>,
): DevinCloudSourceConfig {
  const lookback = raw.lookback ?? 25 * 3_600_000;
  if (typeof lookback !== "number" || !Number.isFinite(lookback) || lookback <= 0) {
    throw new Error("the devin-cloud source's lookback is not a duration");
  }
  const max = raw.max_sessions ?? 20;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 200) {
    throw new Error("the devin-cloud source's max_sessions must be 1 to 200");
  }
  if (typeof raw.org_id !== "string" || !/^org-[A-Za-z0-9]+$/.test(raw.org_id)) {
    throw new Error("the devin-cloud source needs org_id, a Devin organization id (org-…)");
  }
  return {
    token: secretValue(raw.token, DEVIN_CLOUD_SOURCE, "token"),
    org_id: raw.org_id,
    api_url: apiUrlOverride(raw.api_url, DEVIN_CLOUD_SOURCE, "the token") ?? DEFAULT_API,
    lookback,
    max_sessions: max,
    full_output: raw.full_output !== false,
  };
}

interface SessionEntry {
  /** The session's `sortUpdatedAt` when it was last handled. */
  seen?: string;
  /** The revision last sent, and whether every output of it was whole. */
  revision?: string;
  complete?: boolean;
  /** Polls it was read again for want of an output. */
  tries?: number;
  /** The exclude entry that passed it over: it is never read again. */
  excluded?: string;
  /** The repositories it names (its parent's too), which a child session it starts inherits. */
  repos?: string[];
  /** When the entry last changed, for pruning. */
  at: string;
}

export interface DevinCloudCursor {
  v: 1;
  /** Where the next listing starts (`cognition.ai/updatedAfter`). */
  window?: string;
  sessions: Record<string, SessionEntry>;
  /** Sessions to read again: running, failed, or sent without some output. */
  pending: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The checkpoint as this connector wrote it; null before the first run. */
export function readDevinCloudCursor(raw: Cursor | null): DevinCloudCursor {
  if (raw === null) return { v: 1, sessions: {}, pending: [] };
  const problem = (why: string) =>
    new Error(`the devin-cloud checkpoint is not one this version wrote (${why})`);
  if (raw.v !== 1) throw problem(`version ${JSON.stringify(raw.v)}`);
  if (!isObject(raw.sessions)) throw problem("sessions");
  const sessions: Record<string, SessionEntry> = {};
  for (const [id, value] of Object.entries(raw.sessions)) {
    if (!isObject(value) || typeof value.at !== "string") throw problem(`session ${id}`);
    const entry: SessionEntry = { at: value.at };
    for (const key of ["seen", "revision", "excluded"] as const) {
      if (typeof value[key] === "string") entry[key] = value[key] as string;
    }
    if (typeof value.complete === "boolean") entry.complete = value.complete;
    if (typeof value.tries === "number") entry.tries = value.tries;
    if (Array.isArray(value.repos)) {
      entry.repos = value.repos.filter((r): r is string => typeof r === "string");
    }
    sessions[id] = entry;
  }
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter((p): p is string => typeof p === "string")
    : [];
  return {
    v: 1,
    ...(typeof raw.window === "string" ? { window: raw.window } : {}),
    sessions,
    pending,
  };
}

/** `seshi reprocess --source <id> --since …`: every session with activity since then is read
 * and sent again. Excluded sessions stay passed over. */
export function rewindDevinCloud(cursor: Cursor | null, since: Date): Cursor {
  let current: DevinCloudCursor;
  try {
    current = readDevinCloudCursor(cursor);
  } catch {
    current = { v: 1, sessions: {}, pending: [] };
  }
  const from = since.getTime();
  if (!current.window || Date.parse(current.window) > from) current.window = since.toISOString();
  for (const entry of Object.values(current.sessions)) {
    if (
      entry.excluded === undefined &&
      entry.seen !== undefined &&
      Date.parse(entry.seen) >= from
    ) {
      delete entry.seen;
      delete entry.revision;
      delete entry.complete;
    }
  }
  return current as unknown as Cursor;
}

/** A repository Devin names, as the org's lists are matched against it. A bare `owner/name`
 * (Devin's usual form) is matched as on each common Git host too, so an entry that names the host
 * still applies: for exclusion and redaction, a match too many is the safe side. */
export function matchable(repos: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of repos) {
    out.add(raw);
    if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
      for (const host of ["github.com", "gitlab.com", "bitbucket.org"]) out.add(`${host}/${raw}`);
    }
  }
  return [...out];
}

/** The session's repository, `host/owner/name`, when Devin names one with its host. */
export function repoOf(repos: readonly string[]): string | undefined {
  for (const raw of repos) {
    const remote = normalizeRemote(raw.includes("://") ? raw : `https://${raw}`);
    if (remote && /^[^/]+\.[^/]+\//.test(remote)) return repoLabel(remote);
  }
  return undefined;
}

/** When the session was last active: `sortUpdatedAt`, which Devin's suspensions and web views
 * leave alone; `updatedAt` where Devin gives none. */
const activity = (s: ListedSession) => s.sortUpdatedAt ?? s.updatedAt;
const later = (a: string | undefined, b: string | undefined) =>
  a !== undefined && (b === undefined || Date.parse(a) > Date.parse(b));
/** Downloads of one session's linked files at a time. */
const DOWNLOADS_AT_ONCE = 4;

export interface DevinCloudConnectorOptions {
  socket?: SocketFactory;
  /** How long one ACP request may go unanswered (default 60 s). */
  timeoutMs?: number;
}

interface Tally {
  listed: number;
  read: number;
  stored: number;
  unchanged: number;
  filtered: number;
  dropped: number;
  refused: number;
  running: number;
  excluded: number;
  partial: number;
  errors: number;
}

export function devinCloudConnector(options: DevinCloudConnectorOptions = {}): Connector {
  return {
    kind: DEVIN_CLOUD_SOURCE,

    async run(ctx: ConnectorContext) {
      const config = readDevinCloudConfig(ctx.source.config);
      const cursor = readDevinCloudCursor(ctx.checkpoint.read());
      const id = ctx.source.id;
      const now = ctx.now().getTime();
      const save = () => ctx.checkpoint.write(cursor as unknown as Cursor);
      const tally: Tally = {
        listed: 0,
        read: 0,
        stored: 0,
        unchanged: 0,
        filtered: 0,
        dropped: 0,
        refused: 0,
        running: 0,
        excluded: 0,
        partial: 0,
        errors: 0,
      };

      // Who the token is: a refused or non-member token fails the poll.
      const self = await devinSelf(config.api_url, config.token, (input, init) =>
        ctx.fetch(input, init),
      );
      const client = await AcpClient.connect({
        url: acpUrl(config.api_url),
        token: config.token,
        signal: ctx.signal,
        ...(options.socket ? { socket: options.socket } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });

      let more = false;
      try {
        const since = cursor.window ?? new Date(now - config.lookback).toISOString();
        const listed = await client.listSessions({
          "cognition.ai/orgIds": [config.org_id],
          "cognition.ai/updatedAfter": since,
          "cognition.ai/archivedStatus": "ALL",
        });
        const pending = new Set(cursor.pending);
        // The member's own sessions in this organization, and nothing else: another member's
        // session is never read, whatever the token could see.
        const mine = listed.filter(
          (s) => s.orgId === config.org_id && s.creatorUserId === self.user_id,
        );
        tally.listed = mine.length;
        const candidates = mine
          .filter((s) => {
            const entry = cursor.sessions[s.sessionId];
            if (entry?.excluded !== undefined) return false;
            return pending.has(s.sessionId) || entry === undefined || entry.seen !== activity(s);
          })
          .sort((a, b) => Date.parse(activity(a) ?? "") - Date.parse(activity(b) ?? "") || 0);
        let newest = cursor.window;
        let budget = config.max_sessions;
        let settled = true;
        const fetcher = (input: string, init?: RequestInit) => ctx.fetch(input, init);

        // A child session Devin started follows its parent: read after it, left out with it,
        // and matched by its repositories too.
        const queue = [...candidates];
        const queued = new Set(queue.map((s) => s.sessionId));
        const handled = new Set<string>();
        /** A child's replay, kept while it waits behind its parent in this poll. */
        const behindParent = new Map<string, Replay>();
        type Verdict = { excluded: string } | { repos: string[] } | "later" | "wait";
        const parentVerdict = async (parent: string, child: string): Promise<Verdict> => {
          const known = cursor.sessions[parent];
          if (known?.excluded !== undefined) return { excluded: known.excluded };
          if (queued.has(parent) && !handled.has(parent)) {
            return behindParent.has(child) ? "wait" : "later";
          }
          if (known?.repos !== undefined) return { repos: known.repos };
          // Read this poll and failed: the child waits for it.
          if (handled.has(parent)) return "wait";
          // Not read by this source yet. Only a session the member started is read, for the
          // repositories it names; another's is never opened.
          const owner = await devinSessionOwner(
            config.api_url,
            config.token,
            config.org_id,
            parent,
            fetcher,
          );
          if (owner !== self.user_id) return { repos: [] };
          tally.read++;
          const read = await client.replay(parent);
          const repos = namedRepos(read.updates, read.session);
          const by = ctx.excludedBy?.(matchable(repos));
          if (by !== undefined) {
            tally.excluded++;
            ctx.excluded?.();
            ctx.log.info(
              `session ${parent}: not stored, the org excludes ${by} ([capture] exclude)`,
            );
          }
          // Kept, so its other children need not read it again; it is still read in full once
          // it has activity in the listing.
          const at = ctx.now().toISOString();
          cursor.sessions[parent] =
            by !== undefined ? { excluded: by, at } : { ...known, repos, at };
          return by !== undefined ? { excluded: by } : { repos };
        };

        while (queue.length > 0) {
          const session = queue.shift() as ListedSession;
          ctx.signal.throwIfAborted();
          const key = session.sessionId;
          const known = cursor.sessions[key];
          const entry: SessionEntry = known ? { ...known } : { at: ctx.now().toISOString() };
          entry.at = ctx.now().toISOString();

          const exclude = async (by: string) => {
            tally.excluded++;
            ctx.excluded?.();
            ctx.log.info(`session ${key}: not stored, the org excludes ${by} ([capture] exclude)`);
            // On `entry` itself, which is what the session's handling saves last.
            for (const field of ["seen", "revision", "complete", "tries"] as const)
              delete entry[field];
            entry.excluded = by;
            cursor.sessions[key] = entry;
            pending.delete(key);
            handled.add(key);
            await save();
          };
          // Before anything of the session is read: an excluded one never enters seshi.
          const excludedBy = ctx.excludedBy?.(matchable(session.repos));
          if (excludedBy !== undefined) {
            await exclude(excludedBy);
            continue;
          }
          if (session.statusEnum === "running") {
            tally.running++;
            pending.add(key);
            continue;
          }
          const kept = behindParent.get(key);
          if (kept === undefined) {
            if (budget <= 0) {
              more = true;
              settled = false;
              break;
            }
            budget--;
            tally.read++;
          }
          let deferred = false;
          try {
            const replay = kept ?? (await client.replay(key));
            let inherited: string[] = [];
            const parent = parentOf(replay.updates);
            if (parent !== undefined) {
              const verdict = await parentVerdict(parent, key);
              if (verdict === "later") {
                behindParent.set(key, replay);
                queue.push(session);
                deferred = true;
                continue;
              }
              behindParent.delete(key);
              if (verdict === "wait") {
                ctx.log.info(`session ${key}: waits for its parent ${parent} to be read`);
                pending.add(key);
                continue;
              }
              if ("excluded" in verdict) {
                await exclude(verdict.excluded);
                continue;
              }
              inherited = verdict.repos;
            }
            // The replay can name repositories the listing did not: checked before anything
            // more of the session is read or any of it stored.
            const repos = [
              ...new Set([
                ...session.repos,
                ...namedRepos(replay.updates, replay.session),
                ...inherited,
              ]),
            ];
            const excludedNow = ctx.excludedBy?.(matchable(repos));
            if (excludedNow !== undefined) {
              await exclude(excludedNow);
              continue;
            }
            entry.repos = repos;
            const keys = config.full_output ? linkedKeys(replay.updates) : [];
            const contents = new Map<string, string>();
            if (keys.length > 0) {
              try {
                const urls = await client.resourceUrls(key, keys);
                for (let i = 0; i < urls.length; i += DOWNLOADS_AT_ONCE) {
                  await Promise.all(
                    urls.slice(i, i + DOWNLOADS_AT_ONCE).map(async ({ url, headers }, j) => {
                      if (!url) return;
                      const res = await ctx.fetch(url, { headers });
                      if (res.ok) contents.set(keys[i + j] as string, await res.text());
                    }),
                  );
                }
              } catch (err) {
                if (ctx.signal.aborted) throw err;
                ctx.log.warn(
                  `session ${key}: its full outputs could not be read: ${(err as Error).message}`,
                );
              }
            }
            const converted = convertSession(key, replay.updates, replay.session, contents, {
              owner: self.user_id,
              downloads: config.full_output,
            });
            const steps = converted.document.steps as unknown[];
            const same =
              converted.revision === entry.revision && converted.complete === entry.complete;
            if (steps.length === 0 || converted.revision === undefined || same) {
              tally.unchanged++;
            } else {
              const repo = repoOf(repos);
              const redactToolCalls = ctx.toolCallsRedactedBy?.(matchable(repos));
              const claims: Claims = { account_ids: { devin: self.user_id } };
              if (self.user_name) claims.name = self.user_name;
              if (converted.ownerEmail && converted.ownerEmail.length <= 320) {
                claims.email = converted.ownerEmail;
              }
              const where = `${key}@${converted.revision}${converted.complete ? "" : "~cut"}`;
              const envelope: Envelope = {
                schema: ENVELOPE_SCHEMA,
                source: DEVIN_CLOUD_SOURCE,
                source_id: id,
                format: DEVIN_FORMAT_ID,
                session_key: key,
                payload: {
                  kind: "log",
                  encoding: "json",
                  text: JSON.stringify(converted.document),
                  offset: 0,
                },
                // Whole every time: appended when it extends what is stored, rewritten when not.
                replace: true,
                ...serviceEnvelopeIdentity(id),
                claims,
                idempotency_key: `devin-cloud:${where}`,
                provenance: { cursor: where },
                received_at: ctx.now().toISOString(),
                ...(converted.parent ? { parent_session_id: converted.parent } : {}),
                ...(repo ? { repo, project: repo.split("/").at(-1) } : {}),
              };
              const outcome = await ctx.submit(
                envelope,
                redactToolCalls !== undefined ? { redactToolCalls } : undefined,
              );
              if (outcome.status === "failed") {
                // A refusal is final for this revision; a later change is sent again.
                tally.refused++;
                ctx.log.error(`session ${key}: refused (${outcome.code}: ${outcome.message})`);
                entry.revision = converted.revision;
                entry.complete = converted.complete;
              } else if (outcome.status === "filtered") {
                // Too short to keep yet: sent again when it changes.
                tally.filtered++;
                delete entry.revision;
                delete entry.complete;
              } else {
                if (outcome.status === "dropped") tally.dropped++;
                else if (outcome.status === "unchanged") tally.unchanged++;
                else tally.stored++;
                entry.revision = converted.revision;
                entry.complete = converted.complete;
              }
            }
            if (converted.complete) {
              pending.delete(key);
              delete entry.tries;
            } else {
              // Read again for its outputs, a few polls, then kept as it is.
              tally.partial++;
              entry.tries = (entry.tries ?? 0) + 1;
              if (entry.tries < OUTPUT_ATTEMPTS) pending.add(key);
              else {
                pending.delete(key);
                entry.complete = true;
              }
            }
            const seen = activity(session);
            if (seen) entry.seen = seen;
          } catch (err) {
            if (ctx.signal.aborted || err instanceof DevinAuthError) throw err;
            tally.errors++;
            pending.add(key);
            ctx.log.error(`session ${key}: ${(err as Error).message}; read again next poll`);
          } finally {
            if (!deferred) {
              handled.add(key);
              cursor.sessions[key] = entry;
              cursor.pending = [...pending];
              await save();
            }
          }
        }

        // The window moves only once every listed session was handled, and never past a
        // session still to be read again.
        if (settled) {
          for (const s of mine) {
            const at = activity(s);
            if (later(at, newest)) newest = at;
          }
          let waiting: string | undefined;
          for (const s of mine) {
            const at = activity(s);
            if (pending.has(s.sessionId) && at && (waiting === undefined || later(waiting, at))) {
              waiting = at;
            }
          }
          const upTo = waiting !== undefined && later(newest, waiting) ? waiting : newest;
          if (upTo) {
            const next = new Date(Date.parse(upTo) - OVERLAP_MS).toISOString();
            if (later(next, cursor.window)) cursor.window = next;
          }
          // A session to read again stays listed, the window never passing it; one no longer
          // listed was deleted, or left the organization.
          const listedIds = new Set(mine.map((s) => s.sessionId));
          for (const id of [...pending]) if (!listedIds.has(id)) pending.delete(id);
        }
        cursor.pending = [...pending];
      } finally {
        client.close();
      }

      let pruned = false;
      for (const [key, entry] of Object.entries(cursor.sessions)) {
        if (entry.excluded === undefined && Date.parse(entry.at) < now - PRUNE_AFTER_MS) {
          delete cursor.sessions[key];
          pruned = true;
        }
      }
      if (pruned) cursor.pending = cursor.pending.filter((key) => key in cursor.sessions);
      await save();

      const parts = [
        `read ${tally.read} of the member's ${tally.listed} listed session(s)`,
        `stored ${tally.stored}`,
      ];
      if (tally.unchanged) parts.push(`${tally.unchanged} unchanged`);
      if (tally.filtered) parts.push(`${tally.filtered} too short to keep yet`);
      if (tally.dropped) parts.push(`${tally.dropped} dropped by review`);
      if (tally.running) parts.push(`${tally.running} still running`);
      if (tally.partial) parts.push(`${tally.partial} sent without some output, read again`);
      if (tally.refused) parts.push(`${tally.refused} refused (see sync failed)`);
      if (tally.excluded)
        parts.push(`${tally.excluded} not read: the org excludes their repository`);
      if (tally.errors) parts.push(`${tally.errors} failed, read again next poll`);
      if (more) parts.push("more next poll");
      ctx.log.info(parts.join("; "));
      return more ? { more: true } : {};
    },

    rewind: (cursor, since) => rewindDevinCloud(cursor, since),
  };
}

export const DEVIN_CLOUD_CONNECTOR: Connector = devinCloudConnector();
