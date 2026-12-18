import { closeSync, openSync, readdirSync, readSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptureAgent,
  type CaptureHost,
  expandTilde,
  handedTranscriptPath,
  type StoredSession,
  type SweepPath,
  type TranscriptInfo,
} from "@seshi/kit";
import { readText, writePrivateFile } from "./files";
import { within } from "./rules";

export const HEAD_BYTES = 64 * 1024;

export interface FoundTranscript {
  agent: CaptureAgent;
  path: string;
  info: TranscriptInfo;
  size: number;
  mtimeMs: number;
  /** When the session started: its first record's time, else the file's birth time, else its
   * modification time. */
  startedMs: number;
  /** For a session found in the agent's own store (`CaptureAgent.stored`) whose copy at `path` is
   * missing or older than the store: writes that copy, as the agent's hook would have. Call it
   * only for a session that is captured: one turned off never reaches the disk. */
  keep?(): void;
}

export interface SweepOptions {
  /** Told why an agent's store could not be read (its sessions there are left out). */
  onProblem?(message: string): void;
  /** Whether seshi already knows the session (a hook or an earlier sweep found it): one found in
   * the agent's store is then taken however long ago it started, so a turn its hook could not
   * read is caught up. */
  known?(sessionId: string): boolean;
}

/** The most `readHead` reads to finish a file's first line. */
export const FIRST_LINE_BYTES = 1024 * 1024;

/** The first `bytes` of a file as text, or more, up to `FIRST_LINE_BYTES`, to finish its first
 * line: a log's opening record (a Codex `session_meta`, a Copilot `session.start`) can be longer
 * than `bytes`, and cut short it does not parse. Empty when it cannot be read. */
export function readHead(path: string, bytes = HEAD_BYTES): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let buffer = Buffer.alloc(bytes);
    let n = readSync(fd, buffer, 0, bytes, 0);
    while (n === buffer.length && buffer.length < FIRST_LINE_BYTES && !buffer.includes(0x0a)) {
      const longer = Buffer.alloc(Math.min(buffer.length * 2, FIRST_LINE_BYTES));
      buffer.copy(longer);
      buffer = longer;
      n += readSync(fd, buffer, n, buffer.length - n, n);
    }
    return buffer.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What `agent` says a transcript is; null for one it cannot read (an agent's `identify` that
 * throws on a file it does not expect is treated as "not mine"). */
export function identifySafely(
  agent: CaptureAgent,
  path: string,
  head: string,
  host?: CaptureHost,
): TranscriptInfo | null {
  try {
    return agent.identify(path, head, host);
  } catch {
    return null;
  }
}

/** Which session a file filed as `agent`'s is (`CaptureAgent.identifyFiled`); null for one it
 * cannot read. */
export function identifyFiled(
  agent: CaptureAgent,
  path: string,
  head: string,
  host?: CaptureHost,
): TranscriptInfo | null {
  if (!agent.identifyFiled) return identifySafely(agent, path, head, host);
  try {
    return agent.identifyFiled(path, head);
  } catch {
    return null;
  }
}

/** What a file is, of `agents`, as their sweeps would file it: when more than one identifies it
 * (pi's and Oh My Pi's share a format), the one whose sweep folder holds it and does not leave it
 * to another there; else the first. */
export function identifyFile(
  agents: readonly CaptureAgent[],
  path: string,
  head: string,
  host: CaptureHost,
): { agent: CaptureAgent; info: TranscriptInfo } | undefined {
  const holds = (agent: CaptureAgent) =>
    agent.sweep.some(
      (at) => within(path, sweepRoot(at, host), host.platform) && !at.leaves?.(path, head, host),
    );
  let first: { agent: CaptureAgent; info: TranscriptInfo } | undefined;
  for (const agent of agents) {
    // Past the first that identifies it, only one whose sweep folder holds it changes the answer.
    if (first && !holds(agent)) continue;
    const info = identifySafely(agent, path, head, host);
    if (!info) continue;
    if (first || holds(agent)) return { agent, info };
    first = { agent, info };
  }
  return first;
}

export function sweepRoot(path: SweepPath, host: CaptureHost): string {
  return path.resolve ? path.resolve(host) : expandTilde(path.root, host.home);
}

