import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, openSync, readSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptureAgent,
  type CaptureHost,
  type CaptureRequest,
  type HookCapture,
  handedTranscriptPath,
  hookHandler,
  keptSessionDir,
} from "@seshi/kit";
import { writeRecent, writeTraced } from "./current";
import { writePrivateFile } from "./files";
import { heldOr, judgedBy } from "./history";
import { resolveLabels } from "./labels";
import type { CapturePaths } from "./paths";
import { headCommitAt, placeKeys, sessionPlaces } from "./place";
import { type Decision, decide, folderRule, type Place, turnedOff } from "./rules";
import { captureRules } from "./rules-cache";
import { appendSpool } from "./spool";
import {
  denialOf,
  labelsOpen,
  readState,
  type SessionState,
  sessionKey,
  stateFacts,
} from "./state";

export interface HookRun {
  agent: CaptureAgent;
  event: string;
  payload: unknown;
  host: CaptureHost;
  paths: CapturePaths;
  now?: Date;
  /** Another copy of seshi's hooks just made the same call, and captured and answered it: do
   * neither again (a handler that `blocks` still stops the message). */
  copy?: boolean;
}

export interface HookOutcome {
  spooled: HookCapture[];
  skipped: { session_id: string; decision: Decision }[];
  envFileWritten?: string;
  ignored?: string;
  /** For a session the hook announced: whether it is captured, and why. */
  announced?: { session_id: string; decision: Decision };
  /** What the person asked the hook to do for their session (the command carries it out). */
  requested?: { action: CaptureRequest; session: HookCapture };
  /** What the handler asked to tell the person. */
  said?: string;
  /** Why a captured session's transcript could not be read (it is spooled all the same, and a
   * sweep finds it where the agent keeps it). */
  problems?: string[];
  /** Where a tool's result was kept, for a captured session (`HookResult.toolResult`). */
  kept?: string;
}

/** What a copy of a blocking hook says for a `/session-capture off|on|share|unshare` the other
 * copy carries out (and answers): it stops the message without doing it twice. */
export const COPY_CARRIED_OUT = "Session Capture · done once, by another copy of seshi's hooks";

