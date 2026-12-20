import { randomBytes } from "node:crypto";
import type { ShippedPrefix } from "@seshi/model";
import { readText, tryRealpath, withLock, writePrivateFile } from "./files";
import type { CapturePaths } from "./paths";
import type { DecideInput, Decision, PathRule, PauseWindow } from "./rules";

export const STATE_SCHEMA = "seshi/capture-state/1";

export type Toggle = "on" | "off";

export interface Problem {
  message: string;
  at: string;
  /** For `sign_in`: what the status line says when it is not "sign in" (F11). */
  word?: string;
}

/** sha256 of a transcript's first bytes and of those just before `end`, and its modified and
 * changed times when they were read (`mtime`, `ctime`: while both are the same, the bytes are not
 * read again). */
export interface SentCheck {
  head: string;
  seam: string;
  end: number;
  mtime?: number;
  ctime?: number;
}

export interface SessionState {
  agent: string;
  session_id: string;
  path?: string;
  /** A session queued only by upload --in stays scoped on background retries. */
  upload_folders?: string[];
  /** Only a capture event later than this selection can lift its scope. */
  upload_scoped_at?: string;
  /** A pending scoped backfill can no longer establish that it is in bounds. */
  upload_blocked?: true;
  cwd?: string;
  folders?: string[];
  /** How far into its transcript (`path`, the file `ino`) the agent's `folders` has read, in
   * bytes: no more of it than that is sent. `hash` is the sha256 of everything before `offset`:
   * a file rewritten in place is read again. */
  folders_read?: { path: string; offset: number; ino?: number; hash?: string };
  parent_session_id?: string;
  /** `parent_session_id` is the root of its tree standing in for its own parent, not known yet
   * (`HookCapture.parent_stand_in`): `waitsForParent` says when that holds it. */
  parent_stand_in?: true;
  /** What the agent's hooks last said of its version and model (Cursor's), sent as hints. */
  harness_version?: string;
  model?: string;
  /** The commit `HEAD` named when a hook last captured the session, sent with its uploads, so
   * an upload that waited (offline, a retry) names the commit its lines were written at. */
  commit?: string;
  /** The session's labels, resolved when it was first seen (in its hook, with the agent's
   * environment) and sent with every upload of it, unchanged when the folder or the environment
   * changes later. Absent until resolved; `{}` when it has none. */
  labels?: Record<string, string>;
  /** `uploader`: the uploader resolved `labels` in its own environment (the sweep found the
   * session, or no hook resolved them). A hook's labels replace those until the session is first
   * sent; absent, a hook resolved them, or `seshi upload` did. */
  labels_by?: "uploader";
  /** `seshi upload --private` (the setup backfill) added the session: it is stored owner-only,
   * as a repo's `visibility = "owner"` keeps its sessions (X5.10). Only ever narrows. */
  visibility?: "owner";
  first_seen: string;
  last_seen?: string;
  /** The agent said the session ended. */
  final?: boolean;
  /** When the session started, as its transcript says (or its file's birth time). */
  started_at?: string;

  /** A pause stopped the session here: it keeps what it uploaded and nothing past `offset` (a
   * transcript offset) is ever sent, even after the pause ends. Only `seshi capture on
   * --session` takes it away. */
  frozen?: { at: string; offset: number };

  toggle?: Toggle;
  toggled_at?: string;
  retract?: "pending" | "done" | "failed";
  retract_error?: string;

