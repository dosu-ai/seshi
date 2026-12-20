import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { ServerError } from "@seshi/client";
import {
  type CaptureAgent,
  type CaptureHost,
  handedTranscriptPath,
  keptAgentDir,
  type TranscriptInfo,
} from "@seshi/kit";
import {
  type Claims,
  Forbidden,
  OffsetMismatch,
  SessionConflict,
  SessionExcluded,
  SessionRejected,
  type StaleSession,
  type StoreSessionResult,
  type Upload,
  VERSION,
} from "@seshi/model";
import { pruneTraced } from "./current";
import { appendLog } from "./files";
import {
  type History,
  historyFacts,
  keepHistory,
  type LogRead,
  type ScanCache,
  scannedBytes,
  sessionHistory,
  sharedLogHistory,
  unchangedLog,
} from "./history";
import { resolveLabels } from "./labels";
import { OrgRulesKeeper } from "./org-rules";
import type { CapturePaths } from "./paths";
import { headCommitAt, placeKeys, placeOf, readingsToKeep, sessionPlaces } from "./place";
import {
  type DecideInput,
  type Decision,
  decide,
  type Place,
  type RepoConfig,
  turnedOff,
  turnedOnSince,
} from "./rules";
import { captureRules, compileExcludes, type RulesSnapshot } from "./rules-cache";
import { type HoldWord, RetractRefused, type SessionSink, SignInNeeded } from "./sink";
import { readSpool, removeSpool, type SpoolEntry, spoolEntryMs } from "./spool";
import {
  addDenials,
  type CaptureState,
  clearUploadScope,
  type Denial,
  denialOf,
  freeze,
  isPaused,
  KEPT_IN_STORE_MS,
  keepPlaces,
  keptPlaces,
  labelsOpen,
  liftDenials,
  markExcluded,
  newPlaces,
  newSecret,
  noteDenial,
  otherFolders,
  pauseWindows,
  placesAgreeing,
  readState,
  type SentCheck,
  type SessionState,
  sameUploadScope,
  seenIn,
  sendLimit,
  sessionKey,
  sessionToggle,
  stateFacts,
  updateState,
  uploadedOffset,
  uploadId,
  waitsForParent,
} from "./state";
import { type FoundTranscript, identifyFiled, readHead, sweepAgent } from "./sweep";
import { admitsHistory, isIn, recordedOutside } from "./upload-scope";
import type { HeldUploaderLock } from "./uploader-lock";

export interface PreRedactInput {
  /** The upload format (`claude-code`). */
  agent: string;
  encoding: "jsonl" | "json";
  text: string;
  /** What the last piece of this session left (withheld call ids); none for a whole log. */
  carried?: Record<string, unknown>;
}

/** Client-side pre-redaction (F2.4), so secrets never leave the machine. It must be
 * deterministic and keep one output line per input line, so a whole log sent again still
 * extends what was stored. Branch 07 provides one over the org's rule packs. */
export interface PreRedactor {
  redact(
    input: PreRedactInput,
  ):
    | Promise<{ text: string; carried?: Record<string, unknown> }>
    | { text: string; carried?: Record<string, unknown> };
}

export const NO_PREREDACTION: PreRedactor = {
  redact: ({ text, carried }) => ({ text, ...(carried ? { carried } : {}) }),
};

/** The uploader as an upload names it: `seshi/0.15.0 darwin-arm64`. */
export function clientOf(host: Pick<CaptureHost, "platform">, arch: string = process.arch): string {
  return `seshi/${VERSION} ${host.platform}-${arch}`;
}

export type GitIdentity = (cwd: string) => Promise<{ email?: string; name?: string }>;

/** `git config user.email` and `user.name` in `cwd`, each bounded at 2 s, with `env` (the
 * command's environment) laid over the process's, so git reads the global config of the home
 * the command runs in (`HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`). */
export const gitIdentityIn =
  (env: Readonly<Record<string, string | undefined>> = {}): GitIdentity =>
  async (cwd) => {
    const read = async (key: string): Promise<string | undefined> => {
      try {
        const proc = Bun.spawn(["git", "-C", cwd, "config", "--get", key], {
          env: { ...process.env, ...env },
          stdout: "pipe",
          stderr: "ignore",
          stdin: "ignore",
        });
        const timer = setTimeout(() => proc.kill(), 2000);
        const text = await new Response(proc.stdout).text();
        clearTimeout(timer);
        return (await proc.exited) === 0 && text.trim() ? text.trim() : undefined;
      } catch {
        return undefined;
      }
    };
    const [email, name] = await Promise.all([read("user.email"), read("user.name")]);
    return { ...(email ? { email } : {}), ...(name ? { name } : {}) };
  };

export const gitIdentity: GitIdentity = gitIdentityIn();

