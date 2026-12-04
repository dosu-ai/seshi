/** What a session is judged by besides its own state entry, worked out in one place so the sweep,
 * the uploader and `seshi upload` decide alike (F9.5): the folders its transcript says it moved
 * to (`CaptureAgent.folders`), the parent its transcript names when nothing recorded one, and its
 * parents, read from their logs where the state has no record of them. */

import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { CaptureAgent, CaptureHost } from "@seshi/kit";
import { readFolders } from "./folders";
import { placeOf } from "./place";
import type { DecideInput } from "./rules";
import {
  type CaptureState,
  otherFolders,
  type SessionState,
  seenIn,
  sessionKey,
  stateFacts,
} from "./state";
import { identifySafely, readHead } from "./sweep";

export interface History {
  /** The session as it is judged: its current folder, every folder it was in and its parent,
   * with what its transcript says. Save its `cwd`, `folders`, `folders_read` and
   * `parent_session_id`. */
  session: SessionState;
  /** The state it is judged by: with its parents' folders read from their transcripts, and the
   * parents the state has no record of added from their logs. Never saved as it is. */
  state: CaptureState;
  /** Parents in the state whose transcripts named more, by key: save their folders too. */
  parents: Map<string, SessionState>;
  /** A transcript it needs could not be read now: decide nothing of it until it can be. */
  unreadable: boolean;
}

/** `session`'s history. `session` is the state's entry, or one made for a session the state has
 * no record of (a sweep's or `seshi upload`'s find); `path` is its transcript, when it has one
 * on disk. */
export function sessionHistory(
  agent: CaptureAgent,
  host: CaptureHost,
  state: CaptureState,
  session: SessionState,
  path: string | undefined,
): History {
  const view: CaptureState = { ...state, sessions: { ...state.sessions } };
  const parents = new Map<string, SessionState>();
  let self = path ? withLogFacts(agent, session, path) : session;
  const own = path ? scanned(agent, self, path) : self;
  if (own === undefined) return { session: self, state: view, parents, unreadable: true };
  self = own;
  view.sessions[sessionKey(agent.name, self.session_id)] = self;

  const visited = new Set([self.session_id]);
  let parent = self.parent_session_id;
  while (parent !== undefined && !visited.has(parent)) {
    visited.add(parent);
    const key = sessionKey(agent.name, parent);
    const known = state.sessions[key];
    // Its log where it is now: a recorded path the file has since moved from is no record of it.
    const log =
      (known?.path && existsSync(known.path) ? known.path : undefined) ??
      agent.locate?.(parent, host) ??
      known?.path;
    // No record and no log: it is judged by what is known of it.
    if (!known && !log) break;
    // A parent's own parent, from its log when nothing recorded it, before following it.
    let entry: SessionState = known
      ? log
        ? withLogFacts(agent, known, log)
        : known
      : recordOf(agent, parent, log as string);
    if (log) {
      const read = scanned(agent, entry, log);
      if (read === undefined) return { session: self, state: view, parents, unreadable: true };
      entry = read;
    }
    if (known && entry !== known) parents.set(key, entry);
    view.sessions[key] = entry;
    parent = entry.parent_session_id;
  }
  return { session: self, state: view, parents, unreadable: false };
}

/** `known`, the state's entry, with the folder and parent a find names where it lacks them (a
 * session with no log to read, such as one in OpenCode's database). */
export function withFound(
  known: SessionState,
  found: { cwd?: string; parent_session_id?: string },
): SessionState {
  return {
    ...known,
    ...(!known.cwd && found.cwd ? { cwd: found.cwd } : {}),
    ...(!known.parent_session_id && found.parent_session_id
      ? { parent_session_id: found.parent_session_id }
      : {}),
  };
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
  if (found.parent_session_id && into.parent_session_id === undefined) {
    into.parent_session_id = found.parent_session_id;
  }
}

/** `session` with the folder and parent its transcript names where nothing recorded them (a
 * hook that ran before it could read them, an entry from before they were kept). */
function withLogFacts(agent: CaptureAgent, session: SessionState, path: string): SessionState {
  if (session.cwd !== undefined && session.parent_session_id !== undefined) return session;
  const info = identifySafely(agent, path, readHead(path));
  if (info?.session_id !== session.session_id) return session;
  const cwd = session.cwd ?? info.cwd;
  const parent = session.parent_session_id ?? info.parent_session_id;
  return cwd === session.cwd && parent === session.parent_session_id
    ? session
    : { ...session, ...(cwd ? { cwd } : {}), ...(parent ? { parent_session_id: parent } : {}) };
}

/** A parent the state has no record of, as its log names it. */
function recordOf(agent: CaptureAgent, id: string, log: string): SessionState {
  const info = identifySafely(agent, log, readHead(log));
  return {
    agent: agent.name,
    session_id: id,
    first_seen: "",
    ...(info?.cwd ? { cwd: info.cwd } : {}),
    ...(info?.parent_session_id ? { parent_session_id: info.parent_session_id } : {}),
  };
}

/** `entry` with the folders `path` names past what was read of it (`folders_read`): read again
 * from the start when it is another file than the one read (a new path, a replaced file, a
 * shorter one). Undefined when it cannot be read; `entry` itself when it is gone or names
 * nothing new. All of it from one open file, so the file whose folders were read is the one
 * whose identity is kept. */
function scanned(agent: CaptureAgent, entry: SessionState, path: string): SessionState | undefined {
  if (!agent.folders) return entry;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? entry : undefined;
  }
  try {
    const { ino, size } = fstatSync(fd);
    const done = entry.folders_read;
    const same =
      done?.path === path &&
      done.ino === ino &&
      done.offset <= size &&
      (done.head === undefined || sameBytes(fd, done));
    const from = same ? done.offset : 0;
    const found = readFolders(agent, fd, from, size);
    if (!found) return undefined;
    if (same && found.offset === from && found.folders.length === 0) return entry;
    const next: SessionState = {
      ...entry,
      ...(entry.folders ? { folders: [...entry.folders] } : {}),
    };
    for (const folder of found.folders) seenIn(next, folder);
    next.folders_read = { path, offset: found.offset, ino, ...fingerprint(fd, found.offset) };
    return next;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

const PRINT_BYTES = 4096;

/** sha256 of the open file `fd`'s first bytes and of the bytes just before `offset`. */
function fingerprint(fd: number, offset: number): { head?: string; seam?: string } {
  try {
    const hash = (at: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, at);
      return createHash("sha256").update(buffer.subarray(0, read)).digest("hex");
    };
    const length = Math.min(PRINT_BYTES, offset);
    return { head: hash(0, length), seam: hash(offset - length, length) };
  } catch {
    return {};
  }
}

/** The file still has the bytes `done` read, where it read them: not rewritten in place. */
function sameBytes(fd: number, done: NonNullable<SessionState["folders_read"]>): boolean {
  const now = fingerprint(fd, done.offset);
  return now.head === done.head && now.seam === done.seam;
}
