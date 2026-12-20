/** What a session is judged by besides its own state entry, worked out in one place so the sweep,
 * the uploader and `seshi upload` decide alike (F9.5): the folders its transcript says it moved
 * to (`CaptureAgent.folders`), the parent its transcript names when nothing recorded one, and its
 * parents, read from their logs where the state has no record of them. */

import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import type { CaptureAgent, CaptureHost, TranscriptInfo } from "@seshi/kit";
import { tryRealpath } from "./files";
import { readFolders } from "./folders";
import { placeOf } from "./place";
import type { DecideInput, Decision } from "./rules";
import {
  aliasKey,
  type CaptureState,
  otherFolders,
  PEER,
  type SessionState,
  seenIn,
  sessionKey,
  stateFacts,
} from "./state";
import { identifyFiled, readHead } from "./sweep";

export interface History {
  /** The session as it is judged: its current folder, every folder it was in and its parent,
   * with what its transcript says. Save its `cwd`, `folders`, `folders_read` and
   * `parent_session_id`. */
  session: SessionState;
  /** The state it is judged by, holding only the entries a decision reads (the session's and its
   * parents', and theirs under pi's other name): with its parents' folders read from their
   * transcripts, and the parents the state has no record of added from their logs. Never saved. */
  state: CaptureState;
  /** Parents in the state whose transcripts named more, by key: save their folders too. */
  parents: Map<string, SessionState>;
  /** A transcript it needs could not be read now: decide nothing of it until it can be. */
  unreadable: boolean;
  /** Its parents' logs as they were read for it: an upload of it goes ahead only while they
   * still are (`unchangedLog`). Its own is its `folders_read`. */
  parentLogs: LogRead[];
}

/** A log as a scan read it: the file, how far, and the sha256 of all it read. */
export interface LogRead {
  path: string;
  offset: number;
  ino: number;
  hash: string;
}

/** Logs read in one pass, by file and its size and times: a parent of many sessions is read once
 * a pass, not once for each. */
export type ScanCache = Map<string, { folders: string[]; offset: number; hash: string }>;

/** `session`'s history. `session` is the state's entry, or one made for a session the state has
 * no record of (a sweep's or `seshi upload`'s find); `path` is its transcript, when it has one
 * on disk. Without `locate`, a parent's log that is not where the state has it is not looked for
 * (no new information); `found` holds parents' logs, by id, that an earlier look found. */