export interface UploaderOptions {
  paths: CapturePaths;
  host: CaptureHost;
  agents: readonly CaptureAgent[];
  /** Where sessions go; built once, on first need. */
  sink: () => Promise<SessionSink>;
  /** The capture rules; from the CLI config (cached) and the server's list by default. */
  rules?: () => Promise<RulesSnapshot>;
  /** How long a copy of the server's capture rules is used before it is asked about again.
   * Default 5 minutes. */
  orgRulesRefreshMs?: number;
  preRedact?: PreRedactor;
  git?: GitIdentity;
  now?: () => Date;
  /** Where log lines go; the capture log by default. */
  log?: (line: string) => void;
  /** How often to sweep while running. Default 15 minutes. */
  sweepIntervalMs?: number;
  /** How often to ask the server which sessions are stale (X4.9). Default 1 hour. */
  staleIntervalMs?: number;
  /** A stale session's rebuild waits a random time up to this long, so the machines of a team
   * do not all resend every session in the hour a normalizer bump lands. Default 24 hours. */
  resendSpreadMs?: number;
  /** The most rebuilds one pass sends; the rest wait for the next pass. Default 2. */
  rebuildsPerPass?: number;
  /** In [0, 1): where in `resendSpreadMs` a rebuild lands. `Math.random` by default. */
  random?: () => number;
  /** Stop after this long with nothing to do. Default 5 minutes. */
  idleMs?: number;
  /** While uploads or retractions wait to retry, stay up until this long after the last
   * success (F9.1, revised 15 Nov 2026). Default 30 minutes. */
  retryWindowMs?: number;
  /** How often to look at the spool. Default 2 s. */
  pollMs?: number;
  /** The most bytes one chunk carries; a longer tail goes in several. Default 8 MiB. */
  maxChunkBytes?: number;
  /** The first retry's delay; it doubles per failure in a row up to `retryMaxMs`. */
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface PassOptions {
  /** Sweep now, whatever the timer says. */
  sweep?: boolean;
  /** Sweep from this time instead of when capture was installed (`seshi upload --since`). */
  sweepSince?: Date;
  /** Look only at these sessions (keys). */
  only?: ReadonlySet<string>;
  /** Send only sessions whose history, as this pass reads it, this takes (`seshi upload --in`):
   * one that moved out since it was picked sends no more. */
  admits?: (session: SessionState) => boolean;
}

export interface PassSummary {
  /** Spool entries taken in. */
  taken: number;
  /** Sessions the sweep found. */
  found: number;
  /** Uploads the server answered. */
  uploaded: number;
  retracted: number;
  /** Sessions refused or failing this pass. */
  failed: number;
  /** Sessions with something not yet uploaded at the end of the pass. */
  queued: number;
  /** Of those, the uploads and retractions waiting to retry after a failure (backoff): work
   * still pending, so the pass is not idle. */
  retrying?: number;
  /** Set when a sign-in is needed; nothing was sent after it. */
  signIn?: string;
  /** Set when the server said it was busy (429 or 503 with `Retry-After`): nothing was sent
   * after it, and this is how long it asked to wait, in ms. */
  busyMs?: number;
}

interface PassProgress {
  succeeded: boolean;
  transientFailure?: string;
}

interface UploadProgress extends PassProgress {
  /** The rules in force at the end: the server's list may have changed during the pass. */
  snapshot: RulesSnapshot;
  /** Uploads waited for the server's capture rules. */
  held?: boolean;
}

const SECOND = 1000;
/** How many embedded sessions a retraction retracts at once. */
const RETRACT_AT_ONCE = 8;

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

/** The hash of a retraction secret, as the server keeps it. */
export function retractHash(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** A fresh idempotency key for a rebuild: kept in the state until the rebuild is answered, so
 * a retry after a lost answer is not built and reviewed twice (X4.7). */
export function rebuildKey(): string {
  return `rebuild-${randomUUID()}`;
}

function newlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/** Where the first `lines` lines of `bytes` end: just past the newline ending the last. */
function linesEnd(bytes: Buffer, lines: number): number {
  let end = 0;
  for (let i = 0; i < lines; i++) {
    const at = bytes.indexOf(0x0a, end);
    if (at === -1) break;
    end = at + 1;
  }
  return end;
}

function transient(err: unknown): boolean {
  if (err instanceof ServerError) {
    return err.status >= 500 || err.status === 408 || err.status === 429;
  }
  return !(
    err instanceof SessionRejected ||
    err instanceof Forbidden ||
    err instanceof SessionConflict
  );
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function markRebuildAnswered(s: SessionState, rebuild: Rebuild): void {
  if (rebuild.for) s.rebuilt_for = rebuild.for;
  if (s.rebuild?.key === rebuild.key) delete s.rebuild;
}

function rebuildIdempotencyKey(rebuild: Rebuild, end: number): string {
  return `${rebuild.key}@${end}`;
}

type HookSpoolEntry = Extract<SpoolEntry, { kind: "capture" | "seen" | "paused" }>;

function followsTranscriptPath(
  entry: HookSpoolEntry,
  session: SessionState,
): entry is HookSpoolEntry & { transcript_path: string } {
  return !!entry.transcript_path && (entry.kind !== "seen" || !session.path);
}

/** What hooks queued, taken into `state`: where each session's transcript is, every folder it was
 * in, its parent and labels, and whether it ended, was paused or excluded. Entries for an agent
 * `knows` doesn't are left out; it returns those agents. */
export function takeHookEntries(
  state: CaptureState,
  entries: readonly SpoolEntry[],
  knows: (agent: string) => boolean,
): string[] {
  const unknown: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== "capture" && entry.kind !== "seen" && entry.kind !== "paused") continue;
    if (!knows(entry.agent)) {
      unknown.push(entry.agent);
      continue;
    }
    const key = sessionKey(entry.agent, entry.session_id);
    const session: SessionState = state.sessions[key] ?? {
      agent: entry.agent,
      session_id: entry.session_id,
      first_seen: entry.at,
    };
    // A hook saw it: no longer only a backfill's.
    delete session.backfill_skipped;
    // A hook left it out by its repo: recorded.
    if (entry.kind === "seen" && entry.places) session.left_out ??= entry.at;
    if (entry.kind === "seen" && entry.denied) addDenials(session, entry.denied);
    if (entry.kind === "capture") liftDenials(session, entry.places);
    if (followsTranscriptPath(entry, session)) session.path = entry.transcript_path;
    for (const folder of entry.folders ?? []) seenIn(session, folder);
    if (entry.cwd) seenIn(session, entry.cwd);
    // A root standing in for a parent not known yet never replaces one that is known.
    const standIn = entry.parent_stand_in === true;
    if (
      entry.parent_session_id &&
      !(standIn && session.parent_session_id && !session.parent_stand_in)
    ) {
      session.parent_session_id = entry.parent_session_id;
      if (standIn) session.parent_stand_in = true;
      else delete session.parent_stand_in;
    }
    // After its parent's earlier entries: a reading that disagrees with theirs is not kept.
    keepPlaces(session, placesAgreeing(state, session, entry.places));
    if (entry.kind === "capture") {
      // A hook that was already waiting for the uploader when the user
      // scoped a backfill cannot cancel that newer restriction.
      if (
        session.upload_folders &&
        Date.parse(entry.at) > Date.parse(session.upload_scoped_at ?? session.first_seen)
      ) {
        clearUploadScope(session);
      }
      if (entry.final) session.final = true;
    }
    // A hook found an entry of the exclude list deciding it: off for good.
    if (entry.kind === "seen" && entry.excluded) {
      const { reason, ...excluded } = entry.excluded;
      markExcluded(session, excluded, reason, entry.at);
    }
    if (entry.kind === "capture" && entry.harness_version) {
      session.harness_version = entry.harness_version;
    }
    if (entry.kind === "capture" && entry.model) session.model = entry.model;
    if (entry.kind === "capture" && entry.commit) session.commit = entry.commit;
    // The first labels a hook resolved for the session stay; later hooks' never replace them.
    // They do replace labels this uploader resolved for it before anything was sent (a sweep
    // that found the session before its hook's entry reached the spool).
    if (entry.kind === "capture" && entry.labels && labelsOpen(session)) {
      session.labels = entry.labels;
      delete session.labels_by;
    }
    if (entry.kind === "paused" && !turnedOnSince(session.toggle, session.toggled_at, entry.at)) {
      freeze(session, entry.at, uploadedOffset(session));
    }
    session.last_seen = entry.at;
    state.sessions[key] = session;
    state.agents[entry.agent] ??= { installed_at: entry.at };
    const agent = state.agents[entry.agent];
    if (agent && (!agent.hooks_at || agent.hooks_at < entry.at)) agent.hooks_at = entry.at;
  }
  return unknown;
}

function shouldRelocate(session: SessionState): boolean {
  return session.path ? !existsSync(session.path) : session.toggle !== undefined;
}

/** Owner-only when the repo's `.seshi/config.toml` or the session itself (a private backfill)
 * asks for it; otherwise nothing, so the server's default stands. */
function visibilityClaim(
  config: RepoConfig | undefined,
  session: SessionState,
): { visibility?: "owner" } {
  return config?.visibility === "owner" || session.visibility === "owner"
    ? { visibility: "owner" }
    : {};
}

/** Every folder a find names, its `cwd` last, as the state keeps them. */
function foldersOf(info: TranscriptInfo): string[] {
  const all = [
    ...(info.folders ?? []).filter((f) => f !== info.cwd),
    ...(info.cwd ? [info.cwd] : []),
  ];
  return [...new Set(all)];
}

function mustSendWhole(
  session: SessionState,
  path: string,
  from: string,
  limit: number,
  agent: CaptureAgent,
): boolean {
  const transcriptMoved = session.sent_path !== undefined && session.sent_path !== path;
  const offset = session.file_offset ?? 0;
  return (
    transcriptMoved ||
    !session.stored ||
    limit < offset ||
    !agent.chunkable ||
    replacedSince(session, from, offset)
  );
}

/** Every folder `text` names is one `session` was judged by. */
function namesOnlyJudged(agent: CaptureAgent, text: string, session: SessionState): boolean {
  const judged = new Set(session.folders ?? (session.cwd ? [session.cwd] : []));
  return (agent.folders?.(text) ?? []).every((folder) => judged.has(folder));
}

const CHECK_BYTES = 4096;

/** The check `sent_check` keeps of the open file `fd` up to `end`. With `held`, bytes of it
 * already read from `start`: of those, what was read, not what the file holds now. */
function fdCheck(fd: number, end: number, held?: { bytes: Buffer; start: number }): SentCheck {
  const hash = (at: number, length: number) => {
    const fromFile = held ? Math.max(0, Math.min(length, held.start - at)) : length;
    const buffer = Buffer.alloc(fromFile);
    const read = readSync(fd, buffer, 0, fromFile, at);
    const parts: Buffer[] = [buffer.subarray(0, read)];
    if (held && fromFile < length) {
      parts.push(held.bytes.subarray(at + fromFile - held.start, at + length - held.start));
    }
    return createHash("sha256").update(Buffer.concat(parts)).digest("hex");
  };
  const length = Math.min(CHECK_BYTES, end);
  const { mtimeMs, ctimeMs } = fstatSync(fd);
  return {
    head: hash(0, length),
    seam: hash(end - length, length),
    end,
    mtime: mtimeMs,
    ctime: ctimeMs,
  };
}

/** The check `sent_check` keeps of `path` up to `end`; undefined when it cannot be read. */
export function fileCheck(path: string, end: number): SentCheck | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return fdCheck(fd, end);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The file at the session's path is not the one its sent bytes came from. A file shorter than
 * what was sent is sent whole anyway (`limit < offset`); one whose modified and changed times
 * are both as they were is taken to be the same. A copy that keeps the modified time (`cp -p`, a
 * restore) still gets a changed time of its own, so its bytes are compared. */
function replacedSince(session: SessionState, from: string, offset: number): boolean {
  const sent = session.sent_check;
  if (!sent || offset === 0 || sent.end > offset) return false;
  if (sent.mtime !== undefined && sent.ctime !== undefined) {
    try {
      const { mtimeMs, ctimeMs } = statSync(from);
      if (mtimeMs === sent.mtime && ctimeMs === sent.ctime) return false;
    } catch {
      return false;
    }
  }
  const now = fileCheck(from, sent.end);
  return now !== undefined && (now.head !== sent.head || now.seam !== sent.seam);
}

/** The session's transcript as `path` identifies it, or why it is not that session's. */
function whyNotSessionTranscript(
  agent: CaptureAgent,
  host: CaptureHost,
  path: string,
  session: SessionState,
): { info: TranscriptInfo; why?: undefined } | { info?: undefined; why: string } {
  const info = identifyFiled(agent, path, readHead(path), host);
  if (info?.session_id === session.session_id) return { info };
  return {
    why: info
      ? `${path} is session ${info.session_id}'s transcript`
      : `${path} is not a ${agent.name} transcript`,
  };
}

function mayReplaceOwnSession(session: SessionState): boolean {
  return session.stored === true || session.sent === true;
}

type SessionStep = (session: SessionState) => void;

type Rebuild = NonNullable<SessionState["rebuild"]>;

/** Parents' logs a send-time check found, by session id (`Uploader.off`). */
type ParentLogs = ReadonlyMap<string, string>;

interface SyncOutcome {
  uploaded: number;
  failed?: boolean;
  transient?: string;
  /** The server asked for a pause of this many ms (429 or 503 with `Retry-After`): the pass
   * sends no more. */
  busyMs?: number;
  signIn?: string;
}

/** The pause a server asked for, in ms, when it refused for load (429 or 503 with
 * `Retry-After`, such as `ingest_busy`); undefined otherwise. */
function busyFor(err: unknown): number | undefined {
  if (!(err instanceof ServerError) || (err.status !== 429 && err.status !== 503)) return undefined;
  return err.retryAfterMs;
}

/** How the next send of one sync differs from a plain one. */
interface Retry {
  replace: boolean;
  forceWhole: boolean;
  recoveries: number;
  /** The whole log in one upload, not a capped first piece: the server holds more of it. */
  uncapped: boolean;
}

/** One send: the session as read before it, what it carries and how. */
interface Attempt {
  session: SessionState;
  limit: number;
  whole: boolean;
  replacing: boolean;
  rebuild: Rebuild | undefined;
  piece: { text: string; end: number };
  /** A whole log's first piece, cut at the chunk cap: the rest follows as chunks. */
  firstPiece: boolean;
  /** `sent_check` of the file the piece came from, up to its end. */
  check: SentCheck | undefined;
  secret: string;
  /** The org redacts this session's tool calls (`capture.redact_tool_calls`): the agent's pass
   * runs on the piece before pre-redaction. */
  redactToolCalls: boolean;
}

interface Sent {
  result: StoreSessionResult;
  redacted: { text: string; carried?: Record<string, unknown> };
  keptLength: boolean;
  /** The sessions the upload embeds (`CaptureAgent.embedded`). */
  embedded?: string[];
}

/** What an answer leads to: the state changes to save after it, in order, then whether to send
 * again. */
interface Handled {
  saves: SessionStep[];
  next: { again: Retry } | { stop: Omit<SyncOutcome, "uploaded"> };
}

function refusalCode(err: unknown): string {
  return err instanceof SessionRejected
    ? err.code
    : err instanceof SessionConflict
      ? "conflict"
      : err instanceof Forbidden
        ? "forbidden"
        : err instanceof ServerError
          ? err.code
          : "refused";
}

function onOffsetMismatch(expected: number, attempt: Attempt, retry: Retry, size: number): Handled {
  const recoveries = retry.recoveries + 1;
  if (expected === 0 || attempt.session.aligned === false || expected > size) {
    return {
      saves:
        expected === 0
          ? [
              (s) => {
                s.stored = false;
                s.file_offset = 0;
                s.server_offset = 0;
              },
            ]
          : [],
      next: { again: { ...retry, forceWhole: true, recoveries } },
    };
  }
  return {
    saves: [
      (s) => {
        s.file_offset = expected;
        s.server_offset = expected;
        delete s.shipped;
        if (s.frozen && s.frozen.offset < expected) s.frozen.offset = expected;
      },
    ],
    next: { again: { ...retry, forceWhole: false, recoveries } },
  };
}

function onConflictReplaceOwn(retry: Retry): Handled {
  return {
    saves: [],
    next: { again: { ...retry, replace: true, recoveries: retry.recoveries + 1 } },
  };
}

/** Whether `session` has records but no local copy: a chat only in its agent's store, or one whose
 * copy a hook removed. */
function recordsWithoutCopy(session: SessionState): boolean {
  const records = session.places !== undefined || session.left_out !== undefined;
  return records && !(session.path !== undefined && existsSync(session.path));
}

export class Uploader {
  private readonly paths: CapturePaths;
  private readonly host: CaptureHost;
  private readonly agents: Map<string, CaptureAgent>;
  private readonly sinkFactory: () => Promise<SessionSink>;
  /** The status word of the last hold this pass met (`SignInNeeded.word`). */
  private holdWord: HoldWord = "sign in";
  private readonly rulesOf: () => Promise<RulesSnapshot>;
  private readonly preRedact: PreRedactor;
  private readonly orgRules: OrgRulesKeeper;
  private readonly git: GitIdentity;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly sweepIntervalMs: number;
  private readonly logged = new Set<string>();
  private readonly staleIntervalMs: number;
  private readonly resendSpreadMs: number;
  private readonly rebuildsPerPass: number;
  private readonly random: () => number;
  private rebuildsLeft = 0;
  /** When the oldest work entry this pass took was spooled: its wait began then, not when the
   * pass took it. */
  private takenSinceMs?: number;
  private nextStaleCheck = 0;
  private readonly idleMs: number;
  private readonly retryWindowMs: number;
  private readonly pollMs: number;
  private readonly maxChunkBytes: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private sink: SessionSink | undefined;
  private readonly identities = new Map<string, Promise<{ email?: string; name?: string }>>();
  private readonly accounts = new Map<string, Record<string, string>>();