  /** How many times the session was retracted: each later upload is a new session on the
   * server (`<id>~<n>`), since a retracted one is never stored again (F9.7). */
  generation?: number;
  /** The retraction secret: made before the first upload; only its hash is ever sent. */
  secret?: string;
  /** The sessions its uploads embedded (`CaptureAgent.embedded`), stored under its secret:
   * retracted with it. */
  embedded?: string[];
  /** An upload carrying the secret's hash was sent (whatever came back): a retraction must ask
   * the server. */
  sent?: boolean;
  /** The server holds a trace of it: later uploads are chunks (X6.3). */
  stored?: boolean;
  /** Bytes of the transcript sent so far, and where the server's log ends (these differ only
   * when pre-redaction changed a length, F2.4). */
  file_offset?: number;
  server_offset?: number;
  /** The transcript those offsets are positions in. A session whose path changes since (a
   * later hook naming another file) is sent whole again, never chunked from another file. */
  sent_path?: string;
  /** sha256 of the transcript's first bytes and of the bytes just before `end`, the end of the
   * last piece sent: a file that no longer has them (another file put at the same path) is sent
   * whole again, never continued from another file's offset. */
  sent_check?: SentCheck;
  /** Whether every byte sent kept its length, so a server offset is also a file offset. */
  aligned?: boolean;
  shipped?: ShippedPrefix;
  /** What pre-redaction carries from one chunk to the next (withheld call ids). */
  carried?: Record<string, unknown>;
  /** The transcript size when the server last kept nothing (filtered, or dropped before it had
   * a trace): the whole log is sent again only once it grows (X4.10). */
  held_at_size?: number;
  /** Model review dropped a replace: the server kept the session it had, which this log no
   * longer extends, so the next upload goes whole and replaces again (never a chunk at the
   * server's offset, which would splice this log onto that session). */
  replace_next?: boolean;
  /** Send the whole log again with `rebuild` (X4.9): the server listed the session as stale
   * (`for`: the format version it is stale against), or `seshi capture resend` asked. Cleared
   * once an upload of it is answered; `key` is its idempotency key, kept across retries.
   * `not_before`: a stale rebuild waits until then, a random time the uploader picks within
   * `resendSpreadMs`, so a normalizer bump that makes every session stale at once does not
   * resend them all in the same hour (`seshi capture resend` sets none: it goes now). */
  rebuild?: { at: string; key: string; for?: string; not_before?: string };
  /** The format version the last stale rebuild was for: a stale listing that names it again (a
   * rebuild model review dropped, say) does not send the session again. */
  rebuilt_for?: string;
  uploaded_at?: string;
  /** When an answer last stored something new (`stored`); later `unchanged` or `filtered`
   * answers leave it as it was. */
  stored_at?: string;
  /** The last answer's status (`stored`, `filtered`, `unchanged`, …). */
  last_status?: string;
  /** The org's exclude list kept the session on this machine, for good: an entry decided it
   * (`entry`, from the server's list or this machine's `capture.exclude`), or the server refused it
   * (`403 excluded`, no `entry`). Nothing more of it is sent, whatever later happens to its folder
   * or the list, until `seshi capture resend --session` asks. What was sent before stays. */
  excluded?: { at: string; message: string; entry?: string; from?: "server" | "config" };
  /** The repo and checkout each folder was first read in (`placeKey`), by folder. A folder that no
   * longer matches holds the session (`DecideInput.moved`). */
  places?: Record<string, string>;
  /** When a skipped session was first recorded, so it can still be held once its repo is gone. */
  left_out?: string;
  /** Folders a repo's or folder's own rule (`capture = false`) kept it out in (`Decision.denied`),
   * as they read then, until a decision captures it. */
  denied?: Record<string, Denial>;
  /** When a `seshi upload` that skipped it recorded it. The uploader leaves it alone until a later
   * `seshi upload`, a hook or the sweep finds it, so turning a rule off doesn't send an old
   * backfill. */
  backfill_skipped?: string;
  /** When the sweep last found it in its agent's store, for a session with records and no local
   * copy: forgotten after `KEPT_IN_STORE_MS` without. */
  swept_at?: string;
  /** The last refusal. A permanent one waits until the transcript changes. */
  error?: { code: string; message: string; permanent: boolean; at: string; size?: number };
  next_attempt_at?: string;
  failures?: number;
}

/** A folder's `placeKey` when its rule kept a session out, and that `[[capture.paths]]` rule's
 * path. */
export interface Denial {
  key: string;
  path?: string;
}

/** Whether a denial still holds its session: the folder reads otherwise now (`now`), and its
 * `[[capture.paths]]` rule is still in `paths`. */
export function denialStands(
  denial: Denial,
  now: string | undefined,
  paths: readonly PathRule[] | undefined,
): boolean {
  return (
    now !== denial.key &&
    (denial.path === undefined ||
      paths === undefined ||
      paths.some((rule) => rule.path === denial.path && !rule.capture))
  );
}