export function sessionHistory(
  agent: CaptureAgent,
  host: CaptureHost,
  state: CaptureState,
  session: SessionState,
  path: string | undefined,
  cache?: ScanCache,
  { locate = true, found }: { locate?: boolean; found?: ReadonlyMap<string, string> } = {},
): History {
  const view: CaptureState = { ...state, sessions: {} };
  const put = (key: string, entry: SessionState) => {
    view.sessions[key] = entry;
    const other = aliasKey(agent.name, entry.session_id);
    const alias = other && state.sessions[other];
    if (alias) view.sessions[other as string] = alias;
  };
  const parents = new Map<string, SessionState>();
  const parentLogs: LogRead[] = [];
  const unreadable = (at: SessionState): History => ({
    session: at,
    state: view,
    parents,
    unreadable: true,
    parentLogs,
  });
  const logged = path ? logInfo(agent, host, session, path) : undefined;
  let self = logged ? withFound(session, logged) : session;
  if (path && self.path !== path) self = { ...self, path };
  const own = path ? scanned(agent, self, path, cache) : { entry: self };
  if (own === undefined) return unreadable(self);
  self = own.entry;
  put(sessionKey(agent.name, self.session_id), self);

  const visited = new Set([self.session_id]);
  let parent = self.parent_session_id;
  // The log below `parent`'s, and the file it names for `parent`, when it names one.
  let below = path;
  let named = parentFile(logged, parent);
  while (parent !== undefined && !visited.has(parent)) {
    visited.add(parent);
    const key = sessionKey(agent.name, parent);
    const known = state.sessions[key];
    // A parent named by id alone may be recorded only under pi's other name: at its log, when
    // that is in a folder the log below is in too (one both share), not another with its id.
    const other = aliasKey(agent.name, parent);
    const recorded = other ? state.sessions[other]?.path : undefined;
    const alias = recorded && below && inFolder(dirname(recorded), below) ? recorded : undefined;
    const before = found?.get(parent);
    // Its log where it is now: a recorded path the file has since moved from is no record of it.
    // Looked for last, so a check that may not look (`locate`) finds what one that does finds.
    const log =
      (known?.path && existsSync(known.path) ? known.path : undefined) ??
      (named && existsSync(named) ? named : undefined) ??
      (alias && existsSync(alias) ? alias : undefined) ??
      (before && existsSync(before) ? before : undefined) ??
      (locate ? agent.locate?.(parent, host) : undefined) ??
      known?.path;
    // No record and no log: it is judged by what is known of it.
    if (!known && !log) break;
    // A parent's own parent, from its log when nothing recorded it, before following it; and the
    // folder it started in, beside the one the state has (`withFound`).
    let entry: SessionState = known ?? { agent: agent.name, session_id: parent, first_seen: "" };
    let info: TranscriptInfo | null = null;
    if (log) {
      info = identifyFiled(agent, log, readHead(log), host);
      if (info?.session_id === parent)
        entry = withFound(entry.path === log ? entry : { ...entry, path: log }, info);
      else if (entry.parent_session_id === undefined && existsSync(log)) {
        // Its log is there but does not say whose it is (nothing written yet, a first line
        // longer than is read): its own parent is not known, so nothing is decided until it is.
        return unreadable(self);
      }
    }
    if (log) {
      const read = scanned(agent, entry, log, cache);
      if (read === undefined) return unreadable(self);
      entry = read.entry;
      if (read.log) parentLogs.push(read.log);
    }
    if (known && entry !== known) parents.set(key, entry);
    put(key, entry);
    parent = entry.parent_session_id;
    below = log;
    named = info?.session_id === entry.session_id ? parentFile(info, parent) : undefined;
  }
  return { session: self, state: view, parents, unreadable: false, parentLogs };
}

/** What is said of a pi or Oh My Pi session whose history is `unreadable`: uploads hold it. */
export const HELD: Decision = {
  capture: false,
  level: "unknown",
  reason: "held until a parent's log can be read",
};

/** pi and Oh My Pi can file one log under both names (`piAlias`), so such a session's parents may
 * be known only from their logs: its history at `path` (else the log recorded, or with `locate`
 * found, for it), which everything that judges it uses, as uploads do. Undefined for another
 * agent's session. */
export function sharedLogHistory(
  agent: CaptureAgent,
  host: CaptureHost,
  state: CaptureState,
  session: SessionState,
  { path, locate = true, found }: SharedLogOptions = {},
): History | undefined {
  if (!PEER.has(agent.name)) return undefined;
  const log =
    path ??
    (session.path && existsSync(session.path)
      ? session.path
      : locate
        ? agent.locate?.(session.session_id, host)
        : undefined);
  return sessionHistory(agent, host, state, session, log, undefined, { locate, found });
}

/** Where `sharedLogHistory` reads a session's log, and whether it looks for its parents'. */
export interface SharedLogOptions {
  path?: string;
  locate?: boolean;
  found?: ReadonlyMap<string, string>;
}

/** The state and entry a session is judged by (`decide`), as uploads judge it: its shared log
 * history's (`sharedLogHistory`, read for `session`) where it has one, else `state` and `known`,
 * the state's entry; `held` when that history cannot be read now (`heldOr`). */