  constructor(options: UploaderOptions) {
    this.paths = options.paths;
    this.host = options.host;
    this.agents = new Map(options.agents.map((a) => [a.name, a]));
    this.sinkFactory = options.sink;
    this.rulesOf = options.rules ?? (() => captureRules(options.host, options.paths));
    this.preRedact = options.preRedact ?? NO_PREREDACTION;
    this.git = options.git ?? gitIdentity;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((line) => appendLog(options.paths.log, `uploader: ${line}`));
    this.sweepIntervalMs = options.sweepIntervalMs ?? 15 * 60 * SECOND;
    this.staleIntervalMs = options.staleIntervalMs ?? 60 * 60 * SECOND;
    this.resendSpreadMs = options.resendSpreadMs ?? 24 * 60 * 60 * SECOND;
    this.rebuildsPerPass = options.rebuildsPerPass ?? 2;
    this.random = options.random ?? Math.random;
    this.idleMs = options.idleMs ?? 5 * 60 * SECOND;
    this.retryWindowMs = options.retryWindowMs ?? 30 * 60 * SECOND;
    this.pollMs = options.pollMs ?? 2 * SECOND;
    this.maxChunkBytes = options.maxChunkBytes ?? 8 * 1024 * 1024;
    this.retryBaseMs = options.retryBaseMs ?? 5 * SECOND;
    this.retryMaxMs = options.retryMaxMs ?? 5 * 60 * SECOND;
    this.orgRules = new OrgRulesKeeper({
      paths: options.paths,
      now: this.now,
      log: this.log,
      retryBaseMs: this.retryBaseMs,
      retryMaxMs: this.retryMaxMs,
      rethrow: (err) => err instanceof SignInNeeded,
      compile: (exclude, redact) => ({
        ...compileExcludes(exclude, options.host.home),
        redact: compileExcludes(redact, options.host.home).rules,
      }),
      ...(options.orgRulesRefreshMs !== undefined ? { refreshMs: options.orgRulesRefreshMs } : {}),
    });
  }

  private async getSink(): Promise<SessionSink> {
    this.sink ??= await this.sinkFactory();
    return this.sink;
  }

