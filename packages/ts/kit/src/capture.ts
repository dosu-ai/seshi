import { accessSync, constants, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";
export interface CaptureHost {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  platform: NodeJS.Platform;
}

export interface HookCapture {
  session_id: string;
  /** The transcript file, when the payload names it. Some agents leave it out early in a
   * session (Cursor's first prompt); the uploader then finds it with `locate`. */
  transcript_path?: string;
  cwd?: string;
  /** Other folders the session works in at once (Antigravity's workspaces): judged as folders
   * it was seen in, so one in an excluded repo keeps it out. */
  folders?: string[];
  parent_session_id?: string;
  /** `parent_session_id` is the root of the session's tree, standing in for its own parent,
   * which the agent has not said yet (an Antigravity subagent's, until its summaries do). */
  parent_stand_in?: boolean;
  final?: boolean;
  /** What the hook payload says of the harness's version and the session's model, for an agent
   * whose transcript says neither (Cursor's): kept for the session and sent with its uploads as
   * hints, which the server uses only when the log names none. */
  harness_version?: string;
  model?: string;
  /** The whole transcript, for an agent that keeps none in a file of its own (OpenCode keeps
   * its sessions in a database): seshi writes it to `<capture dir>/transcripts/<agent>/` only
   * when the session is captured, and uploads it from there. */
  transcript?: string;
  /** For an agent whose hook names only the session (OpenCode 2.x, whose plugin cannot read a
   * whole session): reads the transcript from where the agent keeps it, only once the session is
   * captured, and seshi keeps it as it would `transcript`. `changedMs`, when the session last
   * changed, dates seshi's copy, so a sweep can tell when the agent's store holds more. It may
   * read the head of seshi's copy (`kept`) and answer undefined: the copy is current. */
  read?: (
    kept?: () => string | undefined,
  ) => Promise<{ transcript: string; changedMs?: number } | undefined>;
}

export interface HookResult {
  captures: HookCapture[];
  exportEnv?: { file: string; vars: Record<string, string> };
  /** A session that just started: the hook tells the agent whether it is captured, and spools
   * nothing (Codex shows it as a notice). */
  announce?: HookCapture;
  /** The person asked, in their own prompt, to turn capture off or on for this session, or to
   * share or unshare it: the hook does it, outside any sandbox the agent's commands run in. */
  request?: { action: CaptureRequest; session: HookCapture };
  /** The person just prompted this session: recorded as the folder's current conversation, for
   * an editor that cannot say which one it shows. */
  active?: HookCapture;
  /** Something to tell the person as it is, such as a `/session-capture` it could not read. */
  say?: string;
  /** A run id the agent's commands inherit where they cannot see the session (Devin's
   * `DEVIN_TRACEPARENT`): recorded so a bare `--session` finds it. */
  traced?: { trace: string; session_id: string };
  /** What a tool returned, for an agent whose transcript leaves it out (Cursor writes each call,
   * never its result). Kept beside the session, only while the session is captured, and added to
   * what is uploaded by the agent's `compose`. Nothing is spooled and no uploader starts. */
  toolResult?: HookToolResult;
  /** Why the hook does nothing: the call came from another agent that runs this agent's hooks
   * (Devin and Cursor run Claude Code's). Logged; nothing is spooled, written or announced. */
  ignored?: string;
}

export interface HookToolResult {
  /** The session it belongs to, judged by the capture rules like any capture. */
  session: HookCapture;
  /** What `compose` reads back: JSON, already as small as it is to be kept. */
  entry: Record<string, unknown>;
}

/** For an agent whose transcript leaves out what its hooks saw (`HookResult.toolResult`): the
 * file seshi uploads in place of the transcript. It only ever grows, so what was uploaded of it
 * stays as it was, and it holds the transcript's lines as they are except where it adds to them;
 * the session's place in it is kept as in the transcript (`file_offset`). */
export interface TranscriptComposer {
  /** Bring the file up to date from the agent's `transcript` and what was kept, and return its
   * path. Called by the uploader, which holds its lock, before it reads the session. */
  update(sessionId: string, transcript: string, host: CaptureHost): string;
  /** The file, without writing it; undefined until `update` wrote it. */
  path(sessionId: string, host: CaptureHost): string | undefined;
  /** Whether `update` would change nothing (neither the transcript nor what was kept changed since
   * it last ran), cheaply: the uploader then skips a session it has sent all of. */
  current?(sessionId: string, transcript: string, host: CaptureHost): boolean;
}

export interface HookHandler {
  readonly event: string;
  parse(payload: unknown, host: CaptureHost): HookResult;
  /** What the hook prints to tell the person `message` (an `announce` or a `request`'s
   * result), in the shape this agent shows to the person. */
  reply?(message: string): unknown;
  /** seshi's own extension makes this call and shows its answer, so no second copy of seshi's
   * hooks makes it too: the same call moments later is the person asking again, and is answered. */
  readonly repeatable?: boolean;
  /** `reply` also stops what the person sent (Cursor's `continue: false`, Antigravity's
   * `terminate`): a second copy of seshi's hooks still gives it, so the agent never lets
   * `/session-capture` through to the model on that copy's silence. */
  readonly blocks?: boolean;
}

/** The command a person types inside an agent to turn Session Capture off or on, or ask about it:
 * `/session-capture` (`$session-capture` in Codex), and the skill's name. Generic, not seshi's
 * name, so any product can install the same hooks under it. */
export const CAPTURE_COMMAND = "session-capture";

/** What a `/session-capture` the hook carries out does to the session: turn capture off or on,
 * or share it with the org or unshare it (`seshi share|unshare --session`). */
export type CaptureRequest = "off" | "on" | "share" | "unshare";

/** What a prompt that is only `$session-capture` or `/session-capture`, with `off`, `on`,
 * `status`, `share` or `unshare` after it, asks for (bare: status); undefined for any other
 * prompt. The old name, `seshi`, is still read: until `seshi capture install` runs again, the
 * skill it wrote under that name tells the agent the hook has already done `$seshi off`. */
export function captureCommandPrompt(prompt: string): CaptureRequest | "status" | undefined {
  const match =
    /^\s*[$/](?:session-capture|seshi)(?:\s+(?:(?:capture\s+)?(off|on|status)|(share|unshare)))?\s*[.!]?\s*$/i.exec(
      prompt,
    );
  if (!match) return undefined;
  const word = (match[1] ?? match[2])?.toLowerCase() as CaptureRequest | "status" | undefined;
  return word ?? "status";
}

export interface SweepPath {
  root: string;
  resolve?(host: CaptureHost): string;
  depths: readonly number[];
  match(relative: string): boolean;
  /** Whether the walk goes into the folder at `relative` (`/`-separated), given the names in the
   * folder that holds it; every folder down to the deepest depth when unset. */
  enters?(relative: string, beside: ReadonlySet<string>): boolean;
  /** Whether a file found here is another agent's sweep's to take, in a folder both sweep: one
   * whose `identify` takes it too, as a hook of this agent may hand it over. */
  leaves?(path: string, head: string, host: CaptureHost): boolean;
}

export interface TranscriptInfo {
  session_id: string;
  /** Where the agent ran; unknown for agents whose transcript does not say (Cursor). */
  cwd?: string;
  /** Other folders it worked in at once, as `HookCapture.folders`. */
  folders?: string[];
  started_at?: string;
  parent_session_id?: string;
  /** The parent's transcript, when this one names its file: how its parent is found where
   * `locate` cannot find it by id (an Oh My Pi subagent's, named for its agent). */
  parent_path?: string;
}

/** A session an agent keeps where `sweep` finds no file of it (OpenCode's database). */
export interface StoredSession {
  info: TranscriptInfo;
  /** When it last changed, in milliseconds since the epoch. */
  updatedMs: number;
  /** The whole transcript, as the agent's hook hands it over (`HookCapture.transcript`). Read
   * only when it is needed: for a captured session whose copy is missing or older. Given seshi's
   * `copy`, it returns that copy as it is when it holds the same session, so nothing is sent
   * again for a difference that is not one (keys in another order, a newer time). */
  transcript(copy?: string): string;
  /** Whether seshi's copy, given its head, is built from the session as it is now. Asked when the
   * copy is dated the session's last change: a store whose times are whole seconds can change
   * again within the second. Without it, a copy that is as new is taken as current. */
  current?(head: string): boolean;
}

export interface InstallReport {
  changed: string[];
  notes: string[];
}

export interface InstallStatus {
  installed: boolean;
  files: { path: string; present: boolean; ours: boolean }[];
  notes: string[];
}

export interface InstallContext extends CaptureHost {
  command: readonly string[];
  /** The command an earlier install recorded, if different: its entries move to `command`. */
  recorded?: readonly string[];
  /** Wrappers an install from before the recorded command used (`legacyPrograms`). */
  legacyPrograms?: readonly string[];
}

/** What `install` would do to one file, as `plan` reports it. */
export type PlannedFileAction = "create" | "modify" | "remove" | "unchanged";

export interface PlannedFile {
  path: string;
  action: PlannedFileAction;
  summary: string;
}

export interface InstallPlan {
  files: PlannedFile[];
  notes: string[];
}

export interface Installer {
  /** Identify older wrappers and possible hand edits in an existing install. */
  legacyPrograms?(context: InstallContext): {
    programs: string[];
    unresolved: string[];
    nested?: string[];
    /** Unknown programs in hook position for an event with no recognized capture hook. */
    possibleReplacements?: string[];
    /** Whether some hook in seshi's form is seshi's, by its program or another seshi setting. */
    recognized?: boolean;
  };
  detect(host: CaptureHost): boolean;
  install(context: InstallContext): Promise<InstallReport>;
  /** What `install` would write and remove, read without writing anything; throws as `install`
   * would on a config it cannot read. */
  plan?(context: InstallContext): Promise<InstallPlan>;
  uninstall(context: InstallContext): Promise<InstallReport>;
  status(context: InstallContext): Promise<InstallStatus>;
}

export interface CaptureAgent {
  readonly name: string;
  readonly format: string;
  readonly encoding: "jsonl" | "json";
  readonly chunkable: boolean;
  /** For an agent whose log may not be cut at any line (Antigravity's, whose calls and results
   * are paired by position): the part of `text`, whole lines of the log past what was sent,
   * that one upload may take, the longest; with `first`, the shortest. Empty to send nothing
   * yet. */
  chunkOf?(text: string, first?: boolean): string;
  readonly hooks: readonly HookHandler[];
  readonly sweep: readonly SweepPath[];
  /** Which session a file is, if it is a transcript of this agent's. `host`, when the caller has
   * one, lets an agent go by where it keeps its files too (an older Oh My Pi file has no other
   * mark). */
  identify(path: string, head: string, host?: CaptureHost): TranscriptInfo | null;
  /** Which session a file filed as this agent's is (its hook named it, a sweep took it), from the
   * file alone, where `identify` goes by where it is too, to tell this agent's files from another
   * agent's that writes the same format. `identify` when unset. */
  identifyFiled?(path: string, head: string): TranscriptInfo | null;
  /** For an agent whose transcript records the session working in another folder (a resume
   * elsewhere, Codex's `turn_context`): the folders `text`, whole lines of it, names, in order.
   * The uploader judges the session by each before it sends more of it, as it does the folders
   * its hooks report, so one the sweep found is judged by more than where it started. */
  folders?(text: string): string[];
  locate?(sessionId: string, host: CaptureHost): string | undefined;
  /** For an agent whose hook hands seshi the transcript whole (`HookCapture.transcript`): its
   * sessions that changed at or after `sinceMs`, read from where the agent keeps them, so a
   * sweep finds those no hook handed over (from before install, or a run without the plugin).
   * None when the agent keeps no store here; throws, saying why, on a store it cannot read. */
  stored?(host: CaptureHost, sinceMs: number): Promise<StoredSession[]>;
  /** The sessions an uploaded document embeds, under the ids the store files them by (an ATIF
   * document's subagents): retracting the session retracts them too. */
  embedded?(text: string, sessionId: string): Promise<string[]>;
  accountIds?(host: CaptureHost): Record<string, string>;
  readonly installer?: Installer;
  /** For an agent whose hooks keep what its transcript leaves out: the file uploaded instead. */
  readonly compose?: TranscriptComposer;
  /** What is uploaded of a session the org lists in `capture.redact_tool_calls`: `text` (a piece
   * of the upload, cut at line boundaries) with every string in each tool call's input and
   * result replaced by `TOOL_CALL_MARKER`, and any record or field the pass does not know
   * blanked too. One line out per line in, so a log redacts as its chunks do. An agent without
   * it uploads nothing from such a session. */
  redactToolCalls?(text: string): string;
}

/** seshi's own folder for capture state: `$XDG_STATE_HOME/seshi` (`~/.local/state/seshi`), or
 * `%LOCALAPPDATA%\\seshi` on Windows. */
export function captureDir(host: CaptureHost): string {
  if (host.platform === "win32") {
    const local = host.env.LOCALAPPDATA || win32.join(host.home, "AppData", "Local");
    return win32.join(local, "seshi");
  }
  const base = host.env.XDG_STATE_HOME || posix.join(host.home, ".local", "state");
  return posix.join(base, "seshi");
}

/** Where seshi keeps a transcript a hook handed it (`HookCapture.transcript`). */
export function handedTranscriptDir(host: CaptureHost, agent: string): string {
  const at = host.platform === "win32" ? win32.join : posix.join;
  return at(captureDir(host), "transcripts", agent);
}

/** The file seshi keeps a transcript it was handed whole in (`HookCapture.transcript`), or found
 * in the agent's own store (`CaptureAgent.stored`); undefined for an unusable session id. */
export function handedTranscriptPath(
  host: CaptureHost,
  agent: Pick<CaptureAgent, "name" | "encoding">,
  sessionId: string,
): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) return undefined;
  const at = host.platform === "win32" ? win32.join : posix.join;
  const ext = agent.encoding === "json" ? "json" : "jsonl";
  return at(handedTranscriptDir(host, agent.name), `${sessionId}.${ext}`);
}