/** A value as one shell word: single-quoted, with any single quote in it closed and escaped. */
export function shellWord(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Run one hook. Throws on a payload the handler cannot read or a state file that cannot be
 * read (the command logs it and still exits 0). */
export async function runHook(run: HookRun): Promise<HookOutcome> {
  const handler = hookHandler(run.agent, run.event);
  if (!handler) {
    return { spooled: [], skipped: [], ignored: `${run.agent.name} has no '${run.event}' hook` };
  }
  const parsed = handler.parse(run.payload, run.host);
  if (parsed.ignored) return { spooled: [], skipped: [], ignored: parsed.ignored };
  const result = run.copy ? { ...parsed, captures: [], toolResult: undefined } : parsed;
  const outcome: HookOutcome = { spooled: [], skipped: [] };
  if (result.exportEnv) {
    const lines = Object.entries(result.exportEnv.vars)
      .map(([name, value]) => `export ${name}=${shellWord(value)}\n`)
      .join("");
    appendFileSync(result.exportEnv.file, lines);
    outcome.envFileWritten = result.exportEnv.file;
  }
  if (result.active?.cwd) {
    writeRecent(run.paths, {
      agent: run.agent.name,
      session_id: result.active.session_id,
      cwd: result.active.cwd,
      at: (run.now ?? new Date()).toISOString(),
    });
  }
  if (result.traced) {
    writeTraced(run.paths, {
      agent: run.agent.name,
      ...result.traced,
      at: (run.now ?? new Date()).toISOString(),
    });
  }
  // Another copy of seshi's hooks captured and answered this call: only the local notes above,
  // unless the answer also stops the person's message, which every copy must then give.
  if (run.copy) {
    if (!handler.blocks) return outcome;
    if (result.request) {
      outcome.said = COPY_CARRIED_OUT;
      return outcome;
    }
  }
  if (result.request) outcome.requested = result.request;
  if (result.say) outcome.said = result.say;
  if (result.captures.length === 0 && !result.announce && !result.toolResult) return outcome;

  const now = run.now ?? new Date();
  const [{ rules, error, labels }, state] = [
    await captureRules(run.host, run.paths),
    readState(run.paths),
  ];
  const judge = (capture: HookCapture) => {
    const known = state.sessions[sessionKey(run.agent.name, capture.session_id)];
    const cwd = capture.cwd ?? known?.cwd;
    const entry = known ?? {
      agent: run.agent.name,
      session_id: capture.session_id,
      first_seen: now.toISOString(),
    };
    const parent = entry.parent_session_id ?? capture.parent_session_id;
    // pi's and Oh My Pi's by their logs too, as the status line and uploads judge them. Without
    // looking for logs that moved (`locate` reads every folder of the agent's sessions): Oh My Pi
    // gives a hook at shutdown little time, and the uploader looks for them before it sends.
    const {
      state: view,
      session: subject,
      held,
    } = judgedBy(
      run.agent,
      run.host,
      state,
      known,
      parent === undefined ? entry : { ...entry, parent_session_id: parent },
      { path: capture.transcript_path, locate: false },
    );
    // What was recorded of its folders too, for when one is gone.
    const { read, ...where } = sessionPlaces(view, run.agent.name, subject, cwd, {
      parentId: capture.parent_session_id,
      folders: capture.folders,
    });
    const decision = decide(
      {
        rules,
        ...(error !== undefined ? { rulesError: error } : {}),
        ...where,
        ...stateFacts(view, run.agent.name, subject, now, capture.parent_session_id),
      },
      run.host.platform,
    );
    return { known, decision, place: where.place, places: placeKeys(read), held };
  };
  // Labels are resolved here, in the agent's environment (the uploader runs in its own), when
  // the session is first seen, and kept in its state: every later upload sends the same ones.
  const labelsOf = (known: SessionState | undefined, place: Place) => {
    if (!labelsOpen(known)) return undefined;
    const resolved = resolveLabels(labels, place, run.host.env, run.host.platform);
    if (resolved.problems.length > 0) {
      outcome.problems = [
        ...(outcome.problems ?? []),
        ...resolved.problems.map((p) => `labels: left out ${p}`),
      ];
    }
    return resolved.labels;
  };
  if (result.announce) {
    // Only said: a Stop still spools it, and the uploader holds it.
    const { decision, held } = judge(result.announce);
    outcome.announced = {
      session_id: result.announce.session_id,
      decision: heldOr(decision, held),
    };
  }
  for (const capture of result.captures) {
    const { known, decision, place, places } = judge(capture);
    if (!decision.capture) {
      if (capture.transcript !== undefined || capture.read)
        forgetHandedTranscript(run.host, run.agent, capture.session_id);
      outcome.skipped.push({ session_id: capture.session_id, decision });
      if (respoolPausedSession(run, capture, known, decision, now, places)) continue;
      // Recorded while in a repo, so it's held once the repo goes, unless capture is off for this
      // user here, whatever rule decided: nothing drains those until it's back on. And wherever
      // an org or repo rule kept it out.
      const on = rules.enabled || folderRule(rules, place, run.host.platform)?.capture === true;
      const inRepo = places !== undefined && on;
      const denial = denialOf(decision, places);
      if (inRepo || (capture.cwd && (decision.level === "org" || decision.level === "repo"))) {
        appendSpool(
          run.paths,
          {
            v: 1,
            kind: "seen",
            at: now.toISOString(),
            agent: run.agent.name,
            session_id: capture.session_id,
            ...(capture.cwd ? { cwd: capture.cwd } : {}),
            ...(capture.folders?.length ? { folders: capture.folders } : {}),
            ...(capture.transcript_path ? { transcript_path: capture.transcript_path } : {}),
            ...(capture.parent_session_id ? { parent_session_id: capture.parent_session_id } : {}),
            ...(capture.parent_stand_in ? { parent_stand_in: true as const } : {}),
            ...(decision.excluded
              ? {
                  excluded: {
                    entry: decision.excluded.entry,
                    from: decision.excluded.from,
                    reason: decision.reason,
                  },
                }
              : {}),
            ...(denial ? { denied: denial } : {}),
            ...(places ? { places } : {}),
          },
          now,
        );
      }
      continue;
    }
    const path =
      capture.transcript === undefined && !capture.read
        ? capture.transcript_path
        : await keep(run, capture, outcome);
    const commit = headCommitAt(capture.cwd ?? known?.cwd);
    const sessionLabels = labelsOf(known, place);
    appendSpool(
      run.paths,
      {
        v: 1,
        kind: "capture",
        at: now.toISOString(),
        agent: run.agent.name,
        event: run.event,
        session_id: capture.session_id,
        ...(path ? { transcript_path: path } : {}),
        ...(capture.cwd ? { cwd: capture.cwd } : {}),
        ...(capture.folders?.length ? { folders: capture.folders } : {}),
        ...(capture.parent_session_id ? { parent_session_id: capture.parent_session_id } : {}),
        ...(capture.parent_stand_in ? { parent_stand_in: true as const } : {}),
        ...(capture.final ? { final: true } : {}),
        ...(commit ? { commit } : {}),
        ...(capture.harness_version ? { harness_version: capture.harness_version } : {}),
        ...(capture.model ? { model: capture.model } : {}),
        ...(sessionLabels ? { labels: sessionLabels } : {}),
        ...(places ? { places } : {}),
      },
      now,
    );
    const { transcript: _, read: _read, ...spooled } = capture;
    outcome.spooled.push(path ? { ...spooled, transcript_path: path } : spooled);
  }
  if (result.toolResult) {
    // Judged like the session's own captures: a session turned off or paused, or in a folder the
    // rules exclude, keeps nothing of what its tools return.
    const { session, entry } = result.toolResult;
    const { decision } = judge(session);
    if (decision.capture) outcome.kept = keepToolResult(run, session.session_id, entry, now);
    else {
      outcome.skipped.push({ session_id: session.session_id, decision });
      // Turned off by a rule since (a folder, the repo): what was kept of it goes too.
      if (turnedOff(decision)) forgetHandedTranscript(run.host, run.agent, session.session_id);
    }
  }
  return outcome;
}

/** One tool result, as a file of its own beside the session (parallel tools finish at once),
 * readable only by this user; named so that a listing sorts them in the order they came, to the
 * microsecond (each hook is a process of its own, and two can finish in one millisecond). */
function keepToolResult(
  run: HookRun,
  sessionId: string,
  entry: Record<string, unknown>,
  now: Date,
): string {
  const dir = keptSessionDir(run.host, run.agent.name, sessionId);
  if (!dir) throw new Error(`${run.agent.name}: unusable session id '${sessionId}'`);
  const micros = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const name = `${micros.toString().padStart(17, "0")}-${randomBytes(6).toString("hex")}.json`;
  const path = join(dir, "results", name);
  writePrivateFile(path, JSON.stringify({ ...entry, at: now.toISOString() }));
  return path;
}

/** A transcript the hook was handed whole, or read once the session is captured, written where
 * the uploader reads it, readable only by this user. Only a captured session's is written: one
 * turned off never reaches the disk. A transcript that cannot be read now (the agent's store
 * busy, or the session not in it yet) is left to the uploader, which finds it there (`locate`,
 * the sweep): the session is spooled all the same, and the problem said. */
async function keep(
  run: HookRun,
  capture: HookCapture,
  outcome: HookOutcome,
): Promise<string | undefined> {
  const path = handedTranscriptPath(run.host, run.agent, capture.session_id);
  if (!path) throw new Error(`${run.agent.name}: unusable session id '${capture.session_id}'`);
  if (capture.transcript !== undefined) {
    writePrivateFile(path, capture.transcript);
    return path;
  }
  let read: Awaited<ReturnType<NonNullable<HookCapture["read"]>>>;
  try {
    read = await (capture.read as NonNullable<HookCapture["read"]>)(() => keptHead(path));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    outcome.problems = [
      ...(outcome.problems ?? []),
      `${run.agent.name}: could not read session ${capture.session_id} yet: ${why}`,
    ];
    return undefined;
  }
  if (read === undefined) return path;
  writePrivateFile(path, read.transcript);
  if (read.changedMs !== undefined) {
    const changed = new Date(read.changedMs);
    utimesSync(path, changed, changed);
  }
  return path;
}

/** The start of seshi's copy, which tells what it was built from; undefined without one. */
function keptHead(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(64 * 1024);
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Remove seshi's copy of a session it was handed whole, and whatever its hooks kept beside it
 * (tool results, and the file built from them): a session turned off keeps none. */
export function forgetHandedTranscript(
  host: CaptureHost,
  agent: Pick<CaptureAgent, "name" | "encoding">,
  sessionId: string,
): void {
  const path = handedTranscriptPath(host, agent, sessionId);
  if (path) rmSync(path, { force: true });
  const kept = keptSessionDir(host, agent.name, sessionId);
  if (kept) rmSync(kept, { recursive: true, force: true });
}

function respoolPausedSession(
  run: HookRun,
  capture: HookCapture,
  known: SessionState | undefined,
  decision: Decision,
  now: Date,
  places: Record<string, string> | undefined,
): boolean {
  if (decision.frozen === undefined) return false;
  const pausedTranscriptMoved =
    known?.frozen !== undefined &&
    known.path !== undefined &&
    capture.transcript_path !== undefined &&
    capture.transcript_path !== known.path;
  if (known?.frozen !== undefined && !pausedTranscriptMoved) return false;
  appendSpool(
    run.paths,
    {
      v: 1,
      kind: "paused",
      at: now.toISOString(),
      agent: run.agent.name,
      session_id: capture.session_id,
      ...(capture.cwd ? { cwd: capture.cwd } : {}),
      ...(capture.folders?.length ? { folders: capture.folders } : {}),
      ...(capture.transcript_path ? { transcript_path: capture.transcript_path } : {}),
      ...(capture.parent_session_id ? { parent_session_id: capture.parent_session_id } : {}),
      ...(capture.parent_stand_in ? { parent_stand_in: true as const } : {}),
      ...(places ? { places } : {}),
    },
    now,
  );
  return true;
}