  /** Run passes until idle for `idleMs` (never, with `keepAlive`), the signal aborts, or
   * another uploader takes the lock over. A pass whose uploads or retractions all failed, or
   * all wait in backoff, is not idle: the uploader stays up while such work is pending, for at
   * most `retryWindowMs` after its last success (F9.1), then exits as before. */
  async run(options: { signal?: AbortSignal; keepAlive?: boolean; lock?: HeldUploaderLock } = {}) {
    let lastWork = this.now().getTime();
    let lastSuccess = lastWork;
    const lock = options.lock;
    if (lock) this.heartbeat = () => lock.beat(this.now());
    try {
      while (!options.signal?.aborted) {
        if (lock && !lock.beat(this.now())) {
          this.log("another uploader took over; stopping");
          return;
        }
        let worked = false;
        let succeeded = false;
        let retrying = 0;
        try {
          const summary = await this.pass();
          worked = summary.taken + summary.found + summary.uploaded + summary.retracted > 0;
          succeeded = summary.uploaded + summary.retracted > 0;
          retrying = summary.retrying ?? 0;
        } catch (err) {
          this.log(`pass failed: ${message(err)}`);
        }
        const now = this.now().getTime();
        if (worked) lastWork = now;
        if (succeeded) lastSuccess = now;
        if (!options.keepAlive) {
          if (retrying > 0) {
            if (now - lastSuccess >= this.retryWindowMs) {
              this.log(
                `stopping with ${retrying} upload(s) or retraction(s) waiting to retry: none succeeded for ${Math.round(this.retryWindowMs / 60_000)} minutes`,
              );
              return;
            }
          } else if (now - lastWork >= this.idleMs) return;
        }
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, this.pollMs);
          options.signal?.addEventListener("abort", done, { once: true });
        });
      }
    } finally {
      this.heartbeat = undefined;
    }
  }

  private heartbeat: (() => boolean) | undefined;

  private stillHeld(): boolean {
    if (!this.heartbeat || this.heartbeat()) return true;
    this.log("another uploader took over; stopping this pass");
    return false;
  }

  /** One pass: take in the spool, sweep when due, retract, upload, and write the summary the
   * status line reads. */
  async pass(options: PassOptions = {}): Promise<PassSummary> {
    const summary: PassSummary = {
      taken: 0,
      found: 0,
      uploaded: 0,
      retracted: 0,
      failed: 0,
      queued: 0,
    };
    this.takenSinceMs = undefined;
    summary.taken = await this.takeSpool();
    this.rebuildsLeft = this.rebuildsPerPass;
    let snapshot = await this.rulesOf();
    const before = readState(this.paths);
    const sweepDue =
      options.sweep ||
      !before.uploader?.last_sweep ||
      this.now().getTime() - Date.parse(before.uploader.last_sweep) >= this.sweepIntervalMs;
    if (sweepDue) summary.found = await this.sweep(snapshot, options.sweepSince);

    const state = readState(this.paths);
    const keys = Object.keys(state.sessions)
      .filter((k) => !options.only || options.only.has(k))
      .sort(
        (a, b) =>
          (state.sessions[a]?.last_seen ?? "").localeCompare(state.sessions[b]?.last_seen ?? "") ||
          (a < b ? -1 : a > b ? 1 : 0),
      );
    const retracted = await this.retractPending(keys, state, summary);
    const uploaded = await this.uploadPending(keys, state, snapshot, summary, options.admits);
    snapshot = uploaded.snapshot;
    const succeeded = retracted.succeeded || uploaded.succeeded;
    const transientFailure = uploaded.transientFailure ?? retracted.transientFailure;
    const signedIn = await this.clearSignInWhenReady(state, summary, succeeded);
    if (!summary.signIn) await this.checkStale();
    const backlog = this.queued(snapshot);
    summary.queued = backlog.queued;
    // Held for the server's capture rules: work waiting to retry, as an upload in backoff is.
    summary.retrying = backlog.retrying + (uploaded.held ? 1 : 0);
    await this.finish(summary, {
      succeeded,
      signedIn,
      heldSessions: backlog.held,
      ...(transientFailure !== undefined ? { transientFailure } : {}),
      ...(uploaded.held ? { held: true } : {}),
    });
    return summary;
  }

  private async retractPending(
    keys: readonly string[],
    state: CaptureState,
    summary: PassSummary,
  ): Promise<PassProgress> {
    let transientFailure: string | undefined;
    let succeeded = false;
    for (const key of keys) {
      if (summary.signIn) break;
      const session = state.sessions[key] as SessionState;
      if (session.retract !== "pending" || !this.due(session)) continue;
      if (!this.stillHeld()) break;
      const outcome = await this.retract(key, session);
      if (outcome.signIn) summary.signIn = outcome.signIn;
      else if (outcome.ok) {
        summary.retracted++;
        succeeded = true;
      } else {
        summary.failed++;
        if (outcome.transient) transientFailure = outcome.transient;
      }
    }
    return { succeeded, ...(transientFailure !== undefined ? { transientFailure } : {}) };
  }

  private async uploadPending(
    keys: readonly string[],
    state: CaptureState,
    initial: RulesSnapshot,
    summary: PassSummary,
    admits?: PassOptions["admits"],
  ): Promise<UploadProgress> {
    let transientFailure: string | undefined;
    let succeeded = false;
    let snapshot = initial;
    let orgChecked = false;
    const scans: ScanCache = new Map();
    for (const key of keys) {
      if (summary.signIn) break;
      let session = state.sessions[key];
      // Its decision below reads the logs.
      if (!session || this.offInState(state, session)) continue;
      const agent = this.agents.get(session.agent);
      if (!agent || !this.due(session)) continue;
      const path = await this.transcriptOf(key, session, agent);
      if (!path) continue;
      // An agent whose upload is composed (`compose`) is judged before it is composed (a session
      // not captured gets no copy here), unless nothing changed since and all of it was sent.
      const composed = agent.compose?.current?.(session.session_id, path, this.host)
        ? agent.compose.path(session.session_id, this.host)
        : undefined;
      if (!agent.compose || composed) {
        const size = this.sizeOf(composed ?? path);
        if (size === undefined || !this.pending(session, size, composed ?? path)) continue;
      }
      // Held by a folder already recorded: no log needs reading to tell. Not while capture is
      // paused, which stops the session where it is; an exclusion is recorded once the limit lifts.
      const recorded = session.upload_folders;
      if (
        recorded &&
        !isPaused(state, this.now()) &&
        recordedOutside(state, session, recorded, this.host.platform)
      ) {
        await this.holdScoped(key, session, true);
        continue;
      }
      // The server's capture rules, fetched (when due) before the first upload of the pass: a
      // server that serves a list gets nothing this machine holds no copy of it for.
      if (!orgChecked) {
        orgChecked = true;
        let org: Awaited<ReturnType<OrgRulesKeeper["ready"]>>;
        try {
          org = await this.orgRules.ready(await this.getSink());
        } catch (err) {
          if (!(err instanceof SignInNeeded)) throw err;
          summary.signIn = this.held(err);
          break;
        }
        if (org.held !== undefined) {
          return { succeeded, transientFailure: org.held, snapshot, held: true };
        }
        if (org.changed) snapshot = await this.rulesOf();
      }
      session = await this.startOf(key, session, agent, path, state);
      // Judged by its whole history: the folders its transcript says it moved to, and its
      // parents', read now, from the state as it is (an earlier session may have changed it).
      const history = sessionHistory(agent, this.host, readState(this.paths), session, path, scans);
      if (history.unreadable) {
        this.logOnce(`${key}: held until a log it is judged by can be read`);
        continue;
      }
      session = await this.keepHistory(key, history, session);
      const { read: judgedBy, ...facts } = historyFacts(agent, history, this.now());
      const place = facts.place;
      const judged = placeKeys(judgedBy);
      const fresh = newPlaces(session, judged);
      if (fresh) session = (await this.save(key, (s) => keepPlaces(s, fresh))) ?? session;
      // Another process (`seshi upload`) recorded one of these folders first, as another repo:
      // this decision went by a reading its record disagrees with, so the next pass decides.
      if (Object.entries(judged ?? {}).some(([f, k]) => (session.places?.[f] ?? k) !== k)) continue;
      const decision = this.judged(snapshot, facts);
      if (decision.excluded) {
        const excluded = decision.excluded;
        const at = this.now().toISOString();
        await this.save(key, (s) => markExcluded(s, excluded, decision.reason, at));
        this.log(`${key}: ${decision.reason}: nothing more of it is sent`);
        continue;
      }
      if (noteDenial({ ...session }, decision, judged)) {
        session = (await this.save(key, (s) => noteDenial(s, decision, judged))) ?? session;
      }
      if (decision.frozen !== undefined && !session.frozen) {
        const offset = decision.frozen;
        const at = this.now().toISOString();
        session = (await this.save(key, (s) => freeze(s, at, offset))) ?? {
          ...session,
          frozen: { at, offset },
        };
        this.log(`${key}: stopped by a pause at ${offset} bytes`);
      }
      if (!decision.capture && decision.frozen === undefined) {
        // Nothing else says so until it is released.
        if (decision.held !== undefined) this.logOnce(`${key}: ${decision.reason}`);
        continue;
      }
      const scope = session.upload_folders;
      if (scope) {
        const blocked = !admitsHistory(history.state, history.session, (s) =>
          isIn(s, scope, this.host.platform),
        );
        await this.holdScoped(key, session, blocked);
        if (blocked) continue;
      }
      if (admits && !admitsHistory(history.state, history.session, admits)) continue;
      // Its parent is the root standing in for one not known yet, and another session under
      // that root has capture off: its own parent may be that one. Held until it is known.
      if (waitsForParent(state, agent.name, session)) continue;
      if (session.labels === undefined) {
        // No hook resolved its labels (a session from before labels, or one only seen paused):
        // they come from this process's environment and its folder, and stay.
        const labels = this.resolveLabels(snapshot, place);
        session = (await this.save(key, (s) => {
          if (s.labels !== undefined) return;
          s.labels = labels;
          s.labels_by = "uploader";
        })) ?? { ...session, labels, labels_by: "uploader" };
      }
      // A paused session sends no more than it had, so its upload is not composed further.
      const from = decision.capture
        ? this.composed(key, agent, session, path)
        : (agent.compose?.path(session.session_id, this.host) ?? path);
      if (from === undefined) continue;
      const measured = this.sizeOf(from);
      // No more than its history was read to, as this decision read it: a line written since
      // waits for the next pass, as does a newer read another process saved meanwhile.
      const read = history.session.folders_read;
      const checked =
        agent.folders && from === path ? (read?.path === path ? read.offset : 0) : undefined;
      const size =
        measured === undefined || checked === undefined ? measured : Math.min(measured, checked);
      if (size === undefined || !this.pending(session, size, from)) continue;
      if (!this.stillHeld()) break;
      const outcome = await this.sync(key, agent, place, path, size, {
        from,
        redactToolCalls: decision.redact_tool_calls !== undefined,
        parentLogs: history.parentLogs,
        scanned: agent.folders && from === path && read?.path === path ? read : undefined,
      });
      summary.uploaded += outcome.uploaded;
      if (outcome.uploaded > 0) succeeded = true;
      if (outcome.signIn) summary.signIn = outcome.signIn;
      else if (outcome.failed) {
        summary.failed++;
        // The server is taking in all it can: the other sessions wait for the next pass rather
        // than each be sent and refused. Being told to wait is not a failure, so it neither
        // counts toward the uploader's failures nor shows as an upload problem.
        if (outcome.busyMs !== undefined) {
          summary.busyMs = outcome.busyMs;
          break;
        }
        if (outcome.transient) transientFailure = outcome.transient;
      }
    }
    return { succeeded, snapshot, ...(transientFailure !== undefined ? { transientFailure } : {}) };
  }

  private async clearSignInWhenReady(
    state: CaptureState,
    summary: PassSummary,
    succeeded: boolean,
  ): Promise<boolean> {
    let signedIn = succeeded;
    if (!summary.signIn && !succeeded && state.problems?.sign_in) {
      try {
        await (await this.getSink()).ready();
        signedIn = true;
      } catch (err) {
        if (err instanceof SignInNeeded) summary.signIn = this.held(err);
        else this.log(`could not check the credential: ${message(err)}`);
      }
    }
    return signedIn;
  }

  private async takeSpool(): Promise<number> {
    const { items, unreadable } = readSpool(this.paths);
    for (const name of unreadable) this.log(`removed a spool entry it could not read: ${name}`);
    if (items.length === 0) {
      removeSpool(this.paths, unreadable);
      return 0;
    }
    await updateState(this.paths, (state) => {
      const entries = items.map((i) => i.entry);
      for (const agent of takeHookEntries(state, entries, (a) => this.agents.has(a))) {
        this.log(`ignored a hook for an agent this binary does not know: ${agent}`);
      }
    });
    removeSpool(this.paths, [...items.map((i) => i.name), ...unreadable]);
    for (const { name } of items) {
      const ms = spoolEntryMs(name);
      if (ms !== undefined && (this.takenSinceMs === undefined || ms < this.takenSinceMs)) {
        this.takenSinceMs = ms;
      }
    }
    return items.length;
  }

  private async sweep(snapshot: RulesSnapshot, since?: Date): Promise<number> {
    const now = this.now();
    const state = readState(this.paths);
    const additions: SessionState[] = [];
    // New sessions kept out while in a repo: recorded, not counted as found, to be held later.
    const leftOut: SessionState[] = [];
    // Known sessions' folders with nothing recorded yet (from before).
    const knownRead = new Map<string, Record<string, string>>();
    // Known chats in an agent's store a repo's or folder's own rule now keeps out.
    const knownDenied = new Map<string, Record<string, Denial>>();
    // Known chats in an agent's store that the exclude list now decides.
    const knownExcluded = new Map<
      string,
      { entry: string; from: "server" | "config"; reason: string }
    >();
    const sweptAgain = new Set<string>();
    // Stores this sweep read: only a read store can say a chat is gone.
    const storesRead = new Set<string>();
    // Sessions only a skipped backfill had recorded, found by the sweep on its own.
    const foundOnItsOwn = new Set<string>();
    const paths = new Map<string, string>();
    // What finds say of the parent and folders of sessions the state knows (Antigravity's
    // summaries), which a hook could not tell.
    const foundInfo = new Map<string, TranscriptInfo>();
    // What finds' histories learned of parents the state knows (a parent link read from a log).
    const parents = new Map<string, SessionState>();
    const scans: ScanCache = new Map();
    for (const agent of this.agents.values()) {
      const installed = state.agents[agent.name]?.installed_at;
      const floor = since ?? (installed ? new Date(installed) : undefined);
      if (!floor) continue;
      let storeRead = true;
      const swept = await sweepAgent(agent, this.host, floor.getTime(), {
        onProblem: (problem) => {
          storeRead = false;
          this.logOnce(`sweep: ${problem}`);
        },
        // A backfill's record alone does not let in a session started before the install.
        known: (id) => {
          const session = state.sessions[sessionKey(agent.name, id)];
          return session !== undefined && session.backfill_skipped === undefined;
        },
      });
      if (storeRead) storesRead.add(agent.name);
      for (const found of swept) {
        const key = sessionKey(agent.name, found.info.session_id);
        const known = state.sessions[key];
        if (known) {
          if (known.backfill_skipped !== undefined) foundOnItsOwn.add(key);
          // Record its folders, its parents' too, where nothing is recorded yet (from before).
          const cwd = known.cwd ?? found.info.cwd;
          const folders = new Set([
            cwd,
            ...(found.info.folders ?? []),
            ...otherFolders(state, agent.name, known, cwd),
          ]);
          const unread = [...folders].filter(
            (f): f is string => f !== undefined && known.places?.[f] === undefined,
          );
          const places = placeKeys(
            readingsToKeep(
              keptPlaces(state, agent.name, known),
              unread.map((f) => [f, placeOf(f)] as const),
            ),
          );
          if (places) knownRead.set(key, places);
          // Still in its agent's store: a session with records and no copy here stays kept.
          if (recordsWithoutCopy(known)) sweptAgain.add(key);
          if (found.keep) {
            const folder = known.cwd ?? found.info.cwd;
            const { decision, places } = this.decided(snapshot, known, folder, state);
            const denial = denialOf(decision, places);
            if (denial) knownDenied.set(key, denial);
            // The exclude list decides it: kept out for good, as a new one is below, so that
            // dropping the entry later does not send it unasked.
            if (decision.excluded && !known.excluded) {
              knownExcluded.set(key, { ...decision.excluded, reason: decision.reason });
            }
            if (!decision.capture || !this.kept(found)) continue;
          }
          if (known.path !== found.path) paths.set(key, found.path);
          // What its find says of its parent and folders (Antigravity's summaries), which a hook
          // could not tell: its immediate parent where the hook named the root, its workspaces.
          foundInfo.set(key, found.info);
          continue;
        }
        const started = new Date(found.startedMs).toISOString();
        const history = sessionHistory(
          agent,
          this.host,
          state,
          {
            agent: agent.name,
            session_id: found.info.session_id,
            ...(found.info.cwd ? { cwd: found.info.cwd } : {}),
            ...(found.info.folders?.length ? { folders: foldersOf(found.info) } : {}),
            ...(found.info.parent_session_id
              ? { parent_session_id: found.info.parent_session_id }
              : {}),
            first_seen: now.toISOString(),
            started_at: started,
          },
          found.keep ? undefined : found.path,
          scans,
        );
        if (history.unreadable) continue;
        for (const [key, found] of history.parents) parents.set(key, found);
        const { cwd, folders, folders_read, parent_session_id } = history.session;
        const learned = {
          ...(cwd ? { cwd } : {}),
          ...(folders ? { folders } : {}),
          ...(folders_read ? { folders_read } : {}),
          ...(parent_session_id ? { parent_session_id } : {}),
        };
        const { read, ...facts } = historyFacts(agent, history, now);
        const input: DecideInput = {
          rules: snapshot.rules,
          ...(snapshot.error ? { rulesError: snapshot.error } : {}),
          ...facts,
          started,
        };
        const decision = decide(input, this.host.platform);
        // Where the folders it was judged by are, for when they're gone.
        const places = placeKeys(read);
        // Its record, with where its folders are.
        const keep = (rest: Partial<SessionState>) => {
          const session: SessionState = {
            agent: agent.name,
            session_id: found.info.session_id,
            ...(found.keep ? {} : { path: found.path }),
            ...learned,
            first_seen: now.toISOString(),
            last_seen: new Date(found.mtimeMs).toISOString(),
            started_at: started,
            ...rest,
          };
          keepPlaces(session, places);
          return session;
        };
        // Kept on this machine for good: recorded so that a later change of its folder or of the
        // list does not send it (and never written out of the agent's store).
        if (decision.excluded) {
          const excluded = decision.excluded;
          additions.push(
            keep({
              excluded: {
                at: now.toISOString(),
                message: decision.reason,
                entry: excluded.entry,
                from: excluded.from,
              },
            }),
          );
          continue;
        }
        if (!decision.capture && decision.frozen === undefined) {
          // Kept out while in a repo: recorded, to stay held once the repo is gone.
          const denial = denialOf(decision, places);
          if (places) {
            leftOut.push(
              keep({
                left_out: now.toISOString(),
                ...(denial ? { denied: denial } : {}),
              }),
            );
          }
          continue;
        }
        // A session found only in the agent's store is written out for capture alone.
        if (found.keep && (!decision.capture || !this.kept(found))) continue;
        additions.push(
          keep({
            path: found.path,
            // No hook saw it: its labels come from this process's environment and its folder.
            labels: this.resolveLabels(snapshot, placeOf(cwd)),
            labels_by: "uploader",
            ...(decision.frozen !== undefined
              ? { frozen: { at: now.toISOString(), offset: decision.frozen } }
              : {}),
          }),
        );
      }
    }
    await updateState(this.paths, (st) => {
      for (const session of [...additions, ...leftOut]) {
        const key = sessionKey(session.agent, session.session_id);
        st.sessions[key] ??= session;
      }
      for (const [key, places] of knownRead) {
        const session = st.sessions[key];
        if (session) keepPlaces(session, places);
      }
      for (const [key, denial] of knownDenied) {
        const session = st.sessions[key];
        if (session) addDenials(session, denial);
      }
      for (const [key, { reason, ...entry }] of knownExcluded) {
        const session = st.sessions[key];
        if (session) markExcluded(session, entry, reason, now.toISOString());
      }
      for (const key of foundOnItsOwn) delete st.sessions[key]?.backfill_skipped;
      for (const key of sweptAgain) {
        const session = st.sessions[key];
        if (session) session.swept_at = now.toISOString();
      }
      for (const [key, path] of paths) {
        const session = st.sessions[key];
        if (session) session.path = path;
      }
      for (const [key, found] of parents) {
        const session = st.sessions[key];
        if (session) keepHistory(session, found);
      }
      for (const [key, info] of foundInfo) {
        const session = st.sessions[key];
        if (!session) continue;
        // Its workspaces: several in `folders`, a single one in `cwd`.
        for (const folder of [...(info.folders ?? []), ...(info.cwd ? [info.cwd] : [])]) {
          if (!(session.folders ?? (session.cwd ? [session.cwd] : [])).includes(folder)) {
            const cwd = session.cwd;
            seenIn(session, folder);
            if (cwd) session.cwd = cwd;
          }
        }
        if (info.parent_session_id) {
          session.parent_session_id = info.parent_session_id;
          delete session.parent_stand_in;
        }
      }
      for (const [key, session] of Object.entries(st.sessions)) {
        if (session.retract === "pending") continue;
        if (shouldRelocate(session)) {
          const agent = this.agents.get(session.agent);
          const found = agent?.locate?.(session.session_id, this.host);
          if (found) {
            session.path = found;
            continue;
          }
          // The hook removed seshi's export of an excluded chat: it's now one with no file of its
          // own, recorded as below.
          if (
            session.excluded &&
            agent?.stored &&
            session.path === handedTranscriptPath(this.host, agent, session.session_id)
          ) {
            delete session.path;
          }
        }
        // An excluded session with no file of its own (one in an agent's database), or one turned
        // off in an agent with its own store, stays recorded: forgotten, a later sweep would find
        // it as new and judge it again.
        if (this.resurfaces(session)) continue;
        // So does a backfill record with no file: `seshi upload --all` forgets it.
        if (!session.path && session.backfill_skipped !== undefined) continue;
        // So does one with records and no local copy while its agent's store may still have it:
        // only a sweep that read the store can say it's gone.
        if (recordsWithoutCopy(session) && this.agents.get(session.agent)?.stored) {
          const seen = Date.parse(session.swept_at ?? session.left_out ?? session.first_seen);
          if (!storesRead.has(session.agent) || now.getTime() - seen <= KEPT_IN_STORE_MS) continue;
        }
        const gone = session.path
          ? !existsSync(session.path)
          : now.getTime() - Date.parse(session.first_seen) > 24 * 3600 * SECOND;
        if (gone) delete st.sessions[key];
      }
      st.uploader = { ...st.uploader, last_sweep: now.toISOString() };
    });
    if (additions.length > 0) this.log(`sweep found ${additions.length} session(s)`);
    this.pruneKept(readState(this.paths), snapshot, now);
    pruneTraced(this.paths, now);
    return additions.length;
  }

  /** Remove what agents' hooks kept beside sessions a rule has turned off since (or the server
   * refused as excluded), and beside sessions the state file no longer holds (gone, or never
   * captured from here: a Cursor subagent's tool results) a day after it last changed. */
  private pruneKept(state: CaptureState, snapshot: RulesSnapshot, now: Date): void {
    for (const agent of this.agents.values()) {
      if (!agent.compose) continue;
      const root = keptAgentDir(this.host, agent.name);
      let names: string[];
      try {
        names = readdirSync(root);
      } catch {
        continue;
      }
      for (const id of names) {
        const dir = join(root, id);
        const session = state.sessions[sessionKey(agent.name, id)];
        if (session) {
          if (
            session.excluded !== undefined ||
            turnedOff(this.decision(snapshot, session, session.cwd, state))
          ) {
            rmSync(dir, { recursive: true, force: true });
          }
          continue;
        }
        const changed = Math.max(...[dir, join(dir, "results")].map((p) => this.mtimeOf(p) ?? 0));
        if (now.getTime() - changed < 24 * 3600 * SECOND) continue;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  private mtimeOf(path: string): number | undefined {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  }

  /** Write out a session found in its agent's store; false, logged, when that fails. */
  private kept(found: FoundTranscript): boolean {
    try {
      found.keep?.();
      return true;
    } catch (err) {
      this.log(
        `sweep: could not keep ${found.agent.name} session ${found.info.session_id}: ${message(err)}`,
      );
      return false;
    }
  }

  /** Log `line` once in this uploader's life: a sweep repeats every interval. */
  private logOnce(line: string): void {
    if (this.logged.has(line)) return;
    this.logged.add(line);
    this.log(line);
  }

  private async checkStale(): Promise<void> {
    const now = this.now();
    const state = readState(this.paths);
    const last = state.uploader?.last_stale_check;
    if (last && now.getTime() - Date.parse(last) < this.staleIntervalMs) return;
    if (now.getTime() < this.nextStaleCheck) return;
    if (!Object.values(state.sessions).some((s) => s.stored)) return;
    let stale: StaleSession[];
    try {
      const sink = await this.getSink();
      stale = sink.stale ? await sink.stale() : [];
    } catch (err) {
      if (!(err instanceof SignInNeeded)) {
        this.log(`could not ask which sessions are stale: ${message(err)}`);
      }
      this.nextStaleCheck = now.getTime() + this.retryMaxMs;
      return;
    }
    const listed = new Map(stale.map((s) => [`${s.format}\n${s.session_id}`, s]));
    let marked = 0;
    await updateState(this.paths, (st) => {
      for (const session of Object.values(st.sessions)) {
        const agent = this.agents.get(session.agent);
        // No logs are read in the lock: a rebuild of one off only by them is never sent (`off`).
        if (!agent || !session.stored || session.rebuild || this.offInState(st, session)) continue;
        const entry = listed.get(`${agent.format}\n${uploadId(session)}`);
        if (!entry || session.rebuilt_for === entry.current) continue;
        const wait = Math.floor(this.random() * this.resendSpreadMs);
        session.rebuild = {
          at: now.toISOString(),
          key: rebuildKey(),
          for: entry.current,
          not_before: new Date(now.getTime() + wait).toISOString(),
        };
        marked++;
      }
      st.uploader = { ...st.uploader, last_stale_check: now.toISOString() };
    });
    if (marked > 0) {
      this.log(
        `${marked} session(s) were built by an older normalizer; resending them whole within ${Math.round(this.resendSpreadMs / 3_600_000)}h`,
      );
    }
  }

  private decision(
    snapshot: RulesSnapshot,
    session: SessionState,
    folder: string | undefined,
    state: CaptureState,
  ): Decision {
    return this.decided(snapshot, session, folder, state).decision;
  }

  /** `decision`, and the readings of the session's folders to record (`placeKeys`). */
  private decided(
    snapshot: RulesSnapshot,
    session: SessionState,
    folder: string | undefined,
    state: CaptureState,
  ): { decision: Decision; places?: Record<string, string> } {
    const { read, ...where } = sessionPlaces(state, session.agent, session, folder);
    const decision = decide(
      {
        rules: snapshot.rules,
        ...(snapshot.error ? { rulesError: snapshot.error } : {}),
        ...where,
        ...stateFacts(state, session.agent, session, this.now()),
      },
      this.host.platform,
    );
    const places = placeKeys(read);
    return { decision, ...(places ? { places } : {}) };
  }

  private judged(snapshot: RulesSnapshot, facts: Omit<DecideInput, "rules">): Decision {
    return decide(
      {
        rules: snapshot.rules,
        ...(snapshot.error ? { rulesError: snapshot.error } : {}),
        ...facts,
      },
      this.host.platform,
    );
  }

  /** Marks `session` held by its `upload --in` folders, or no longer held, unless they changed
   * meanwhile. */
  private async holdScoped(key: string, session: SessionState, blocked: boolean): Promise<void> {
    if (blocked !== !!session.upload_blocked) {
      await this.save(key, (s) => {
        if (!sameUploadScope(s, session)) return;
        if (blocked) s.upload_blocked = true;
        else delete s.upload_blocked;
      });
    }
    if (blocked) {
      this.logOnce(
        `${key}: held by upload --in, check the session and its parents before uploading again`,
      );
    }
  }

  /** Save what `history` found: the session's folders and parent, and its parents'. Nothing is
   * written when it found nothing new (the same entry back), as for a session held pass after
   * pass. */
  private async keepHistory(
    key: string,
    history: History,
    session: SessionState,
  ): Promise<SessionState> {
    for (const [parent, found] of history.parents) {
      await this.save(parent, (s) => keepHistory(s, found));
    }
    if (history.session === session) return session;
    return (await this.save(key, (s) => keepHistory(s, history.session))) ?? history.session;
  }

  /** Keeps a decision on a session seshi has no copy of (one in an agent's database, kept out by
   * the exclude list or the server, or turned off): forgotten, the sweep would find it in the
   * store again and judge it as new. */
  private resurfaces(session: SessionState): boolean {
    return (
      (!session.path && session.excluded !== undefined) ||
      (session.toggle === "off" && this.agents.get(session.agent)?.stored !== undefined)
    );
  }

  /** Turned off as the state file has it (`off` reads the logs too). */
  private offInState(state: CaptureState, session: SessionState): boolean {
    return (
      session.retract === "pending" ||
      session.excluded !== undefined ||
      session.backfill_skipped !== undefined ||
      sessionToggle(state, session.agent, session) === "off"
    );
  }

  /** Turned off, or held, as its decision is (`sharedLogHistory`): so a toggle under the other
   * name that lands after a pass judged a pi or Oh My Pi subagent still stops what it sends.
   * `locate` looks for logs that moved, never inside the state's lock; there, the parents' logs
   * a check before it `found` are found again, so a parent it knew is never unknown. */
  private off(
    state: CaptureState,
    session: SessionState,
    { locate = false, found }: { locate?: boolean; found?: ParentLogs } = {},
  ): { off: boolean; found?: ParentLogs } {
    if (this.offInState(state, session)) return { off: true };
    // One with no parent: its decision saved any its log names.
    if (!session.parent_session_id) return { off: false };
    const agent = this.agents.get(session.agent);
    const history =
      agent &&
      sharedLogHistory(agent, this.host, state, session, { path: session.path, locate, found });
    if (!history) return { off: false };
    const logs = new Map<string, string>();
    for (const s of Object.values(history.state.sessions)) {
      if (s.agent === session.agent && s.path && s !== history.session)
        logs.set(s.session_id, s.path);
    }
    return {
      off:
        history.unreadable ||
        sessionToggle(history.state, session.agent, history.session) === "off",
      found: logs,
    };
  }

  private rebuildDue(rebuild: NonNullable<SessionState["rebuild"]>): boolean {
    return !rebuild.not_before || Date.parse(rebuild.not_before) <= this.now().getTime();
  }

  private due(session: SessionState): boolean {
    return !session.next_attempt_at || Date.parse(session.next_attempt_at) <= this.now().getTime();
  }

  /** `from`: the file the bytes come from, to tell a file of the same size that took the
   * transcript's place (sent whole again). */
  private pending(session: SessionState, size: number, from?: string): boolean {
    if (size === 0) return false;
    if (session.error?.permanent && session.error.size === size) return false;
    const limit = sendLimit(session, size);
    const offset = session.file_offset ?? 0;
    const replaced = from !== undefined && replacedSince(session, from, offset);
    // A pause stopped it: the server keeps what it has, and another file at its path is not
    // sent, not even up to where the pause stopped it, nor rebuilt from. (A transcript that
    // moved to another path is sent as before.)
    if (replaced && session.frozen && session.sent_path === session.path) return false;
    if (session.rebuild && this.rebuildDue(session.rebuild)) return limit > 0;
    if (!session.stored) return limit > 0 && session.held_at_size !== limit;
    return limit !== offset || replaced;
  }

  private async startOf(
    key: string,
    session: SessionState,
    agent: CaptureAgent,
    path: string,
    state: CaptureState,
  ): Promise<SessionState> {
    if (session.started_at || session.sent || pauseWindows(state).length === 0) return session;
    const info = identifyFiled(agent, path, readHead(path), this.host);
    let started = info?.started_at;
    if (!started || !Number.isFinite(Date.parse(started))) {
      try {
        const birth = statSync(path).birthtimeMs;
        started = birth > 0 ? new Date(birth).toISOString() : undefined;
      } catch {
        started = undefined;
      }
    }
    if (!started) return session;
    const at = started;
    return (
      (await this.save(key, (s) => {
        s.started_at = at;
      })) ?? { ...session, started_at: at }
    );
  }

  /** The file to read `session` from: its transcript, or for an agent that composes its upload
   * (`compose`), that file brought up to date. Undefined, logged, when it cannot be composed; the
   * session waits for the next pass rather than go from the transcript, whose bytes may differ from
   * what was sent. */
  private composed(
    key: string,
    agent: CaptureAgent,
    session: SessionState,
    path: string,
  ): string | undefined {
    if (!agent.compose) return path;
    try {
      return agent.compose.update(session.session_id, path, this.host);
    } catch (err) {
      this.logOnce(`${key}: could not add what the hooks kept to the transcript: ${message(err)}`);
      return undefined;
    }
  }

  private sizeOf(path: string): number | undefined {
    try {
      return statSync(path).size;
    } catch {
      return undefined;
    }
  }

  private async transcriptOf(
    key: string,
    session: SessionState,
    agent: CaptureAgent,
  ): Promise<string | undefined> {
    if (session.path) return session.path;
    const found = agent.locate?.(session.session_id, this.host);
    if (found) {
      await this.save(key, (s) => {
        s.path = found;
      });
    }
    return found;
  }

  private queued(snapshot: RulesSnapshot): { queued: number; retrying: number; held: string[] } {
    const state = readState(this.paths);
    let queued = 0;
    let retrying = 0;
    const held: string[] = [];
    const count = (session: SessionState) => {
      queued++;
      if (session.next_attempt_at !== undefined && session.error?.permanent !== true) retrying++;
    };
    for (const [key, session] of Object.entries(state.sessions)) {
      if (session.retract === "pending") {
        count(session);
        continue;
      }
      if (this.offInState(state, session) || !session.path) continue;
      if (session.upload_blocked) continue;
      const composed = this.agents.get(session.agent)?.compose?.path(session.session_id, this.host);
      const size = this.sizeOf(composed ?? session.path);
      if (size === undefined || !this.pending(session, size, composed ?? session.path)) continue;
      // A pi or Oh My Pi parent may be known only from its log, and is judged so.
      const agent = this.agents.get(session.agent);
      const history =
        agent && session.parent_session_id
          ? sharedLogHistory(agent, this.host, state, session, { path: session.path })
          : undefined;
      // Held, as its upload is, until those logs can be read.
      if (history?.unreadable) continue;
      let decision: Decision;
      if (history && agent) {
        const { read: _, ...facts } = historyFacts(agent, history, this.now());
        decision = this.judged(snapshot, facts);
      } else {
        decision = this.decision(snapshot, session, session.cwd, state);
      }
      if (decision.held !== undefined) held.push(key);
      if (!decision.capture && decision.frozen === undefined) continue;
      const judged =
        decision.frozen !== undefined && !session.frozen
          ? { ...session, frozen: { at: "", offset: decision.frozen } }
          : session;
      if (this.pending(judged, size, composed ?? session.path)) count(session);
    }
    return { queued, retrying, held };
  }

  private async save(key: string, step: SessionStep): Promise<SessionState | undefined> {
    let saved: SessionState | undefined;
    await updateState(this.paths, (state) => {
      const session = state.sessions[key];
      if (!session) return false;
      step(session);
      saved = session;
    });
    return saved;
  }

  /** One more failure in a row, and the next attempt after the backoff. */
  private backoffStep(code: string, text: string): SessionStep {
    return (s) => {
      s.failures = (s.failures ?? 0) + 1;
      const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (s.failures - 1));
      s.next_attempt_at = new Date(this.now().getTime() + delay).toISOString();
      s.error = { code, message: text, permanent: false, at: this.now().toISOString() };
    };
  }

  /** The server was busy and asked to wait `ms` (`Retry-After`): the next attempt then, never
   * past `retryMaxMs`. Not a failure, so it does not grow the backoff. */
  private busyStep(text: string, ms: number): SessionStep {
    return (s) => {
      const delay = Math.min(this.retryMaxMs, ms);
      s.next_attempt_at = new Date(this.now().getTime() + delay).toISOString();
      s.error = { code: "busy", message: text, permanent: false, at: this.now().toISOString() };
    };
  }

  private async backoff(key: string, code: string, text: string): Promise<void> {
    await this.save(key, this.backoffStep(code, text));
  }

  private refusedStep(code: string, text: string, size: number): SessionStep {
    return (s) => {
      s.error = { code, message: text, permanent: true, at: this.now().toISOString(), size };
      delete s.next_attempt_at;
      delete s.failures;
    };
  }

  private async refuse(key: string, code: string, text: string, size: number): Promise<void> {
    this.log(`${key}: ${code}: ${text}`);
    await this.save(key, this.refusedStep(code, text, size));
  }

  /** `scanned`: the file whose history was read, and what was read of it; `"changed"` when
   * `path` is another file now, or that part of it is not as it was read. `sent`: the check of
   * what the server has, when this piece goes on from it, and whatever is sent of a `paused`
   * session (whose server copy is kept); `"replaced"` when the file opened is not the one those
   * bytes came from, or its bytes were written over while they were read. */
  private piece(
    path: string,
    start: number,
    size: number,
    agent: Pick<CaptureAgent, "encoding" | "chunkOf">,
    whole: boolean,
    scanned?: NonNullable<SessionState["folders_read"]>,
    sent?: SentCheck,
    paused = false,
    capped = false,
  ): { text: string; end: number; check?: SentCheck } | null | "changed" | "replaced" {
    const length = size - start;
    if (length <= 0) return null;
    const fd = openSync(path, "r");
    try {
      if (scanned?.ino !== undefined && fstatSync(fd).ino !== scanned.ino) return "changed";
      // Checked on the file it reads, not the path again: another file can take its place
      // between the check that the session was pending and this read. A paused session's whole
      // rebuild too, so it never replaces the server's copy with another file.
      const goesOn = !whole && start > 0;
      if (sent && (goesOn ? sent.end <= start : paused)) {
        const now = fdCheck(fd, sent.end);
        if (now.head !== sent.head || now.seam !== sent.seam) return "replaced";
      }
      // Its times from before the read: a write after it makes the next pass compare the bytes.
      const { mtimeMs, ctimeMs } = fstatSync(fd);
      // A capped jsonl piece reads no more than the cap first, not the whole rest of the log
      // each time: the rest only when the cap holds no place it may be cut.
      const window =
        capped && agent.encoding !== "json" ? Math.min(length, this.maxChunkBytes) : length;
      const read = (upTo: number): Buffer | "changed" => {
        if (scanned?.hash !== undefined) {
          // One read for the check and the piece: what is sent is what was checked, whatever is
          // written to the file meanwhile.
          return scannedBytes(
            fd,
            { offset: scanned.offset, hash: scanned.hash },
            start,
            start + upTo,
          );
        }
        const buffer = Buffer.alloc(upTo);
        let got = 0;
        while (got < upTo) {
          const n = readSync(fd, buffer, got, upTo - got, start + got);
          if (n === 0) break;
          got += n;
        }
        return buffer.subarray(0, got);
      };
      const first = read(window);
      if (first === "changed") return "changed";
      let bytes: Buffer = first;
      if (agent.encoding === "json") {
        const text = bytes.toString("utf8");
        try {
          JSON.parse(text);
        } catch {
          return null;
        }
        return { text, end: start + bytes.length };
      }
      let full = bytes.lastIndexOf(0x0a);
      // The rest of the log after all, when the window holds no place it may be cut.
      const widen = (): boolean => {
        if (bytes.length >= length) return false;
        const rest = read(length);
        if (rest === "changed") return true;
        bytes = rest;
        full = bytes.lastIndexOf(0x0a);
        return false;
      };
      if (full === -1 && widen()) return "changed";
      if (full === -1) return null;
      let cut = full;
      if (capped && cut + 1 > this.maxChunkBytes) {
        const lastFit = bytes.lastIndexOf(0x0a, this.maxChunkBytes - 1);
        cut = lastFit === -1 ? bytes.indexOf(0x0a) : lastFit;
      }
      // Only as far as the agent's log may be cut (Antigravity's: past a turn's answers), whole
      // or not: the next piece goes on from where this one ends. Where, in bytes: a byte that
      // isn't UTF-8 decodes longer than it is, so the kept text's lines are counted instead.
      const upTo = (last: number, first?: boolean): number => {
        if (!agent.chunkOf) return last + 1;
        return linesEnd(
          bytes,
          newlines(agent.chunkOf(bytes.subarray(0, last + 1).toString("utf8"), first)),
        );
      };
      let kept = upTo(cut);
      // Nowhere it may be cut within the cap (a turn's answers longer than it): the first place
      // past it that it may be, not the last.
      if (kept === 0 && widen()) return "changed";
      if (kept === 0 && cut < full) kept = upTo(full, true);
      if (kept === 0) return null;
      const end = start + kept;
      // The check of the bytes sent, read from the file they came from, not the path again. It
      // must describe them: written over in place since they were read, nothing goes this pass.
      const check = fdCheck(fd, end);
      const sending = fdCheck(fd, end, { bytes, start });
      if (sending.head !== check.head || sending.seam !== check.seam) return "replaced";
      const text = bytes.subarray(0, kept).toString("utf8");
      return { text, end, check: { ...check, mtime: mtimeMs, ctime: ctimeMs } };
    } finally {
      closeSync(fd);
    }
  }

  /** A session's labels, resolved by the uploader: with its own environment, for a session no
   * hook resolved them for (one the sweep found). Dropped labels are logged once. */
  private resolveLabels(snapshot: RulesSnapshot, place: Place): Record<string, string> {
    const resolved = resolveLabels(snapshot.labels, place, this.host.env, this.host.platform);
    for (const problem of resolved.problems) this.logOnce(`labels: left out ${problem}`);
    return resolved.labels;
  }

  private async details(session: SessionState, agent: CaptureAgent, place: Place) {
    const repo = place.repo;
    // What a hook recorded as the lines were written; a session only the sweep found has none.
    const commit = repo ? (session.commit ?? headCommitAt(session.cwd)) : undefined;
    const labels = session.labels ?? {};
    const folder = repo?.root ?? session.cwd;
    const claims: Claims = {};
    if (session.cwd) {
      let identity = this.identities.get(session.cwd);
      if (!identity) {
        identity = this.git(session.cwd).catch(() => ({}));
        this.identities.set(session.cwd, identity);
      }
      const { email, name } = await identity;
      if (email) claims.git_email = email;
      if (name) claims.git_name = name;
    }
    let accounts = this.accounts.get(agent.name);
    if (!accounts) {
      try {
        accounts = agent.accountIds?.(this.host) ?? {};
      } catch {
        accounts = {};
      }
      this.accounts.set(agent.name, accounts);
    }
    if (Object.keys(accounts).length > 0) claims.account_ids = accounts;
    return {
      ...(repo ? { project: repo.name } : folder ? { project: basename(folder) } : {}),
      ...(repo?.branch ? { branch: repo.branch } : {}),
      ...(repo?.remote ? { repo: repo.remote } : {}),
      ...(commit ? { commit } : {}),
      ...(repo?.path ? { path_in_repo: repo.path } : {}),
      client: clientOf(this.host),
      ...(session.harness_version ? { harness_version: session.harness_version } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
      ...visibilityClaim(repo?.config, session),
      ...(session.parent_session_id ? { parent_session_id: session.parent_session_id } : {}),
      ...(Object.keys(claims).length > 0 ? { claims } : {}),
    };
  }

  private async keepSecretUnlessTurnedOff(
    key: string,
    secret: string,
    found: ParentLogs | undefined,
  ): Promise<boolean> {
    let kept = true;
    await updateState(this.paths, (state) => {
      const s = state.sessions[key];
      if (!s || this.off(state, s, { found }).off) {
        kept = false;
        return false;
      }
      s.secret = secret;
      s.sent = true;
    });
    return kept;
  }

  private async markMisalignedBeforeSend(key: string, session: SessionState): Promise<void> {
    if (session.aligned === false) return;
    await this.save(key, (s) => {
      s.aligned = false;
    });
  }

  private async sync(
    key: string,
    agent: CaptureAgent,
    place: Place,
    path: string,
    size: number,
    how: {
      from?: string;
      redactToolCalls?: boolean;
      parentLogs?: readonly LogRead[];
      /** What of the log the decision read (`folders_read`), for every piece and retry: not the
       * state's, which another process can save meanwhile. */
      scanned?: NonNullable<SessionState["folders_read"]>;
    } = {},
  ): Promise<SyncOutcome> {
    const from = how.from ?? path;
    const redactToolCalls = how.redactToolCalls === true;
    const parentLogs = how.parentLogs ?? [];
    const scanned = how.scanned;
    let uploaded = 0;
    let retry: Retry = { replace: false, forceWhole: false, recoveries: 0, uncapped: false };
    let rebuilding = false;
    for (;;) {
      const current = readState(this.paths);
      const session = current.sessions[key];
      if (!session) return { uploaded };
      const checked = this.off(current, session, { locate: true });
      if (checked.off) return { uploaded };
      if (!rebuilding && session.rebuild && this.rebuildDue(session.rebuild)) {
        if (this.rebuildsLeft > 0) {
          this.rebuildsLeft--;
          rebuilding = true;
        }
      }
      const prepared = await this.prepare(
        key,
        agent,
        { path, from, redactToolCalls, parentLogs, scanned, found: checked.found },
        size,
        session,
        retry,
        rebuilding,
      );
      if ("stop" in prepared) return { uploaded, ...prepared.stop };
      const attempt = prepared.attempt;
      const answer = await this.send(key, agent, place, attempt).then(
        (sent) => ({ sent }),
        (error: unknown) => ({ error }),
      );
      let handled: Handled;
      if ("error" in answer) handled = this.onError(key, answer.error, attempt, retry, size);
      else {
        uploaded++;
        handled = this.onAccepted(attempt, answer.sent, path, retry);
      }
      for (const step of handled.saves) await this.save(key, step);
      if ("stop" in handled.next) return { uploaded, ...handled.next.stop };
      retry = handled.next.again;
    }
  }

  /** `path` is the session's transcript, which names it (`sent_path`); `from` is the file its
   * bytes are read from: the transcript, or the upload composed from it (`compose`). */
  private async prepare(
    key: string,
    agent: CaptureAgent,
    {
      path,
      from,
      redactToolCalls,
      parentLogs,
      scanned,
      found,
    }: {
      path: string;
      from: string;
      redactToolCalls: boolean;
      parentLogs: readonly LogRead[];
      scanned: NonNullable<SessionState["folders_read"]> | undefined;
      found: ParentLogs | undefined;
    },
    size: number,
    session: SessionState,
    retry: Retry,
    rebuilding: boolean,
  ): Promise<{ attempt: Attempt } | { stop: Omit<SyncOutcome, "uploaded"> }> {
    const fileOffset = session.file_offset ?? 0;
    const limit = sendLimit(session, size);
    const replaceAgain = session.stored === true && session.replace_next === true;
    const rebuild = rebuilding ? session.rebuild : undefined;
    // Paused, and another file at its path: nothing of it is sent (see `pending`).
    if (session.frozen && session.sent_path === path && replacedSince(session, from, fileOffset)) {
      return { stop: {} };
    }
    const whole =
      retry.forceWhole ||
      replaceAgain ||
      rebuild !== undefined ||
      mustSendWhole(session, path, from, limit, agent);
    const replacing = retry.replace || replaceAgain;
    if (!whole && fileOffset >= limit) return { stop: {} };
    const { info, why } = whyNotSessionTranscript(agent, this.host, path, session);
    if (why !== undefined) {
      await this.refuse(key, "not_a_transcript", why, size);
      return { stop: { failed: true } };
    }
    // A parent first identified after the capture decision must have its
    // policy checked on the next pass before sending any of this session.
    if (info.parent_session_id && !session.parent_session_id) return { stop: {} };
    if (redactToolCalls && !agent.redactToolCalls) {
      const why = `the org redacts tool calls here (capture.redact_tool_calls), and seshi cannot redact ${agent.name}'s: nothing of it is uploaded`;
      await this.refuse(key, "tool_calls_not_redactable", why, size);
      return { stop: { failed: true } };
    }
    // A parent's log that changed since it was read for this session: the next pass reads it
    // again and judges the session by what it says now.
    if (parentLogs.some((log) => !unchangedLog(log))) return { stop: {} };
    // A new session's whole log goes up in pieces too when its agent's log can be sent in
    // chunks: the first at offset 0, the rest as chunks of the session it starts, in this same
    // pass. A session first seen long (a backfill) is then never one upload past the server's
    // caps ([limits] max_records_bytes, max_records), which would refuse it for good. Not a
    // session the server holds, a replace or a rebuild: those stay one upload, so the server's
    // copy is never cut to a first piece. Nor after the server filtered a first piece
    // (`held_at_size`): the whole log is judged next. Nor once the server turned a first piece
    // away as not extending its copy (`uncapped`: this machine's state was lost).
    const capped =
      !whole ||
      (agent.chunkable &&
        session.stored !== true &&
        !replacing &&
        rebuild === undefined &&
        !retry.uncapped &&
        session.held_at_size === undefined);
    // Only from the file its history was read from, as it was read for this decision: the next
    // pass reads it again first. Another file that took its place since it was found pending:
    // the next pass sends it whole.
    const piece = this.piece(
      from,
      whole ? 0 : fileOffset,
      limit,
      agent,
      whole,
      scanned,
      session.sent_check,
      session.frozen !== undefined && session.sent_path === path,
      capped,
    );
    if (!piece || piece === "changed" || piece === "replaced") return { stop: {} };
    // What goes up names only folders the session was judged by. Bytes rewritten in place since
    // its history was read can name another: the next pass reads the file again from its start.
    if (scanned !== undefined && !namesOnlyJudged(agent, piece.text, session)) {
      await this.save(key, (s) => {
        delete s.folders_read;
      });
      return { stop: {} };
    }
    let secret = session.secret;
    if (!secret || !session.sent) {
      secret ??= newSecret();
      if (!(await this.keepSecretUnlessTurnedOff(key, secret, found))) return { stop: {} };
    }
    return {
      attempt: {
        session,
        limit,
        whole,
        replacing,
        rebuild,
        piece,
        firstPiece: whole && capped && piece.end < limit,
        check: agent.chunkable ? piece.check : undefined,
        secret,
        redactToolCalls,
      },
    };
  }

  private async send(
    key: string,
    agent: CaptureAgent,
    place: Place,
    attempt: Attempt,
  ): Promise<Sent> {
    const { session, whole, replacing, rebuild, piece, secret } = attempt;
    // Tool calls go first, so the org's patterns and sensitive-file rules run on what is left.
    const text =
      attempt.redactToolCalls && agent.redactToolCalls
        ? agent.redactToolCalls(piece.text)
        : piece.text;
    const redacted = await this.preRedact.redact({
      agent: agent.format,
      encoding: agent.encoding,
      text,
      ...(!whole && session.carried ? { carried: session.carried } : {}),
    });
    const keptLength = bytesOf(redacted.text) === bytesOf(piece.text);
    if (!keptLength) await this.markMisalignedBeforeSend(key, session);
    const upload: Upload = {
      format: agent.format,
      session_id: uploadId(session),
      transcript: redacted.text,
      encoding: agent.encoding,
      offset: whole ? 0 : (session.server_offset ?? 0),
      retract_hash: retractHash(secret),
      ...(await this.details(session, agent, place)),
      ...(rebuild
        ? { rebuild: true, idempotency_key: rebuildIdempotencyKey(rebuild, piece.end) }
        : replacing
          ? { replace: true }
          : {}),
    };
    // Embedded sessions are recorded before sending, so a retraction finds them though the answer
    // is lost. If they cannot be listed the upload waits: it could not be retracted whole.
    let embedded: string[] | undefined;
    if (agent.embedded) {
      try {
        embedded = await agent.embedded(redacted.text, upload.session_id);
      } catch (err) {
        throw new Error(`could not list the sessions it embeds: ${message(err)}`);
      }
      const ids = embedded;
      if (ids.length > 0) {
        await this.save(key, (s) => {
          s.embedded = [...new Set([...(s.embedded ?? []), ...ids])];
        });
      }
    }
    const result = await (await this.getSink()).ingest(
      upload,
      replacing || rebuild ? { retractSecret: secret } : {},
    );
    return { result, redacted, keptLength, ...(embedded?.length ? { embedded } : {}) };
  }

  private onAccepted(attempt: Attempt, sent: Sent, path: string, retry: Retry): Handled {
    const { whole, replacing, rebuild, piece, limit, firstPiece } = attempt;
    const { result, redacted, keptLength } = sent;
    const stored = result.bytes_total > 0;
    const now = this.now().toISOString();
    return {
      saves: [
        (s) => {
          // A state written before stored_at existed keeps its last store time.
          if (!s.stored_at && s.stored && s.last_status === "stored" && s.uploaded_at) {
            s.stored_at = s.uploaded_at;
          }
          // A partial chunk or failure still needs the restriction on retry.
          // Once the selected bytes are accepted, future turns use live rules.
          if (
            piece.end >= limit &&
            attempt.session.upload_folders &&
            sameUploadScope(s, attempt.session)
          )
            clearUploadScope(s);
          s.stored = stored;
          if (stored && sent.embedded) {
            s.embedded = [...new Set([...(s.embedded ?? []), ...sent.embedded])];
          }
          s.last_status = result.status;
          s.uploaded_at = now;
          if (result.status === "stored") s.stored_at = now;
          delete s.error;
          delete s.failures;
          delete s.next_attempt_at;
          if (stored && s.frozen && s.frozen.offset < piece.end) s.frozen.offset = piece.end;
          if (stored) {
            s.sent_path = path;
            if (attempt.check) s.sent_check = attempt.check;
            else delete s.sent_check;
            s.file_offset = piece.end;
            s.server_offset = result.bytes_total;
            s.aligned = (whole ? true : s.aligned !== false) && keptLength;
            s.shipped = { records: result.records_total, prefix_sha256: result.prefix_sha256 };
            if (redacted.carried) s.carried = redacted.carried;
            else delete s.carried;
            delete s.held_at_size;
            if ((replacing || rebuild) && result.status === "dropped") s.replace_next = true;
            else delete s.replace_next;
          } else {
            s.file_offset = 0;
            s.server_offset = 0;
            // A capped first piece: held at its end, so the next pass sends the whole log for
            // the filter to judge.
            s.held_at_size = firstPiece ? piece.end : limit;
            delete s.sent_path;
            delete s.sent_check;
            delete s.shipped;
            delete s.carried;
            delete s.replace_next;
          }
          if (rebuild) markRebuildAnswered(s, rebuild);
        },
      ],
      next:
        !stored || piece.end >= limit
          ? { stop: {} }
          : { again: { ...retry, replace: false, forceWhole: false, uncapped: false } },
    };
  }

  private held(err: SignInNeeded): string {
    this.holdWord = err.word;
    return err.message;
  }

  private onError(
    key: string,
    err: unknown,
    attempt: Attempt,
    retry: Retry,
    size: number,
  ): Handled {
    if (err instanceof SignInNeeded) {
      return { saves: [], next: { stop: { signIn: this.held(err) } } };
    }
    if (err instanceof OffsetMismatch && retry.recoveries < 3) {
      return onOffsetMismatch(err.expected, attempt, retry, size);
    }
    // A capped first piece the server's copy does not start with: it holds more of the session
    // (this machine's state was lost), so the whole log goes, for the server to compare.
    if (err instanceof SessionConflict && attempt.firstPiece) {
      return { saves: [], next: { again: { ...retry, forceWhole: true, uncapped: true } } };
    }
    if (
      err instanceof SessionConflict &&
      attempt.whole &&
      !attempt.replacing &&
      mayReplaceOwnSession(attempt.session)
    ) {
      return onConflictReplaceOwn(retry);
    }
    if (err instanceof SessionExcluded) return this.onExcluded(key, err);
    if (transient(err)) return this.onTransient(key, err);
    return this.onRefused(key, err, attempt.rebuild, size);
  }

  /** The server's exclude list names the session's repository: it is settled as excluded, not
   * tried again (a list the server added since this machine's copy, or a source of `repo` this
   * machine's rules did not see). */
  private onExcluded(key: string, err: SessionExcluded): Handled {
    this.log(`${key}: excluded by the server: ${err.message}`);
    const at = this.now().toISOString();
    return {
      saves: [
        (s) => {
          s.excluded = { at, message: err.message };
          delete s.error;
          delete s.failures;
          delete s.next_attempt_at;
          delete s.rebuild;
        },
      ],
      next: { stop: {} },
    };
  }

  private onTransient(key: string, err: unknown): Handled {
    this.log(`${key}: will retry: ${message(err)}`);
    const busy = busyFor(err);
    return {
      saves: [
        busy !== undefined
          ? this.busyStep(message(err), busy)
          : this.backoffStep("unavailable", message(err)),
      ],
      next: {
        stop: {
          failed: true,
          transient: message(err),
          ...(busy !== undefined ? { busyMs: busy } : {}),
        },
      },
    };
  }

  private onRefused(
    key: string,
    err: unknown,
    rebuild: Rebuild | undefined,
    size: number,
  ): Handled {
    const code = refusalCode(err);
    this.log(`${key}: ${code}: ${message(err)}`);
    const refused = this.refusedStep(code, message(err), size);
    return {
      saves: rebuild ? [refused, (s) => markRebuildAnswered(s, rebuild)] : [refused],
      next: { stop: { failed: true } },
    };
  }

  private async retract(
    key: string,
    session: SessionState,
  ): Promise<{ ok?: boolean; transient?: string; signIn?: string }> {
    const agent = this.agents.get(session.agent);
    const reset = (s: SessionState) => {
      s.retract = "done";
      delete s.retract_error;
      if (s.sent) s.generation = (s.generation ?? 0) + 1;
      for (const field of [
        "secret",
        "embedded",
        "sent",
        "stored",
        "file_offset",
        "server_offset",
        "aligned",
        "sent_path",
        "sent_check",
        "shipped",
        "carried",
        "held_at_size",
        "replace_next",
        "rebuild",
        "rebuilt_for",
        "error",
        "failures",
        "next_attempt_at",
        "stored_at",
      ] as const) {
        delete s[field];
      }
      s.last_status = "retracted";
    };
    if (!session.secret || !session.sent || !agent) {
      await this.save(key, reset);
      return { ok: true };
    }
    try {
      const sink = await this.getSink();
      // Embedded sessions first, under the same secret; on a retry those gone answer absent.
      const embedded = session.embedded ?? [];
      for (let i = 0; i < embedded.length; i += RETRACT_AT_ONCE) {
        await Promise.all(
          embedded
            .slice(i, i + RETRACT_AT_ONCE)
            .map((id) => sink.retract(agent.format, id, session.secret as string)),
        );
      }
      const outcome = await sink.retract(agent.format, uploadId(session), session.secret);
      if (outcome === "absent" && session.stored) {
        const text = `${uploadId(session)} was stored from here, but the server has no such session for this credential's owner (was it uploaded under another username?); remove it with seshi sessions rm, or ask an admin`;
        this.log(`${key}: retraction found nothing: ${text}`);
        await this.save(key, (s) => {
          s.retract = "failed";
          s.retract_error = text;
        });
        return {};
      }
      this.log(
        `${key}: ${outcome === "retracted" ? "retracted" : outcome === "gone" ? "already removed on the server" : "nothing to retract on the server"}`,
      );
      await this.save(key, reset);
      return { ok: true };
    } catch (err) {
      if (err instanceof SignInNeeded) return { signIn: this.held(err) };
      if (err instanceof RetractRefused) {
        this.log(`${key}: retraction refused: ${err.message}`);
        await this.save(key, (s) => {
          s.retract = "failed";
          s.retract_error = err.message;
        });
        return {};
      }
      this.log(`${key}: retraction will retry: ${message(err)}`);
      await this.backoff(key, "unavailable", message(err));
      return { transient: message(err) };
    }
  }

  private async finish(
    summary: PassSummary,
    outcome: {
      succeeded: boolean;
      signedIn: boolean;
      transientFailure?: string;
      /** Every upload waits for the server's capture rules: said at once, not after three
       * failures, since nothing goes until it clears. */
      held?: boolean;
      /** Sessions held with something not yet uploaded (`Decision.held`). */
      heldSessions?: string[];
    },
  ): Promise<void> {
    const now = this.now().toISOString();
    const target = this.sink?.target;
    const worked = summary.taken + summary.found + summary.uploaded + summary.retracted > 0;
    await updateState(this.paths, (state) => {
      const failures = outcome.transientFailure
        ? (state.uploader?.failures ?? 0) + 1
        : outcome.succeeded
          ? 0
          : (state.uploader?.failures ?? 0);
      const problems = { ...state.problems };
      if (summary.signIn) {
        const word = this.holdWord !== "sign in" ? { word: this.holdWord } : {};
        problems.sign_in =
          state.problems?.sign_in?.message === summary.signIn
            ? { ...state.problems.sign_in, ...word }
            : { message: summary.signIn, at: now, ...word };
      } else if (outcome.signedIn) delete problems.sign_in;
      if ((failures >= 3 || outcome.held) && outcome.transientFailure) {
        problems.upload = { message: outcome.transientFailure, at: now };
      } else if (failures === 0) delete problems.upload;
      const { held: _, ...before } = state.uploader ?? {};
      const held = outcome.heldSessions ?? [];
      const uploader = {
        ...before,
        queued: summary.queued,
        failures,
        ...(target ? { target } : {}),
        ...(held.length > 0 ? { held } : {}),
      };
      // Date the backlog, not the last attempt: a retry in backoff is still waiting. A hook
      // entry taken this pass has waited since it was spooled. Older state starts the clock
      // here, since last_run need not change on an idle pass.
      if (summary.queued > 0) {
        const taken = this.takenSinceMs;
        uploader.queued_since ??=
          taken !== undefined && taken < Date.parse(now) ? new Date(taken).toISOString() : now;
      } else delete uploader.queued_since;
      const same =
        JSON.stringify({ ...uploader, last_run: undefined }) ===
          JSON.stringify({ ...state.uploader, last_run: undefined }) &&
        JSON.stringify(problems) === JSON.stringify(state.problems ?? {});
      if (same && !worked && state.uploader?.last_run) return false;
      state.uploader = { ...uploader, last_run: now };
      if (Object.keys(problems).length > 0) state.problems = problems;
      else delete state.problems;
    });
  }
}