/** Files at exactly the depths `path` names below its root that it says are transcripts, with
 * their paths relative to the root (`/`-separated). */
export function transcriptFiles(
  path: SweepPath,
  root: string,
): { file: string; relative: string }[] {
  const out: { file: string; relative: string }[] = [];
  const deepest = Math.max(...path.depths);
  const walk = (dir: string, relative: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const beside = path.enters ? new Set(entries.map((e) => e.name)) : undefined;
    for (const entry of entries) {
      const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < deepest && (!beside || path.enters?.(rel, beside))) walk(full, rel, depth + 1);
      } else if (entry.isFile() && path.depths.includes(depth) && path.match(rel)) {
        out.push({ file: full, relative: rel });
      }
    }
  };
  walk(root, "", 1);
  return out;
}

function startedMs(info: TranscriptInfo, birthtimeMs: number, mtimeMs: number): number {
  const fromRecord = info.started_at ? Date.parse(info.started_at) : Number.NaN;
  if (Number.isFinite(fromRecord)) return fromRecord;
  return birthtimeMs > 0 ? birthtimeMs : mtimeMs;
}

/** Every transcript of `agent` that started at or after `sinceMs`: its files, and the sessions
 * in its own store (`CaptureAgent.stored`) that are newer than seshi's copy of them, or that seshi
 * has no copy of. A session is found once, whichever way. */
export async function sweepAgent(
  agent: CaptureAgent,
  host: CaptureHost,
  sinceMs: number,
  options: SweepOptions = {},
): Promise<FoundTranscript[]> {
  const found = sweepFiles(agent, host, sinceMs);
  if (!agent.stored) return found;
  let stored: StoredSession[];
  try {
    stored = await agent.stored(host, sinceMs);
  } catch (err) {
    options.onProblem?.((err as Error).message);
    return found;
  }
  const at = new Map(found.map((f, i) => [f.info.session_id, i]));
  for (const session of stored) {
    const path = handedTranscriptPath(host, agent, session.info.session_id);
    if (!path) continue;
    // seshi's copy is as new as the store: the files above found it, or left it out for its age.
    // Dated the same, the store may say it changed since within the second.
    const copied = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (copied !== undefined && copied > session.updatedMs) continue;
    if (copied === session.updatedMs && (session.current?.(startOf(path)) ?? true)) {
      continue;
    }
    const started = startedMs(session.info, 0, session.updatedMs);
    if (started < sinceMs && !options.known?.(session.info.session_id)) continue;
    const entry: FoundTranscript = {
      agent,
      path,
      info: session.info,
      size: 0,
      mtimeMs: session.updatedMs,
      startedMs: started,
      keep: () => keepStored(path, session),
    };
    const i = at.get(session.info.session_id);
    if (i === undefined) found.push(entry);
    else found[i] = entry;
  }
  return found;
}

/** The first `HEAD_BYTES` of a file, however long its first line: a one-line document's head. */
function startOf(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.subarray(0, readSync(fd, buffer, 0, HEAD_BYTES, 0)).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Write a stored session's transcript to seshi's copy, dated when the session last changed: a
 * copy that is already the same is left as it is, so nothing is sent again. */
function keepStored(path: string, session: StoredSession): void {
  const copy = readText(path);
  const text = session.transcript(copy);
  if (copy !== text) writePrivateFile(path, text);
  const changed = new Date(session.updatedMs);
  utimesSync(path, changed, changed);
}

function sweepFiles(agent: CaptureAgent, host: CaptureHost, sinceMs: number): FoundTranscript[] {
  const found: FoundTranscript[] = [];
  for (const path of agent.sweep) {
    for (const { file } of transcriptFiles(path, sweepRoot(path, host))) {
      let stat: import("node:fs").Stats;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (stat.mtimeMs < sinceMs || stat.size === 0) continue;
      const head = readHead(file);
      const info = identifySafely(agent, file, head, host);
      if (!info || path.leaves?.(file, head, host)) continue;
      const started = startedMs(info, stat.birthtimeMs, stat.mtimeMs);
      if (started < sinceMs) continue;
      found.push({
        agent,
        path: file,
        info,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        startedMs: started,
      });
    }
  }
  return found;
}