export interface CaptureState {
  schema: typeof STATE_SCHEMA;
  /** Agents capture is installed for, and since when: the sweep never reaches back past it
   * (F9.3, no surprise backfill), the command install ran seshi by, and when one of its hooks
   * last reached the uploader, whoever set them up. */
  agents: Record<string, { installed_at: string; command?: string[]; hooks_at?: string }>;
  /** `seshi capture pause [duration]`: in force until `until`, or until resumed. Sessions seen
   * while it lasts are stopped where they are (`SessionState.frozen`), for good. */
  paused?: { at: string; until?: string };
  /** Pauses that ended, most recent last (at most `MAX_PAUSES`): a session that started in one
   * stays off when it is first seen after it. */
  pauses?: { at: string; until: string }[];
  sessions: Record<string, SessionState>;
  uploader?: {
    last_run?: string;
    last_sweep?: string;
    /** Sessions with something not yet uploaded, as of the last run. */
    queued?: number;
    /** First pass that left work queued since the last empty queue. Absent on older state. */
    queued_since?: string;
    /** Sessions held with something not yet uploaded, by key (`Decision.held`), as of the last
     * run. */
    held?: string[];
    /** Where uploads go: a server URL, or the local bucket. */
    target?: string;
    /** Passes in a row in which an upload failed for a reason worth retrying. */
    failures?: number;
    /** When the server was last asked which sessions are stale (X4.9). */
    last_stale_check?: string;
  };
  problems?: { sign_in?: Problem; upload?: Problem };
}

/** How long a session with records and no local copy stays once a sweep that read its store stops
 * finding it (`SessionState.swept_at`). */
export const KEPT_IN_STORE_MS = 30 * 24 * 3600 * 1000;

/** Which repo and checkout a folder is in, and where its links lead; none outside both. */
export function placeKey(place: {
  real?: string;
  repo?: { root: string; id?: string };
  checkoutFolders?: readonly { checkout: string }[];
}): string | undefined {
  const checkouts = [...new Set((place.checkoutFolders ?? []).map((f) => f.checkout))];
  if (place.repo === undefined && checkouts.length === 0) return undefined;
  return JSON.stringify([
    place.repo?.root ?? null,
    place.repo?.id ?? null,
    checkouts,
    place.real ?? null,
  ]);
}

/** The repo a `placeKey` names: its root, else its first checkout's; null for none. */
export function repoOfKey(key: string | undefined): string | null {
  if (key === undefined) return null;
  const [root, , checkouts] = JSON.parse(key) as [string | null, unknown, string[]];
  return root ?? checkouts[0] ?? null;
}

/** Whether `key`, read now for `folder`, agrees with what `kept` recorded there: nothing
 * recorded, or the same repo. */
export function agreesWithKept(
  kept: Record<string, string[]> | undefined,
  folder: string | undefined,
  key: string | undefined,
): boolean {
  const keys = folder === undefined ? undefined : kept?.[folder];
  return !keys?.length || keys.includes(key ?? "");
}

/** Record `places` on `session`, keeping the first per folder. Whether anything changed. */
export function keepPlaces(
  session: SessionState,
  places: Record<string, string> | undefined,
): boolean {
  const fresh = newPlaces(session, places);
  if (fresh === undefined) return false;
  session.places = { ...session.places, ...fresh };
  return true;
}

/** Those of `places` whose folder `session` has nothing recorded for. */
export function newPlaces(
  session: Pick<SessionState, "places">,
  places: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const fresh = Object.entries(places ?? {}).filter(([f]) => session.places?.[f] === undefined);
  return fresh.length > 0 ? Object.fromEntries(fresh) : undefined;
}

/** `places` less any reading for a folder `session`'s parent recorded as another repo, as
 * `readingsToKeep` does: a subagent's hook can run after its folder changed. */
export function placesAgreeing(
  state: CaptureState,
  session: SessionState,
  places: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!places || session.parent_session_id === undefined) return places;
  const above = keptPlaces(state, session.agent, undefined, session.parent_session_id);
  const agree = Object.entries(places).filter(([f, k]) => agreesWithKept(above, f, k));
  return agree.length > 0 ? Object.fromEntries(agree) : undefined;
}

