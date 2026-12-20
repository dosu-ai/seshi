/** The Devin Cloud poller: a `type = "devin-cloud"` source, one member's token in one Devin
 * organization. Each session of theirs with new activity is replayed whole and sent with
 * `replace`, which the pipeline appends when it extends what is stored.
 *
 * An excluded session stays out for good: Devin replays whole sessions, so reading one after the
 * entry goes would bring back what was written while it was excluded. */

import {
  apiUrlOverride,
  type Connector,
  type ConnectorContext,
  type Cursor,
  isJsonObject as isObject,
  normalizeRemote,
  repoLabel,
  secretValue,
  serviceEnvelopeIdentity,
} from "@seshi/kit";
import { type Claims, ENVELOPE_SCHEMA, type Envelope } from "@seshi/model";
import { AGENT } from "../capture";
import {
  AcpClient,
  acpUrl,
  DevinAuthError,
  DevinTimeoutError,
  devinSelf,
  devinSessionOwner,
  type ListedSession,
  quietFor,
  type Replay,
  type SocketFactory,
} from "./acp";
import { convertSession, linkedKeys, namedRepos, parentOf } from "./convert";
import { fingerprint } from "./json";

export const DEVIN_CLOUD_SOURCE = "devin-cloud";
const DEFAULT_API = "https://api.devin.ai";

const DAY = 86_400_000;
/** Prune scheduling data after this long. Exclusions and repo history must survive a replay. */
const PRUNE_AFTER_MS = 90 * DAY;
/** Margin behind the newest activity seen, for clocks that disagree a little. */
const OVERLAP_MS = 5 * 60_000;
/** Polls a session missing some output is read again for, before it is kept as it is. */
const OUTPUT_ATTEMPTS = 5;
/** Polls in a row a session's read may fail before it is let go until it has new activity: one
 * that always fails would hold the window, and take each poll's reads first. */
const READ_ATTEMPTS = 5;

/** The failure recorded for a session let go after `READ_ATTEMPTS` failed reads. */
export const READ_FAILED = "read_failed";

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
    full_output: raw.full_output === true,
  };
}