export function judgedBy(
  agent: CaptureAgent,
  host: CaptureHost,
  state: CaptureState,
  known: SessionState | undefined,
  session: SessionState,
  options?: SharedLogOptions,
): { state: CaptureState; session: SessionState | undefined; held: boolean } {
  const shared = sharedLogHistory(agent, host, state, session, options);
  return {
    state: shared?.state ?? state,
    session: shared?.session ?? known,
    held: shared?.unreadable ?? false,
  };
}

/** `decision`, or `HELD` in its place when it captures a session whose history is `held`: its
 * own off, pause or exclusion is said first. */
export function heldOr(decision: Decision, held: boolean | undefined): Decision {
  return held && decision.capture ? HELD : decision;
}

/** `known`, the state's entry, with the folder and parent a find or its log names where it lacks
 * them (a session with no log to read, such as one in OpenCode's database). A folder it names
 * besides the one the entry has (where its log says it started, each workspace an Antigravity
 * conversation mounted) is one it was in too: it is judged by all of them, and stays in the one it
 * has now. `known` itself when that adds nothing. */
export function withFound(
  known: SessionState,
  found: { cwd?: string; parent_session_id?: string; folders?: string[] },
): SessionState {
  const cwd = known.cwd || found.cwd;
  const resolved = known.parent_stand_in && found.parent_session_id;
  const parent = resolved || known.parent_session_id || found.parent_session_id;
  const was = known.folders ?? (known.cwd ? [known.cwd] : []);
  const named = [...(found.folders ?? []), ...(known.cwd && found.cwd ? [found.cwd] : [])];
  const other = [...new Set(named)].filter((folder) => !was.includes(folder));
  if (!resolved && cwd === known.cwd && parent === known.parent_session_id && other.length === 0)
    return known;
  const result = {
    ...known,
    ...(cwd ? { cwd } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
    ...(other.length > 0 ? { folders: [...was, ...other] } : {}),
  };
  if (resolved) delete result.parent_stand_in;
  return result;
}

/** What `decide` judges `history`'s session by, besides the rules. */
export function historyFacts(
  agent: CaptureAgent,
  history: History,
  now: Date,
): Pick<DecideInput, "place" | "seen"> & ReturnType<typeof stateFacts> {
  const { session, state } = history;
  return {
    place: placeOf(session.cwd),
    ...stateFacts(state, agent.name, session, now),
    seen: otherFolders(state, agent.name, session, session.cwd).map(placeOf),
  };
}

/** Write what `history` found of a session into `into`, its entry in the state. `found` can be
 * `into` itself (a session new to the state), so its folder is taken before the loop moves it. */
export function keepHistory(into: SessionState, found: SessionState): void {
  const cwd = found.cwd;
  for (const folder of found.folders ?? []) seenIn(into, folder);
  if (cwd && (found.folders !== undefined || into.cwd === undefined)) seenIn(into, cwd);
  if (found.folders_read) into.folders_read = found.folders_read;
  if (found.parent_session_id && (!into.parent_session_id || into.parent_stand_in)) {
    into.parent_session_id = found.parent_session_id;
    if (found.parent_stand_in) into.parent_stand_in = true;
    else delete into.parent_stand_in;
  }
}

/** What `session`'s transcript says of it, to fill with `withFound` the folder and parent nothing
 * recorded (a hook that ran before it could read them, an entry from before they were kept), and
 * the folder it started in when seshi first saw it in another. */
function logInfo(
  agent: CaptureAgent,
  host: CaptureHost,
  session: SessionState,
  path: string,
): TranscriptInfo | undefined {
  const info = identifyFiled(agent, path, readHead(path), host);
  return info?.session_id === session.session_id ? info : undefined;
}

/** Whether `path` is in `dir` or a folder below it, through links too (as `piAlias` holds). */
function inFolder(dir: string, path: string): boolean {
  const real = (at: string) => tryRealpath(at) ?? at;
  const inside = relative(real(dir), real(path));
  return !isAbsolute(inside) && !/^\.\.(?:[\\/]|$)/.test(inside);
}

/** The file `info` names for its parent, when that parent is `parent`. */
function parentFile(
  info: TranscriptInfo | null | undefined,
  parent: string | undefined,
): string | undefined {
  return parent !== undefined && info?.parent_session_id === parent ? info.parent_path : undefined;
}

/** `entry` with the folders `path` names, read from its start every time: a scan that went on
 * from where the last one stopped would miss a folder written in place into what it had read
 * (a few milliseconds for a log of megabytes). Undefined when it cannot be read; `entry` itself,
 * and no `log`, when it is gone; `entry` itself when it names nothing new. All of it from one
 * open file, so the file whose folders were read is the one whose identity is kept. */
function scanned(
  agent: CaptureAgent,
  entry: SessionState,
  path: string,
  cache?: ScanCache,
): { entry: SessionState; log?: LogRead } | undefined {
  if (!agent.folders) return { entry };
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { entry } : undefined;
  }
  try {
    const stat = fstatSync(fd);
    const key = [path, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("\0");
    let found = cache?.get(key);
    if (!found) {
      const hash = createHash("sha256");
      const read = readFolders(agent, fd, 0, stat.size, hash);
      if (!read) return undefined;
      found = { ...read, hash: hash.digest("hex") };
      cache?.set(key, found);
    }
    const log: LogRead = { path, offset: found.offset, ino: stat.ino, hash: found.hash };
    const done = entry.folders_read;
    const known = entry.folders ?? (entry.cwd ? [entry.cwd] : []);
    if (
      done?.path === path &&
      done.ino === log.ino &&
      done.offset === log.offset &&
      done.hash === log.hash &&
      found.folders.every((folder) => known.includes(folder))
    ) {
      return { entry, log };
    }
    const next: SessionState = {
      ...entry,
      ...(entry.folders ? { folders: [...entry.folders] } : {}),
    };
    // In the order the log names them: the last is where it is now.
    for (const folder of found.folders) seenIn(next, folder);
    next.folders_read = log;
    return { entry: next, log };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Whether `log`'s file still has the bytes a scan read, where it read them. */
export function unchangedLog(log: LogRead): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(log.path, "r");
    return fstatSync(fd).ino === log.ino && hashOf(fd, log.offset) === log.hash;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const HASH_CHUNK_BYTES = 1024 * 1024;

/** The bytes from `start` to `end` of the open file `fd`, read in one go with all that a scan
 * read of it (`log`), so the bytes sent are the bytes checked; `"changed"` when that part of it
 * no longer hashes as it did. */
export function scannedBytes(
  fd: number,
  log: { offset: number; hash: string },
  start: number,
  end: number,
): Buffer | "changed" {
  // Nothing past what the check covers: those bytes were never judged.
  if (end > log.offset) return "changed";
  // A chunk at a time, keeping only the piece's part of each: never a buffer the log's size.
  const hash = createHash("sha256");
  const piece = Buffer.alloc(Math.max(0, end - start));
  const chunk = Buffer.alloc(Math.max(1, Math.min(log.offset, HASH_CHUNK_BYTES)));
  let at = 0;
  while (at < log.offset) {
    const n = readSync(fd, chunk, 0, Math.min(chunk.length, log.offset - at), at);
    if (n === 0) break;
    hash.update(chunk.subarray(0, n));
    const from = Math.max(at, start);
    const to = Math.min(at + n, end);
    if (to > from) chunk.copy(piece, from - start, from - at, to - at);
    at += n;
  }
  if (at < log.offset) return "changed";
  return hash.digest("hex") === log.hash ? piece : "changed";
}

/** sha256 of the open file `fd`'s first `length` bytes (fewer when it is shorter). */
export function hashOf(fd: number, length: number): string {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.max(1, Math.min(length, HASH_CHUNK_BYTES)));
  for (let at = 0; at < length; ) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, length - at), at);
    if (n === 0) break;
    hash.update(buffer.subarray(0, n));
    at += n;
  }
  return hash.digest("hex");
}