/** What `session` and its parents recorded, by folder, each key once. */
export function keptPlaces(
  state: CaptureState | undefined,
  agent: string,
  session: Pick<SessionState, "places" | "parent_session_id"> | undefined,
  parentId?: string,
): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  const add = (places: Record<string, string> | undefined) => {
    for (const [folder, key] of Object.entries(places ?? {})) {
      kept[folder] ??= [];
      if (!kept[folder].includes(key)) kept[folder].push(key);
    }
  };
  add(session?.places);
  if (state) for (const above of aboveOf(state, agent, session, parentId)) add(above.places);
  return kept;
}

/** The state file cannot be read; nothing is captured until it is moved aside. */
export class StateUnreadable extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`${path} cannot be read (${reason}); move it aside to start capture state over`);
    this.name = "StateUnreadable";
  }
}

export function emptyState(): CaptureState {
  return { schema: STATE_SCHEMA, agents: {}, sessions: {} };
}

export function sessionKey(agent: string, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/** Lifts `upload --in`'s scope from `session`: live rules decide it again. */
export function clearUploadScope(session: SessionState): void {
  delete session.upload_folders;
  delete session.upload_scoped_at;
  delete session.upload_blocked;
}

/** Whether `a` and `b` hold the same `upload --in` selection (or both none). */
export function sameUploadScope(a: SessionState, b: SessionState): boolean {
  return (
    a.upload_scoped_at === b.upload_scoped_at &&
    JSON.stringify(a.upload_folders) === JSON.stringify(b.upload_folders)
  );
}

/** The session id an upload uses: the agent's own, or `<id>~<n>` after `n` retractions. */
export function uploadId(session: Pick<SessionState, "session_id" | "generation">): string {
  return session.generation ? `${session.session_id}~${session.generation}` : session.session_id;
}

/** A new retraction secret (F9.7): 32 random bytes, base64url. */
export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** The state as it is on disk; empty when there is none. Throws `StateUnreadable`. */
export function readState(paths: CapturePaths): CaptureState {
  const text = readText(paths.state);
  if (text === undefined) return emptyState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new StateUnreadable(paths.state, (err as Error).message);
  }
  const state = parsed as Partial<CaptureState>;
  if (
    state?.schema !== STATE_SCHEMA ||
    !isTable(state.sessions) ||
    (state.agents !== undefined && !isTable(state.agents))
  ) {
    throw new StateUnreadable(paths.state, `not a ${STATE_SCHEMA} file`);
  }
  // An older state has no `agents` yet.
  return { ...state, agents: state.agents ?? {}, sessions: state.sessions } as CaptureState;
}