interface SessionEntry {
  /** The session's `sortUpdatedAt` when it was last handled. */
  seen?: string;
  revision?: string;
  complete?: boolean;
  tries?: number;
  /** Its reads that failed in a row. */
  failures?: number;
  /** Why it was let go after `READ_ATTEMPTS` failed reads: not read again until its activity
   * moves, nor as a parent with no repositories stored until a child's does. */
  unread?: string;
  /** The session whose read it waits for: its parent, or one further up. Kept when it is let
   * go with that one. */
  waits?: string;
  /** The exclude entry that passed it over: it is never read again. */
  excluded?: string;
  /** The repositories it names (its parent's too), which a child session it starts inherits. */
  repos?: string[];
  /** The first repository it names, shown for it and for a child that names none; null when it
   * names none. Unknown when an older version wrote the entry. */
  repo?: string | null;
  /** Observations before a replay and its parents are settled. They count
   * for policy but cannot satisfy a child’s need to read its parent. */
  observed?: string[];
  /** Its parent, once a read names one: settled before the session is read again. */
  parent?: string;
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

/** The checkpoint as this connector wrote it; null before the first run. */
export function readDevinCloudCursor(raw: Cursor | null): DevinCloudCursor {
  if (raw === null) return { v: 1, sessions: {}, pending: [] };
  const problem = (why: string) =>
    new Error(
      `the devin-cloud checkpoint is not one this version wrote (${why}); seshi reprocess without --since starts the source over, keeping the exclusions and repositories it can read`,
    );
  if (raw.v !== 1) throw problem(`version ${JSON.stringify(raw.v)}`);
  if (!isObject(raw.sessions)) throw problem("sessions");
  const sessions: Record<string, SessionEntry> = {};
  for (const [id, value] of Object.entries(raw.sessions)) {
    if (!isObject(value) || typeof value.at !== "string") throw problem(`session ${id}`);
    const entry: SessionEntry = { at: value.at };
    for (const key of ["seen", "revision", "excluded", "parent", "unread", "waits"] as const) {
      if (typeof value[key] === "string") entry[key] = value[key] as string;
    }
    if (typeof value.repo === "string" || value.repo === null) entry.repo = value.repo;
    if (typeof value.complete === "boolean") entry.complete = value.complete;
    if (typeof value.tries === "number") entry.tries = value.tries;
    if (typeof value.failures === "number") entry.failures = value.failures;
    if (value.excluded !== undefined && typeof value.excluded !== "string")
      throw problem(`exclusion for session ${id}`);
    for (const key of ["observed", "repos"] as const) {
      const repos = value[key];
      if (repos === undefined) continue;
      if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string"))
        throw problem(`repositories for session ${id}`);
      entry[key] = [...repos];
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
  const current = readDevinCloudCursor(cursor);
  const from = since.getTime();
  if (!current.window || Date.parse(current.window) > from) current.window = since.toISOString();
  for (const entry of Object.values(current.sessions)) {
    if (entry.excluded !== undefined) continue;
    // Any let go: a parent let go before `since` would hold back the children read again.
    delete entry.unread;
    if (entry.seen !== undefined && Date.parse(entry.seen) < from) continue;
    // Its failed reads too: a parent read only for its repositories has no activity to go by.
    delete entry.failures;
    delete entry.seen;
    delete entry.revision;
    delete entry.complete;
    delete entry.tries;
  }
  return current as unknown as Cursor;
}

/** `seshi reprocess --source <id>` without `--since`: the source starts over, keeping each
 * session's exclusion and the repositories it named, all it can read of them, even from a
 * checkpoint this version did not write. */
export function resetDevinCloud(cursor: Cursor | null): Cursor {
  const sessions: Record<string, SessionEntry> = {};
  for (const [id, value] of Object.entries(isObject(cursor?.sessions) ? cursor.sessions : {})) {
    if (!isObject(value)) continue;
    // An entry of unknown age goes to the archive on the next run.
    const at = typeof value.at === "string" ? value.at : new Date(0).toISOString();
    if (value.excluded !== undefined) {
      sessions[id] = { at, excluded: String(value.excluded) };
      continue;
    }
    const observed = [value.repos, value.observed]
      .flatMap((list) => (Array.isArray(list) ? list : [list]))
      .filter((r): r is string => typeof r === "string");
    if (observed.length) sessions[id] = { at, observed: [...new Set(observed)] };
  }
  return { v: 1, sessions, pending: [] };
}

/** A bare `owner/name` is matched as on each common host too: for exclusion and redaction, a
 * match too many is the safe side. */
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

/** The session's repository, `host/owner/name`. Devin names most as a bare `owner/name`, which
 * is taken as GitHub's, Devin's usual git host. */
export function repoOf(repos: readonly string[]): string | undefined {
  for (const raw of repos) {
    const named = /^[\w.-]+\/[\w.-]+$/.test(raw) ? `github.com/${raw}` : raw;
    const remote = normalizeRemote(named.includes("://") ? named : `https://${named}`);
    if (remote && /^[^/]+\.[^/]+\//.test(remote)) return repoLabel(remote);
  }
  return undefined;
}

/** `sortUpdatedAt`, which Devin's suspensions and web views leave alone; else `updatedAt`. */
const activity = (s: ListedSession) => s.sortUpdatedAt ?? s.updatedAt;
const later = (a: string | undefined, b: string | undefined) =>
  a !== undefined && (b === undefined || Date.parse(a) > Date.parse(b));
/** Downloads of one session's linked files at a time. */
const DOWNLOADS_AT_ONCE = 4;

/** A download longer than this keeps its start and end: seshi stores 2,500 characters of a tool
 * result, and a session is sent whole with each change. */
const DOWNLOAD_LIMIT = 1_000_000;

/** A download's text, at most `limit` characters held at once: a longer one keeps its two ends.
 * `alive` is called as each piece comes. */
export async function readCapped(
  res: Response,
  limit: number,
  alive: () => void = () => {},
): Promise<{ text: string; cut: boolean }> {
  const half = Math.max(1, Math.floor(limit / 2));
  let head = "";
  let tail = "";
  let total = 0;
  const take = (chunk: string) => {
    total += chunk.length;
    const toHead = head.length < half ? chunk.slice(0, half - head.length) : "";
    head += toHead;
    tail = (tail + chunk.slice(toHead.length)).slice(-half);
  };
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      alive();
      take(done ? decoder.decode() : decoder.decode(value, { stream: true }));
      if (done) break;
    }
  } else take(await res.text());
  const left = total - head.length - tail.length;
  if (left === 0) return { text: head + tail, cut: false };
  return { text: `${head}\n… [${left} characters left out]\n${tail}`, cut: true };
}

/** A new connection could not be opened: no session is charged with it, and the poll ends. */
class Unreachable extends Error {}

/** The store could not give a session's archived repositories: no session is charged with it,
 * and the sessions that need them wait for the next poll. */
class HistoryUnreadable extends Error {}

export interface DevinCloudConnectorOptions {
  socket?: SocketFactory;
  /** How long one ACP request, REST call or download may go unanswered, or a replay or
   * download send nothing (default 60 s). */
  timeoutMs?: number;
  /** Characters of one download kept whole (default 1,000,000). */
  downloadLimit?: number;
  /** Keys per `resource/load` request (default 100). */
  resourceBatch?: number;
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
  unread: number;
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
      /** The exclude entry that matches any of `repos`. */
      const excludedBy = (repos: readonly string[]) => ctx.excludedBy?.(matchable(repos));
      /** Each session's archived repositories, read once a poll. */
      const archive = new Map<string, string[]>();
      // An old session can reappear without the repositories it used to name.
      // Keep those names for policy only. Never infer ownership from them.
      const historical = async (id: string, entry?: SessionEntry) => {
        let archived = entry?.repos ? [] : archive.get(id);
        if (archived === undefined) {
          try {
            archived = [...((await ctx.repositoryHistory?.read(id)) ?? [])];
          } catch (err) {
            const why = `the repositories archived for session ${id} could not be read`;
            throw new HistoryUnreadable(`${why} (${(err as Error).message})`, { cause: err });
          }
          archive.set(id, archived);
        }
        return [...new Set([...(entry?.observed ?? []), ...archived])];
      };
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
        unread: 0,
      };

      const timeoutMs = options.timeoutMs ?? 60_000;
      const self = await devinSelf(
        config.api_url,
        config.token,
        (input, init) => ctx.fetch(input, init),
        timeoutMs,
      );
      const connect = () =>
        AcpClient.connect({
          url: acpUrl(config.api_url),
          token: config.token,
          signal: ctx.signal,
          ...(options.socket ? { socket: options.socket } : {}),
          timeoutMs,
        });
      let client = await connect();
      /** The connection for the next read: a new one once the last was closed, by either side. */
      const live = async () => {
        if (!client.open) {
          try {
            client = await connect();
          } catch (err) {
            throw new Unreachable((err as Error).message, { cause: err });
          }
        }
        return client;
      };
      const downloadLimit = options.downloadLimit ?? DOWNLOAD_LIMIT;
      const resourceBatch = Math.max(1, options.resourceBatch ?? 100);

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
        // Every per-session checkpoint must keep the original lower bound until
        // this listing is drained, even if the next poll starts much later.
        if (candidates.length > 0) cursor.window ??= since;
        // Even a running session or one beyond this poll's budget can lose
        // repositories from its mutable settings before we read its history.
        for (const s of candidates) {
          if (!s.repos.length) continue;
          if (!cursor.sessions[s.sessionId] && !activity(s)) pending.add(s.sessionId);
          cursor.sessions[s.sessionId] ??= { at: ctx.now().toISOString() };
          const entry = cursor.sessions[s.sessionId];
          if (entry.repos) entry.repos = [...new Set([...entry.repos, ...s.repos])];
          else entry.observed = [...new Set([...(entry.observed ?? []), ...s.repos])];
        }
        let newest = cursor.window;
        let budget = config.max_sessions;
        const fetcher = (input: string, init?: RequestInit) => ctx.fetch(input, init);
        const listedById = new Map(mine.map((s) => [s.sessionId, s]));
        /** Let go this poll with a session they wait on: passed over when their turn comes. */
        const released = new Set<string>();
        /** Named in a let-go record this poll. */
        const noticed = new Set<string>();

        // A child session Devin started follows its parent: read after it, left out with it,
        // and matched by its repositories too.
        const queue = [...candidates];
        const queued = new Set(queue.map((s) => s.sessionId));
        const handled = new Set<string>();
        /** A child's replay, kept while its parent is handled first. */
        const held = new Map<string, Replay>();
        /** Children put behind their parent this poll: once is enough. */
        const behind = new Set<string>();
        /** The session each child was put behind this poll, so a loop of listed parents ends. */
        const putBehind = new Map<string, string>();
        /** Listed sessions whose read failed this poll: what they were known to name is not
         * what they name now, so their children wait for them. */
        const failedNow = new Set<string>();
        /** What a child takes from its parents: their repositories, and the one it is shown
         * with when it names none. */
        type Inherited = { repos: string[]; repo?: string };
        /** `first`: that session is listed and still to be handled this poll. `wait`: that one
         * failed this poll. `spent`: that one is still to be read, and this poll has no reads
         * left. `unread`: that one was let go after `READ_ATTEMPTS` failed reads. */
        type Verdict =
          | { excluded: string }
          | Inherited
          | { first: string }
          | { wait: string }
          | { spent: string }
          | { unread: string };

        const recordUnread = async (key: string, message: string, at: string) => {
          ctx.log.error(message);
          const where = `${key}@${at}`;
          await ctx.fail?.({
            code: READ_FAILED,
            message,
            session_key: key,
            idempotency_key: `devin-cloud:${where}~${READ_FAILED}`,
            provenance: { cursor: where },
          });
        };
        /** Sets `seen` from the session's listed activity, and returns that activity. */
        const seenNow = (key: string, e: SessionEntry) => {
          const listedAs = listedById.get(key);
          const seen = listedAs && activity(listedAs);
          if (seen) e.seen = seen;
          return seen;
        };
        /** Counts `key` as let go: no longer pending, seen as listed now. */
        const release = (key: string, e: SessionEntry) => {
          tally.unread++;
          pending.delete(key);
          return seenNow(key, e);
        };
        /** Lets `id` go after its last failed read, until its activity moves, and the sessions
         * waiting for that read with it, under one notice: none holds the window or the reads.
         * One pending for its own reasons, running say, stays. `child`, being handled, is
         * named here and let go by its caller. `failed` says what failed; `again`, that it was
         * one more read of a session let go before. */
        const letGo = async (
          id: string,
          entry: SessionEntry,
          why: string,
          child?: string,
          failed = `session ${id} could not be read`,
          again = false,
        ) => {
          release(id, entry);
          delete entry.failures;
          entry.unread = why;
          const waiting = [...pending].filter(
            (k) =>
              k !== child &&
              cursor.sessions[k]?.waits === id &&
              listedById.get(k)?.statusEnum !== "running",
          );
          for (const k of waiting) {
            const e = cursor.sessions[k] as SessionEntry;
            release(k, e);
            e.at = ctx.now().toISOString();
            released.add(k);
          }
          const named = child !== undefined ? [child, ...waiting] : waiting;
          for (const k of named) noticed.add(k);
          const tried = again ? "on one more try" : `in ${READ_ATTEMPTS} polls`;
          const message =
            named.length === 0
              ? `${failed} ${tried} (${why}); it is read again once it has new activity`
              : `${failed} ${tried} (${why}); it, and the sessions waiting on it (${named.join(", ")}), are read again once they have new activity`;
          await recordUnread(id, message, entry.seen ?? entry.at);
        };
        /** A parent's read, or the lookup of its owner, failed: counted against it, not the
         * child that asked. `retry`: the one more read of a parent let go before. */
        const failedRead = async (
          parent: string,
          child: string,
          err: unknown,
          retry: boolean,
          failed = `session ${parent} could not be read`,
        ): Promise<Verdict> => {
          if (ctx.signal.aborted || err instanceof DevinAuthError || err instanceof Unreachable) {
            throw err;
          }
          // What Devin was still sending would come ahead of the next answer: start over.
          if (err instanceof DevinTimeoutError) client.close();
          const why = (err as Error).message;
          const entry: SessionEntry = { ...cursor.sessions[parent], at: ctx.now().toISOString() };
          entry.failures = (entry.failures ?? 0) + 1;
          cursor.sessions[parent] = entry;
          // One more read of a parent let go before, itself or with the session it waited for:
          // let go again at once.
          const again = retry || entry.unread !== undefined;
          if (!again && entry.failures < READ_ATTEMPTS) {
            tally.errors++;
            ctx.log.error(`${failed} (${why}); tried again next poll`);
            return { wait: parent };
          }
          await letGo(parent, entry, why, child, failed, again);
          return { unread: parent };
        };
        const noteExcluded = (key: string, by: string) => {
          tally.excluded++;
          ctx.excluded?.();
          ctx.log.info(`session ${key}: not stored, the org excludes ${by} ([capture] exclude)`);
        };
        /** Parents this source does not store, as looked up this poll. */
        const lookedUp = new Map<string, Verdict>();
        /** What `parent` passes on to `child`: its repositories and its own parent's, up the
         * chain. `trail` holds the sessions below it, so a loop of parents ends. `moved`: the
         * child's own activity moved, so a parent let go before it is read once more. */
        const parentVerdict = async (
          parent: string,
          child: string,
          moved: boolean,
          trail: ReadonlySet<string> = new Set([child]),
        ): Promise<Verdict> => {
          if (trail.has(parent)) return { repos: [] };
          /** Remembered for the rest of this poll. */
          const memo = (verdict: Verdict) => {
            lookedUp.set(parent, verdict);
            return verdict;
          };
          const leaveOut = (by: string): Verdict => {
            noteExcluded(parent, by);
            cursor.sessions[parent] = { excluded: by, at: ctx.now().toISOString() };
            return { excluded: by };
          };
          const known = cursor.sessions[parent];
          if (known?.excluded !== undefined) return { excluded: known.excluded };
          if (failedNow.has(parent)) {
            return known?.unread !== undefined ? { unread: parent } : { wait: parent };
          }
          if (queued.has(parent) && !handled.has(parent)) {
            if (behind.has(child)) return { wait: parent };
            // A loop of listed parents: `parent` already waits, through any others, on `child`.
            // It passes on what it is known to name, as a loop of unlisted ones passes on none.
            for (
              let p = putBehind.get(parent), n = 0;
              p !== undefined && n <= putBehind.size;
              n++
            ) {
              if (p === child) {
                return {
                  repos: [...new Set([...(known?.repos ?? []), ...(known?.observed ?? [])])],
                };
              }
              p = putBehind.get(p);
            }
            return { first: parent };
          }
          let repos = known?.repos && [...new Set([...known.repos, ...(known.observed ?? [])])];
          let repo = known?.repo;
          let above = known?.parent;
          let read = false;
          if (repos !== undefined) {
            // The list as it is now: what it excludes needs no ancestor read, and leaves it out
            // for good, as a parent read now would be.
            const by = excludedBy(repos);
            if (by !== undefined) return leaveOut(by);
          } else {
            const earlier = lookedUp.get(parent);
            if (earlier !== undefined) return earlier;
            // Let go, and what its children need of it, its repositories, was never stored; or
            // let go with the session it waited for, still so.
            const waited = known?.waits !== undefined ? cursor.sessions[known.waits] : undefined;
            const gone =
              known?.unread !== undefined
                ? parent
                : waited?.unread !== undefined && waited.repos === undefined
                  ? (known?.waits as string)
                  : undefined;
            // Read once more only for a child whose own activity moved, and not after a read
            // that failed this poll.
            if (gone !== undefined && (!moved || handled.has(parent))) return { unread: gone };
            // Read this poll and failed: the child waits for it.
            if (handled.has(parent)) return { wait: parent };
            // What it is known to have named settles it before its archive is read.
            const noted = excludedBy(known?.observed ?? []);
            if (noted !== undefined) return leaveOut(noted);
            let observed: string[];
            try {
              observed = await historical(parent, known);
            } catch (err) {
              if (!(err instanceof HistoryUnreadable)) throw err;
              tally.errors++;
              ctx.log.error(`${err.message}; tried again next poll`);
              return memo({ wait: parent });
            }
            const denied = excludedBy(observed);
            if (denied !== undefined) return leaveOut(denied);
            // Once a poll: should it fail, the parent's other children wait for the next.
            lookedUp.set(parent, { wait: parent });
            // Not read by this source yet. Only a session the member started is read, for the
            // repositories it names and its own parent; another's is never opened.
            let owner: string | undefined;
            try {
              owner = await devinSessionOwner(
                config.api_url,
                config.token,
                config.org_id,
                parent,
                fetcher,
                timeoutMs,
              );
            } catch (err) {
              // Nothing of it was read, and whose it is stays unknown.
              const failed = await failedRead(
                parent,
                child,
                err,
                gone !== undefined,
                `the owner of session ${parent} could not be looked up`,
              );
              return memo(failed);
            }
            if (owner !== self.user_id) {
              return memo({ repos: observed });
            }
            // A read like any other, out of max_sessions.
            if (budget <= 0) {
              return memo({ spent: parent });
            }
            let replayed: Replay;
            try {
              budget--;
              tally.read++;
              replayed = await (await live()).replay(parent);
            } catch (err) {
              const failed = await failedRead(parent, child, err, gone !== undefined);
              return memo(failed);
            }
            const named = namedRepos(replayed.updates, replayed.session);
            repos = [...new Set([...named, ...observed])];
            repo = repoOf(named) ?? null;
            // Its own repositories settle it before its parent is read.
            const by = excludedBy(repos);
            if (by !== undefined) return leaveOut(by);
            above = parentOf(replayed.updates);
            read = true;
            // Kept before its own parent is settled, so a chain longer than one poll's reads
            // goes on from here next poll; it is still read in full once it has activity in
            // the listing.
            const entry: SessionEntry = { ...known, repos, at: ctx.now().toISOString() };
            delete entry.observed;
            delete entry.failures;
            entry.repo = repo;
            if (above !== undefined) entry.parent = above;
            else delete entry.parent;
            cursor.sessions[parent] = entry;
          }
          let verdict: Verdict = { repos, repo: repo ?? undefined };
          if (above !== undefined) {
            const inherited = await parentVerdict(above, child, moved, new Set([...trail, parent]));
            verdict =
              "repos" in inherited
                ? {
                    repos: [...new Set([...repos, ...inherited.repos])],
                    // Its own, else its parent's; none when an older version wrote it.
                    repo: repo === null ? inherited.repo : repo,
                  }
                : inherited;
          }
          // Each intermediate parent may later be the only link a new
          // child can name. Keep the resolved policy even after its own
          // parent link is pruned or no longer readable.
          const resolved = cursor.sessions[parent];
          if (resolved && "repos" in verdict) resolved.repos = verdict.repos;
          // One of the member's own parents, read now or before, is left out with what excludes it.
          if (
            (read || known?.repos !== undefined) &&
            ("excluded" in verdict || "repos" in verdict)
          ) {
            const by = "excluded" in verdict ? verdict.excluded : excludedBy(verdict.repos);
            if (by !== undefined) return leaveOut(by);
          }
          return verdict;
        };

        while (queue.length > 0) {
          const session = queue.shift() as ListedSession;
          ctx.signal.throwIfAborted();
          const key = session.sessionId;
          if (released.has(key)) continue;
          const known = cursor.sessions[key];
          /** New, or new activity since it was last handled. */
          const moved = known?.seen !== activity(session);
          const entry: SessionEntry = known ? { ...known } : { at: ctx.now().toISOString() };
          entry.at = ctx.now().toISOString();
          // Listed again since it was let go: its activity moved.
          delete entry.unread;
          // It waits again below, if it still does.
          delete entry.waits;
          // New activity has its own polls for missing output.
          if (moved) delete entry.tries;

          /** Not saved here: the caller saves, the session's handling last. */
          const exclude = (by: string) => {
            noteExcluded(key, by);
            // On `entry` itself, which is what the session's handling saves last.
            for (const field of [
              "seen",
              "revision",
              "complete",
              "tries",
              "failures",
              "unread",
              "waits",
            ] as const)
              delete entry[field];
            entry.excluded = by;
            cursor.sessions[key] = entry;
            pending.delete(key);
            handled.add(key);
          };
          // Before anything of the session is read: an excluded one never enters seshi. The
          // repositories its last read named, and its parents', count too, then those archived.
          let excluding = excludedBy([
            ...session.repos,
            ...(known?.repos ?? []),
            ...(known?.observed ?? []),
          ]);
          if (excluding === undefined) {
            let past: string[];
            try {
              past = await historical(key, known);
            } catch (err) {
              if (!(err instanceof HistoryUnreadable)) throw err;
              // Not `handled`: a child listed this poll waits for it, whatever it was let go with.
              tally.errors++;
              pending.add(key);
              ctx.log.error(`${err.message}; read again next poll`);
              continue;
            }
            if (past.length) entry.observed = past;
            excluding = excludedBy(past);
          }
          if (excluding !== undefined) {
            exclude(excluding);
            await save();
            continue;
          }
          if (session.statusEnum === "running") {
            tally.running++;
            pending.add(key);
            continue;
          }
          let replay = held.get(key);
          held.delete(key);
          // Out of reads: the rest wait for the next poll, children held here still finish.
          if (replay === undefined && budget <= 0) {
            more = true;
            continue;
          }
          /** Left for later, in this poll or the next: nothing of it is saved now. */
          let later = false;
          /** What the session inherits from its parent, or undefined when it is not stored now:
           * it goes behind its parent, waits for it, or is left out with it. */
          const follow = async (parent: string): Promise<Inherited | undefined> => {
            const verdict = await parentVerdict(parent, key, moved);
            if ("first" in verdict) {
              // That ancestor next, then this session again.
              if (replay !== undefined) held.set(key, replay);
              behind.add(key);
              putBehind.set(key, verdict.first);
              const at = queue.findIndex((s) => s.sessionId === verdict.first);
              const first = at >= 0 ? queue.splice(at, 1) : [];
              queue.unshift(...first, session);
              later = true;
              return undefined;
            }
            if ("wait" in verdict || "spent" in verdict) {
              if ("spent" in verdict) {
                more = true;
              }
              // Its parent, or an ancestor further up.
              const on = "wait" in verdict ? verdict.wait : verdict.spent;
              ctx.log.info(`session ${key}: waits for ${on} to be read`);
              entry.waits = on;
              pending.add(key);
              return undefined;
            }
            if ("excluded" in verdict) {
              exclude(verdict.excluded);
              return undefined;
            }
            if ("unread" in verdict) {
              // Let go with it, until its own activity moves.
              const seen = release(key, entry);
              entry.waits = verdict.unread;
              // Named in that one's record when let go with it, else recorded here.
              if (!noticed.has(key)) {
                await recordUnread(
                  key,
                  `session ${key} is let go with ${verdict.unread}, which could not be read; it is read again once it has new activity`,
                  seen ?? entry.at,
                );
              }
              return undefined;
            }
            return verdict;
          };
          try {
            // A child seen before has its parent settled before it is read again.
            if (replay === undefined && entry.parent !== undefined) {
              if ((await follow(entry.parent)) === undefined) continue;
              if (budget <= 0) {
                more = true;
                later = true;
                continue;
              }
            }
            if (replay === undefined) {
              budget--;
              tally.read++;
              replay = await (await live()).replay(key);
            }
            // Settle the child's own exclusions before a parent read can defer it.
            const own = [...session.repos, ...namedRepos(replay.updates, replay.session)];
            // A parent read can end this poll. Checkpoint what we already
            // learned from the child, even when that read has to wait.
            entry.observed = [...new Set([...own, ...(entry.observed ?? [])])];
            const denied = excludedBy(entry.observed);
            if (denied !== undefined) {
              exclude(denied);
              continue;
            }
            let inherited: Inherited = { repos: [] };
            const parent = parentOf(replay.updates);
            if (parent !== undefined) {
              entry.parent = parent;
              const verdict = await follow(parent);
              if (verdict === undefined) continue;
              inherited = verdict;
            }
            // Replacements contain old tool results even after a repo is removed
            // from Devin's settings. Keep the history for policy, not display.
            const repos = [
              ...new Set([...own, ...inherited.repos, ...(entry.repos ?? []), ...entry.observed]),
            ];
            delete entry.observed;
            const excludedNow = excludedBy(repos);
            if (excludedNow !== undefined) {
              exclude(excludedNow);
              continue;
            }
            entry.repos = repos;
            entry.repo = repoOf(own) ?? null;
            const repo = entry.repo ?? inherited.repo;
            const keys = config.full_output ? linkedKeys(replay.updates) : [];
            const contents = new Map<string, string>();
            const oversized = new Set<string>();
            if (keys.length > 0) {
              try {
                // In batches, each downloaded before the next is signed: the links expire.
                for (let b = 0; b < keys.length; b += resourceBatch) {
                  const batch = keys.slice(b, b + resourceBatch);
                  const urls = await (await live()).resourceUrls(key, batch);
                  // `DOWNLOADS_AT_ONCE` workers; none starts another once one has failed.
                  let next = 0;
                  let failed = false;
                  const worker = async () => {
                    while (!failed && next < urls.length) {
                      const i = next++;
                      const { url, headers } = urls[i] as (typeof urls)[number];
                      if (!url) continue;
                      try {
                        const read = await quietFor(
                          timeoutMs,
                          "a download",
                          async (signal, alive) => {
                            const res = await ctx.fetch(url, { headers, signal });
                            return res.ok ? readCapped(res, downloadLimit, alive) : undefined;
                          },
                        );
                        if (read === undefined) continue;
                        const name = batch[i] as string;
                        contents.set(name, read.text);
                        if (read.cut) oversized.add(name);
                      } catch (err) {
                        failed = true;
                        throw err;
                      }
                    }
                  };
                  // Every download started ends before the replay is converted.
                  const ends = await Promise.allSettled(
                    Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, urls.length) }, worker),
                  );
                  const failure = ends.find((e) => e.status === "rejected");
                  if (failure) throw failure.reason;
                }
              } catch (err) {
                if (ctx.signal.aborted || err instanceof Unreachable) throw err;
                ctx.log.warn(
                  `session ${key}: its full outputs could not be read: ${(err as Error).message}`,
                );
                // As after a replay that stalled.
                if (err instanceof DevinTimeoutError) client.close();
              }
            }
            const converted = convertSession(key, replay.updates, replay.session, contents, {
              owner: self.user_id,
              downloads: config.full_output,
              oversized,
            });
            const steps = converted.document.steps as unknown[];
            // What was downloaded is part of what is sent: a replay of the same revision with an
            // output now downloaded, or full_output turned on, is a new upload, not a repeat.
            const downloaded = [...contents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
            const revision =
              converted.revision !== undefined && downloaded.length > 0
                ? `${converted.revision}+${fingerprint(JSON.stringify(downloaded))}`
                : converted.revision;
            const same = revision === entry.revision && converted.complete === entry.complete;
            if (steps.length === 0 || revision === undefined || same) {
              tally.unchanged++;
            } else {
              const redactToolCalls = ctx.toolCallsRedactedBy?.(matchable(repos));
              const claims: Claims = { account_ids: { devin: self.user_id } };
              if (self.user_name) claims.name = self.user_name;
              if (converted.ownerEmail && converted.ownerEmail.length <= 320) {
                claims.email = converted.ownerEmail;
              }
              const where = `${key}@${revision}${converted.complete ? "" : "~cut"}`;
              const envelope: Envelope = {
                schema: ENVELOPE_SCHEMA,
                source: DEVIN_CLOUD_SOURCE,
                source_id: id,
                format: AGENT,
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
                entry.revision = revision;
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
                entry.revision = revision;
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
              // Its stored completeness stays: a later read that gets the output still sends it.
              if (entry.tries < OUTPUT_ATTEMPTS) pending.add(key);
              else pending.delete(key);
            }
            delete entry.failures;
            seenNow(key, entry);
          } catch (err) {
            if (ctx.signal.aborted || err instanceof DevinAuthError || err instanceof Unreachable) {
              throw err;
            }
            const why = (err as Error).message;
            failedNow.add(key);
            entry.failures = (entry.failures ?? 0) + 1;
            if (entry.failures < READ_ATTEMPTS) {
              tally.errors++;
              pending.add(key);
              ctx.log.error(`session ${key}: ${why}; read again next poll`);
            } else await letGo(key, entry, why);
            // What Devin was still sending would come ahead of the next answer: start over.
            if (err instanceof DevinTimeoutError) client.close();
          } finally {
            if (!later) {
              handled.add(key);
              cursor.sessions[key] = entry;
              cursor.pending = [...pending];
              await save();
            }
          }
        }