/** seshi's folder for what an agent's hooks kept of one session beside its transcript
 * (`HookResult.toolResult`) and the file `compose` builds from both: `<capture dir>/kept/<agent>/
 * <session>`. Undefined for an unusable session id. */
export function keptSessionDir(
  host: CaptureHost,
  agent: string,
  sessionId: string,
): string | undefined {
  if (!/^[\w.-]+$/.test(sessionId) || sessionId === "." || sessionId === "..") return undefined;
  const at = host.platform === "win32" ? win32.join : posix.join;
  return at(captureDir(host), "kept", agent, sessionId);
}

/** Where `keptSessionDir` keeps every session of an agent. */
export function keptAgentDir(host: CaptureHost, agent: string): string {
  const at = host.platform === "win32" ? win32.join : posix.join;
  return at(captureDir(host), "kept", agent);
}

/** Whether a program named `name` is on the host's PATH (with Windows' PATHEXT): an agent that
 * is installed but has never run has no settings folder yet, and is still found. */
export function onPath(host: CaptureHost, name: string): boolean {
  const windows = host.platform === "win32";
  const path = host.env.PATH ?? host.env.Path ?? "";
  const exts = windows ? (host.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  const at = windows ? win32.join : posix.join;
  // WSL puts Windows folders on the PATH (/mnt/c/…): a program there is the Windows one, which
  // keeps its settings on the Windows side, not in this Linux home.
  const wsl = !windows && Boolean(host.env.WSL_DISTRO_NAME || host.env.WSL_INTEROP);
  for (const raw of path.split(windows ? ";" : ":")) {
    // Windows allows a PATH folder in double quotes.
    const dir = windows ? raw.replace(/^"(.*)"$/, "$1") : raw;
    if (!dir) continue;
    if (wsl && /^\/mnt\/[a-z]\//i.test(dir)) continue;
    for (const ext of exts) {
      const file = at(dir, name + ext);
      try {
        if (!statSync(file).isFile()) continue;
        // On POSIX a program must be executable; Windows goes by PATHEXT.
        if (!windows) accessSync(file, constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

export function expandTilde(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

export function hookHandler(agent: CaptureAgent, event: string): HookHandler | undefined {
  return agent.hooks.find((h) => h.event === event);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function payloadObject(payload: unknown, agent: string): Record<string, unknown> {
  if (!isRecord(payload)) throw new Error(`${agent}: the hook payload is not a JSON object`);
  return payload;
}

export function stringField(object: Record<string, unknown>, key: string): string | undefined {
  const value = object[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A JSON string value that starts right after `key` in `text`, decoded: for a document's head,
 * which is not whole JSON. */
export function stringAfter(text: string, key: string): string | undefined {
  const match = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
}

/** The trace id of a W3C `traceparent` (`HookResult.traced`), or undefined for anything else. */
export function traceparentId(traceparent: string | undefined): string | undefined {
  return /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(traceparent ?? "")?.[1];
}