/** The command `agent`'s capture was installed with, when the state records one. */
export function installedCommand(
  state: Pick<CaptureState, "agents">,
  agent: string,
): string[] | undefined {
  const command: unknown = state.agents[agent]?.command;
  return Array.isArray(command) &&
    command.length > 0 &&
    command.every((word) => typeof word === "string" && word !== "")
    ? command
    : undefined;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Change the state under its lock: `step` gets the current state and changes it in place, or
 * returns false to write nothing. Returns the state as written. */
export async function updateState(
  paths: CapturePaths,
  step: (state: CaptureState) => unknown,
): Promise<CaptureState> {
  return withLock(paths.state, () => {
    const state = readState(paths);
    if (step(state) === false) return state;
    writePrivateFile(paths.state, `${JSON.stringify(state, null, 1)}\n`);
    return state;
  });
}

export function isPaused(state: CaptureState, now: Date): boolean {
  const paused = state.paused;
  if (!paused) return false;
  return paused.until === undefined || Date.parse(paused.until) > now.getTime();
}

export const MAX_PAUSES = 20;

/** Every pause recorded, the one in the state now (in force or run out) last. */
export function pauseWindows(state: CaptureState): PauseWindow[] {
  return [...(state.pauses ?? []), ...(state.paused ? [state.paused] : [])];
}

/** End the pause in the state, if any, keeping it as an ended pause: it ended at `now`, or at
 * its own `until` when that came first. */
export function endPause(state: CaptureState, now: Date): void {
  const paused = state.paused;
  if (!paused) return;
  const until =
    paused.until !== undefined && Date.parse(paused.until) < now.getTime()
      ? paused.until
      : now.toISOString();
  state.pauses = [...(state.pauses ?? []), { at: paused.at, until }].slice(-MAX_PAUSES);
  delete state.paused;
}

/** The transcript offset the server holds from this machine: where a pause stops the session. */
export function uploadedOffset(session: SessionState | undefined): number {
  return session?.stored ? (session.file_offset ?? 0) : 0;
}

/** Keep a session on this machine for good: an entry of the exclude list decided it (`excluded`,
 * the decision's), and the first entry that did is the one recorded. */
export function markExcluded(
  session: SessionState,
  excluded: { entry: string; from: "server" | "config" },
  reason: string,
  at: string,
): void {
  session.excluded ??= { at, message: reason, entry: excluded.entry, from: excluded.from };
}

/** `decision`'s denial, to record, when its folder reads as `places` (the readings a session
 * records) has it: one that reads otherwise is judged by another repo's rules. */
export function denialOf(
  decision: Pick<Decision, "denied">,
  places: Record<string, string> | undefined,
): Record<string, Denial> | undefined {
  const denied = decision.denied;
  const key = denied && places?.[denied.folder];
  if (!denied || key === undefined) return undefined;
  return { [denied.folder]: { key, ...(denied.path !== undefined ? { path: denied.path } : {}) } };
}

/** Record `decision` on `session`: its denial, or none once it captures. Whether that changed. */
export function noteDenial(
  session: SessionState,
  decision: Pick<Decision, "capture" | "denied">,
  places: Record<string, string> | undefined,
): boolean {
  if (decision.capture) {
    if (session.denied === undefined) return false;
    delete session.denied;
    return true;
  }
  const denial = denialOf(decision, places);
  if (!denial || Object.entries(denial).every(([f, d]) => sameDenial(session.denied?.[f], d))) {
    return false;
  }
  addDenials(session, denial);
  return true;
}

/** Record `denials` on `session`, over any it has for the same folders. */
export function addDenials(session: SessionState, denials: Record<string, Denial>): void {
  session.denied = { ...session.denied, ...denials };
}

/** Drop `session`'s denials a captured hook entry, its folders read as `places`, saw lifted: its
 * folder still reads as the repo the rule was recorded in. One whose folder it did not read so
 * (gone, another repo) stays: the hook judged it without the denial, still in the spool. */
export function liftDenials(session: SessionState, places: Record<string, string> | undefined) {
  if (session.denied === undefined) return;
  const kept = Object.entries(session.denied).filter(([f, d]) => places?.[f] !== d.key);
  if (kept.length > 0) session.denied = Object.fromEntries(kept);
  else delete session.denied;
}

function sameDenial(a: Denial | undefined, b: Denial): boolean {
  return a?.key === b.key && a.path === b.path;
}

/** Record a session `seshi upload` skipped. If a hook or the sweep recorded it meanwhile, theirs
 * stays, with the backfill's exclusion and owner-only merged in. */
export function recordBackfillSkip(state: CaptureState, skipped: SessionState): void {
  const key = sessionKey(skipped.agent, skipped.session_id);
  const there = state.sessions[key];
  if (there === undefined) {
    state.sessions[key] = skipped;
    return;
  }
  if (skipped.excluded) there.excluded ??= skipped.excluded;
  if (skipped.denied) addDenials(there, skipped.denied);
  if (skipped.visibility === "owner" && !there.stored && !there.sent) there.visibility = "owner";
}

/** Backfill records of chats only in an agent's store, by key, with when each was made. */
export function backfillSkips(state: CaptureState): Map<string, string> {
  const skips = new Map<string, string>();
  for (const [key, s] of Object.entries(state.sessions)) {
    if (s.path === undefined && s.backfill_skipped !== undefined)
      skips.set(key, s.backfill_skipped);
  }
  return skips;
}

/** Forget each of `before` whose agent's store `inStore` lists without it. One made again since
 * stays: the listing may predate it. So does an excluded one, as the sweep keeps it: forgotten, a
 * later run would judge it as new, and the listing leaves out a chat whose copy here is newer. */
export function forgetBackfillsGone(
  state: CaptureState,
  before: ReadonlyMap<string, string>,
  inStore: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  for (const [key, at] of before) {
    const session = state.sessions[key];
    if (!session || session.path !== undefined || session.backfill_skipped !== at) continue;
    if (session.retract === "pending" || session.excluded !== undefined) continue;
    if (inStore.get(session.agent)?.has(session.session_id) === false) delete state.sessions[key];
  }
}

/** Stop a session where it is (a pause, F9.5); one already stopped keeps its offset. */
export function freeze(session: SessionState, at: string, offset: number): void {
  session.frozen ??= { at, offset };
}

/** The transcript size a session may be sent up to: all of it, or as far as a pause stopped it. */
export function sendLimit(session: Pick<SessionState, "frozen">, size: number): number {
  return session.frozen ? Math.min(size, session.frozen.offset) : size;
}

/** What the decision function needs to know about a session from the state file: its exclusion,
 * where it or a session above it was kept out, its toggle (its own or a parent's) and when it was
 * set, the pause in force, every pause recorded, and where a pause stopped it or would stop it.
 * Every caller of `decide` builds its input from here, so hooks, the sweep, the uploader and the
 * status line judge a session alike (F9.3). */
export function stateFacts(
  state: CaptureState,
  agent: string,
  session: SessionState | undefined,
  now: Date,
  parentId?: string,
): Pick<
  DecideInput,
  | "priorExclusion"
  | "keptOut"
  | "session"
  | "toggle"
  | "toggledAt"
  | "paused"
  | "pausedAt"
  | "frozen"
  | "uploaded"
  | "started"
  | "pauses"
  | "subagent"
> {
  const holder = toggleHolder(state, agent, session, parentId);
  const paused = isPaused(state, now);
  const pauses = pauseWindows(state);
  const frozen = session?.frozen ?? inheritedFreeze(state, agent, session, parentId);
  const keptOut = [
    ...denialsOf(session),
    ...aboveOf(state, agent, session, parentId)
      .flatMap((above) => [
        ...denialsOf(above),
        // An excluded one keeps every record it is held through, as a release leaves it.
        ...(above.excluded
          ? Object.entries(keptPlaces(state, agent, above)).flatMap(([folder, keys]) =>
              keys.map((key) => ({ folder, key })),
            )
          : []),
      ])
      .map((d) => ({ ...d, above: true as const })),
  ];
  return {
    ...(session?.excluded ? { priorExclusion: session.excluded.message } : {}),
    ...(keptOut.length > 0 ? { keptOut } : {}),
    ...(session ? { session: { agent: session.agent, session_id: session.session_id } } : {}),
    ...(holder?.toggle ? { toggle: holder.toggle } : {}),
    ...(holder?.toggled_at ? { toggledAt: holder.toggled_at } : {}),
    paused,
    ...(paused && state.paused ? { pausedAt: state.paused.at } : {}),
    ...(frozen ? { frozen: frozen.offset } : {}),
    uploaded: uploadedOffset(session),
    ...(session?.started_at ? { started: session.started_at } : {}),
    ...(pauses.length > 0 ? { pauses } : {}),
    ...((session?.parent_session_id ?? parentId) !== undefined ? { subagent: true } : {}),
  };
}

function denialsOf(session: SessionState | undefined): (Denial & { folder: string })[] {
  return Object.entries(session?.denied ?? {}).map(([folder, d]) => ({ folder, ...d }));
}

/** The sessions above `session` (its parent, the parent's parent, …) the state knows. */
export function aboveOf(
  state: CaptureState,
  agent: string,
  session: Pick<SessionState, "parent_session_id"> | undefined,
  parentId?: string,
): SessionState[] {
  const above: SessionState[] = [];
  const seen = new Set<string>();
  let parent = session?.parent_session_id ?? parentId;
  while (parent !== undefined && !seen.has(parent)) {
    seen.add(parent);
    const at = state.sessions[sessionKey(agent, parent)];
    if (!at) break;
    above.push(at);
    parent = at.parent_session_id;
  }
  return above;
}

/** The folders a session is judged by besides `cwd` (the one being judged, F9.5): every folder
 * it was seen in, and every folder of each session above it in the state file (its parent, the
 * parent's parent, …). A subagent's transcript carries what its parent gave it, so a parent that
 * worked in an excluded repo keeps its subagents off too, wherever they run. `parentId` names
 * the parent of a session not in the state yet (a hook's capture, a sweep's find). Every caller
 * of `decide` builds `seen` from here, so hooks, the sweep, the uploader and the status line
 * agree (F9.3). */
export function otherFolders(
  state: CaptureState | undefined,
  agent: string,
  session: Pick<SessionState, "cwd" | "folders" | "parent_session_id"> | undefined,
  cwd: string | undefined,
  parentId?: string,
): string[] {
  const foldersOf = (s: Pick<SessionState, "cwd" | "folders"> | undefined) => [
    ...(s?.folders ?? []),
    ...(s?.cwd ? [s.cwd] : []),
  ];
  const all = new Set(foldersOf(session));
  if (state) {
    for (const above of aboveOf(state, agent, session, parentId)) {
      for (const folder of foldersOf(above)) all.add(folder);
    }
  }
  if (cwd !== undefined) all.delete(cwd);
  return [...all];
}

/** Whether a session waits for a parent not known yet: its own, or one further up its chain.
 * Where a session's parent is its tree's root standing in (`parent_stand_in`), its own parent
 * may be another session under that root that passes down what the root does not (capture
 * turned off, a pause that stopped it, an exclusion, a folder the root was not in). Otherwise the
 * root decides as its own parent would. The sessions on the chain itself are left out, and those
 * under the link that stands in: neither can be the parent it is missing. */
export function waitsForParent(state: CaptureState, agent: string, session: SessionState): boolean {
  const chain: SessionState[] = [];
  const onChain = new Set<string>();
  for (let at: SessionState | undefined = session; at && !onChain.has(at.session_id); ) {
    onChain.add(at.session_id);
    chain.push(at);
    at = at.parent_session_id ? state.sessions[sessionKey(agent, at.parent_session_id)] : undefined;
  }
  const folders = (s: SessionState | undefined) => [
    ...(s?.folders ?? []),
    ...(s?.cwd ? [s.cwd] : []),
  ];
  const standsIn = (link: SessionState) => {
    const root = link.parent_session_id;
    if (!link.parent_stand_in || root === undefined) return false;
    const top = state.sessions[sessionKey(agent, root)];
    const roots = new Set(folders(top));
    const passesDown = (other: SessionState) =>
      other.toggle === "off" ||
      (other.frozen !== undefined && top?.frozen === undefined) ||
      (other.excluded !== undefined && top?.excluded === undefined) ||
      folders(other).some((folder) => !roots.has(folder));
    /** The sessions above `other`, as far as the state knows them. */
    const above = (other: SessionState) => {
      const ids = new Set<string>();
      let parent = other.parent_session_id;
      while (parent !== undefined && !ids.has(parent)) {
        ids.add(parent);
        parent = state.sessions[sessionKey(agent, parent)]?.parent_session_id;
      }
      return ids;
    };
    return Object.values(state.sessions).some((other) => {
      if (other.agent !== agent || onChain.has(other.session_id) || !passesDown(other))
        return false;
      const ids = above(other);
      return ids.has(root) && !ids.has(link.session_id);
    });
  };
  return chain.some(standsIn);
}

/** Add `cwd` to the folders `session` was seen in, and make it the current one. */
export function seenIn(session: SessionState, cwd: string): void {
  const folders = session.folders ?? (session.cwd ? [session.cwd] : []);
  if (!folders.includes(cwd)) folders.push(cwd);
  session.folders = folders;
  session.cwd = cwd;
}

type ToggleSession = Partial<
  Pick<SessionState, "path" | "session_id" | "toggle" | "toggled_at" | "parent_session_id">
>;

/** pi and Oh My Pi can file one log under both names (`piAlias`): each one's other name. */
export const PEER: ReadonlyMap<string, string> = new Map([
  ["pi", "omp"],
  ["omp", "pi"],
]);

/** The key a pi or Oh My Pi session has under the other name (`piAlias`). */
export function aliasKey(agent: string, id: string): string | undefined {
  const peer = PEER.get(agent);
  return peer === undefined ? undefined : sessionKey(peer, id);
}

/** A shared pi log can be filed under the hook's name and the sweep's
 * name. Only the same session *and* file share capture decisions. */
export function piAlias(
  state: CaptureState,
  agent: string,
  session: ToggleSession | undefined,
): SessionState | undefined {
  const key = session?.session_id ? aliasKey(agent, session.session_id) : undefined;
  if (!key || !session?.path) return undefined;
  const other = state.sessions[key];
  if (!other?.path) return undefined;
  if (session.path === other.path) return other;
  const real = tryRealpath(session.path);
  return real !== undefined && real === tryRealpath(other.path) ? other : undefined;
}

/** The toggle that applies to a session: its own, else its parent's, and so on up (F9.5). A
 * subagent's transcript is part of the session that started it (the parent's task prompt, its
 * tool output), so turning the parent off covers it; its own toggle, when it has one, wins.
 * `parentId` names the parent of a session not in the state yet (a hook's capture). */
export function sessionToggle(
  state: CaptureState,
  agent: string,
  session: ToggleSession | undefined,
  parentId?: string,
): Toggle | undefined {
  return toggleHolder(state, agent, session, parentId)?.toggle;
}

function inheritedFreeze(
  state: CaptureState,
  agent: string,
  session: SessionState | undefined,
  parentId?: string,
): { offset: number } | undefined {
  if (session?.toggle || !frozenParent(state, agent, session, parentId)) return undefined;
  return { offset: uploadedOffset(session) };
}

function frozenParent(
  state: CaptureState,
  agent: string,
  session: Pick<SessionState, "parent_session_id"> | undefined,
  parentId?: string,
): boolean {
  const seen = new Set<string>();
  let parent = session?.parent_session_id ?? parentId;
  while (parent !== undefined && !seen.has(parent)) {
    seen.add(parent);
    const above = state.sessions[sessionKey(agent, parent)];
    if (above?.frozen) return true;
    if (above?.toggle) return false;
    parent = above?.parent_session_id;
  }
  return false;
}

function toggleHolder(
  state: CaptureState,
  agent: string,
  session: ToggleSession | undefined,
  parentId?: string,
): Pick<SessionState, "toggle" | "toggled_at"> | undefined {
  const alias = piAlias(state, agent, session);
  if (alias?.toggle === "off") return alias;
  if (session?.toggle) return session;
  const seen = new Set<string>();
  let parent = session?.parent_session_id ?? parentId;
  while (parent !== undefined && !seen.has(parent)) {
    seen.add(parent);
    const above = state.sessions[sessionKey(agent, parent)];
    const other = piAlias(state, agent, above);
    if (other?.toggle === "off") return other;
    if (above?.toggle) return above;
    parent = above?.parent_session_id;
  }
  return undefined;
}

/** The keys of the sessions `id` started (its subagents), and theirs in turn, that have no
 * toggle of their own: the ones a toggle of `id` covers. */
export function subsessionKeys(state: CaptureState, agent: string, id: string): string[] {
  const keys: string[] = [];
  const parents = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [key, session] of Object.entries(state.sessions)) {
      if (session.agent !== agent || session.toggle || parents.has(session.session_id)) continue;
      if (session.parent_session_id !== undefined && parents.has(session.parent_session_id)) {
        parents.add(session.session_id);
        keys.push(key);
        grew = true;
      }
    }
  }
  return keys;
}

/** Whether a hook should resolve the session's labels: none are pinned yet, or only the
 * uploader's, and nothing has been sent with them. */
export function labelsOpen(session: SessionState | undefined): boolean {
  return (
    session?.labels === undefined || (session.labels_by === "uploader" && session.sent !== true)
  );
}