        // The window moves only once every listed session was handled, and never past a
        // session still to be read again. It reaches the newest `updatedAt` listed, any
        // member's, by Devin's clock: what the listing filters on, so it moves while the member
        // is idle, and seshi's clock never enters.
        if (!more) {
          for (const s of listed) if (later(s.updatedAt, newest)) newest = s.updatedAt;
          let waiting: string | undefined;
          for (const s of mine) {
            const at = activity(s);
            if (later(at, newest)) newest = at;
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
          for (const id of [...pending]) if (!listedById.has(id)) pending.delete(id);
        }
        cursor.pending = [...pending];
      } finally {
        client.close();
      }

      let pruned = false;
      for (const [key, entry] of Object.entries(cursor.sessions)) {
        if (entry.excluded === undefined && Date.parse(entry.at) < now - PRUNE_AFTER_MS) {
          const repos = [...new Set([...(entry.repos ?? []), ...(entry.observed ?? [])])];
          if (repos.length) {
            // Archive before forgetting. On a write failure the checkpoint
            // still has the old inputs, so a retry cannot weaken policy.
            if (!ctx.repositoryHistory) throw new Error("repository history is unavailable");
            await ctx.repositoryHistory.remember(key, repos);
          }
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
      if (tally.unread) parts.push(`${tally.unread} let go until they have new activity`);
      if (more) parts.push("more next poll");
      ctx.log.info(parts.join("; "));
      return more ? { more: true } : {};
    },

    rewind: (cursor, since) => rewindDevinCloud(cursor, since),
    reset: (cursor) => resetDevinCloud(cursor),
  };
}

export const DEVIN_CLOUD_CONNECTOR: Connector = devinCloudConnector();
