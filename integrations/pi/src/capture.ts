/** Capturing pi sessions (F9): the payloads its extension sends, where its session files are, and
 * the installer that writes that extension. Loaded alone by `seshi hook pi <event>`, so it
 * imports only `@seshi/kit` and `node:` modules (X3.3), never the transcript adapter.
 *
 * pi keeps its files in `~/.pi/agent` (`PI_CODING_AGENT_DIR` moves it): sessions in
 * `sessions/--<cwd>--/<timestamp>_<id>.jsonl` (`PI_CODING_AGENT_SESSION_DIR` moves them),
 * append-only JSONL whose first line is the header, `{"type":"session","version":3,"id",
 * "timestamp","cwd","parentSession"?}`; a fork's `parentSession` is its parent's file. pi writes
 * the file once the session has its first message. It runs no shell hooks, so seshi installs an
 * extension (`extensions/seshi.ts`, `./extension.ts`) that runs `seshi hook pi <event>` with
 * `{session_id, transcript_path, cwd, parent_session?}` on stdin: `Stop` after each agent run,
 * `SessionEnd` when the session ends, and `Command` for `/session-capture` (off, on, status, share,
 * unshare).
 *
 * Oh My Pi (`omp`), a fork of pi, keeps pi's extension API and session format in `~/.omp/agent`.
 * Its session files start with a fixed-width `type: "title"` line, and a subagent's is
 * `<parent session file without .jsonl>/<agent id>.jsonl`, its own subagents' in a folder beside
 * it in turn. */

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  CAPTURE_COMMAND,
  type CaptureAgent,
  type CaptureHost,
  captureCommandPrompt,
  expandTilde,
  type HookCapture,
  type HookHandler,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installOwnedFiles,
  type OwnedFile,
  ownedFileNotes,
  ownedFileState,
  payloadObject,
  planOwnedFiles,
  readTextFile,
  removeOwnedFiles,
  stringField,
  type TranscriptInfo,
} from "@seshi/kit";
import { type ExtensionHost, OMP_HOST, PI_HOST, piExtension } from "./extension";
import { redactPiToolCalls } from "./tool-calls";

export const AGENT = "pi";
export const OMP = "omp";

export function piAgentDir(host: CaptureHost): string {
  const configured = host.env.PI_CODING_AGENT_DIR;
  return configured ? expandTilde(configured, host.home) : join(host.home, ".pi", "agent");
}

/** A session folder set in pi's `settings.json` (`sessionDir`), when it is one place for every
 * project: a relative one is resolved from each session's working directory. */
function settingsSessionDir(host: CaptureHost): string | undefined {
  try {
    const settings = JSON.parse(readTextFile(join(piAgentDir(host), "settings.json")) ?? "{}") as {
      sessionDir?: unknown;
    };
    if (typeof settings.sessionDir !== "string" || settings.sessionDir === "") return undefined;
    const dir = expandTilde(settings.sessionDir, host.home);
    return isAbsolute(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** `PI_CODING_AGENT_SESSION_DIR`, which pi and Oh My Pi both write their session files straight
 * into. */
function envSessionDir(host: CaptureHost): string | undefined {
  const configured = host.env.PI_CODING_AGENT_SESSION_DIR;
  return configured ? expandTilde(configured, host.home) : undefined;
}

/** Where pi keeps sessions: `PI_CODING_AGENT_SESSION_DIR`, else `sessionDir` in its settings,
 * else `sessions/` in its agent folder. Only the last has a folder per working directory; pi
 * writes the files straight into a folder set either way. */
export function piSessionsDir(host: CaptureHost): string {
  return envSessionDir(host) ?? settingsSessionDir(host) ?? join(piAgentDir(host), "sessions");
}

/** The Oh My Pi profile in use: `OMP_PROFILE`, else `PI_PROFILE`, as Oh My Pi picks it (an empty
 * `OMP_PROFILE` is the default profile). None for the default one, or for a name Oh My Pi would
 * refuse to start with. */
function ompProfile(host: CaptureHost): string | undefined {
  const name = (host.env.OMP_PROFILE ?? host.env.PI_PROFILE)?.trim();
  if (!name || name === "default") return undefined;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) && !name.endsWith(".") ? name : undefined;
}

/** Oh My Pi's agent folder: `~/.omp/agent`, or a named profile's `~/.omp/profiles/<name>/agent`.
 * `PI_CODING_AGENT_DIR` moves the default profile's, but pi reads that too: both then share one
 * folder, and pi's extension in it. */
export function ompAgentDir(host: CaptureHost): string {
  const root = join(host.home, host.env.PI_CONFIG_DIR || ".omp");
  const profile = ompProfile(host);
  return profile ? join(root, "profiles", profile, "agent") : join(root, "agent");
}

/** Where Oh My Pi keeps sessions: `PI_CODING_AGENT_SESSION_DIR`, else `sessions/` in its data
 * folder. On macOS and Linux that is `$XDG_DATA_HOME/omp` (a named profile's `profiles/<name>`
 * in it) once `omp config init-xdg` has made it, else the agent folder. */
export function ompSessionsDir(host: CaptureHost): string {
  return envSessionDir(host) ?? join(ompDataDir(host), "sessions");
}

function ompDataDir(host: CaptureHost): string {
  const data = host.env.XDG_DATA_HOME;
  if (data && (host.platform === "darwin" || host.platform === "linux")) {
    const profile = ompProfile(host);
    const dir = profile ? join(data, "omp", "profiles", profile) : join(data, "omp");
    if (existsSync(dir)) return dir;
  }
  return ompAgentDir(host);
}

/** The session id in a session file's name, `<timestamp>_<id>.jsonl`. Only that shape: an Oh My
 * Pi subagent's file is named for a task the model named, which may hold `_` too. The name is
 * after either separator, as a header written on Windows names its parent's file with `\`. */
export function sessionIdOfFile(path: string): string | undefined {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([\w-]+)\.jsonl$/.exec(name)?.[1];
}

function capture(agent: string, payload: unknown, final: boolean): HookCapture {
  const object = payloadObject(payload, agent);
  const session = stringField(object, "session_id");
  if (!session) throw new Error(`${agent}: the hook payload has no session_id`);
  const path = stringField(object, "transcript_path");
  const cwd = stringField(object, "cwd");
  const parentFile = stringField(object, "parent_session");
  const parent = parentFile ? parentSessionId(parentFile) : undefined;
  return {
    session_id: session,
    ...(path ? { transcript_path: path } : {}),
    ...(cwd ? { cwd } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
    ...(final ? { final } : {}),
  };
}

export const UNKNOWN_COMMAND = `Session Capture: /${CAPTURE_COMMAND} takes off, on, status, share or unshare; nothing was changed. For a pause, run seshi capture pause in a terminal.`;

/** What the extension prints for a message seshi has for the person: it shows `message`. */
const reply = (message: string) => ({ message });

const hooksFor = (agent: string): readonly HookHandler[] => [
  { event: "Stop", reply, parse: (payload) => ({ captures: [capture(agent, payload, false)] }) },
  {
    event: "SessionEnd",
    reply,
    parse: (payload) => ({ captures: [capture(agent, payload, true)] }),
  },
  {
    // `/session-capture off|on|status|share|unshare`, a command the extension registers: pi never
    // sends it to the model.
    event: "Command",
    reply,
    repeatable: true,
    parse(payload) {
      // Only seshi's own command sends this event, so its name (which an extension written
      // before a rename still sends) is dropped and only the words after it are read.
      const prompt = stringField(payloadObject(payload, agent), "prompt") ?? "";
      const args = prompt.replace(/^\s*[$/]\S*/, "");
      const asked = captureCommandPrompt(`/${CAPTURE_COMMAND} ${args}`);
      const which = capture(agent, payload, false);
      if (!asked) return { captures: [], say: UNKNOWN_COMMAND };
      if (asked === "status") return { captures: [], announce: which };
      return { captures: [], request: { action: asked, session: which } };
    },
  },
];

export const PI_HOOKS = hooksFor(AGENT);

function jsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A session file's header, past Oh My Pi's title line, and whether that line was there. */
function headerOf(
  head: string,
): { header: Record<string, unknown>; id: string; titled: boolean } | null {
  const [first = "", second = ""] = head.split("\n", 2);
  let header = jsonLine(first);
  const titled = header?.type === "title";
  if (titled) header = jsonLine(second);
  if (header?.type !== "session" || typeof header.id !== "string" || header.id === "") return null;
  return { header, id: header.id, titled };
}

/** The first bytes of `path`, enough for its header; empty when it can't be read or is not a
 * regular file (opening a FIFO would wait for a writer). */
function fileHead(path: string, bytes = 64 * 1024): string {
  let fd: number | undefined;
  try {
    if (!statSync(path).isFile()) return "";
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(bytes);
    return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A header's `parentSession` as a session id: pi writes the parent's file, Oh My Pi a file or
 * an id. An Oh My Pi subagent's file is named for its agent, not its session, so a parent named by
 * such a file is read for its id. */
function parentSessionId(value: string): string | undefined {
  const named = sessionIdOfFile(value) ?? (/^[\w-]+$/.test(value) ? value : undefined);
  if (named || !isAbsolute(value) || !value.endsWith(".jsonl")) return named;
  return headerOf(fileHead(value))?.id;
}

function sessionHeader(
  path: string,
  head: string,
): { info: TranscriptInfo; titled: boolean } | null {
  if (!path.endsWith(".jsonl")) return null;
  const found = headerOf(head);
  if (!found) return null;
  const { header, titled } = found;
  const named = typeof header.parentSession === "string" ? header.parentSession : undefined;
  const parent = named ? parentSessionId(named) : undefined;
  const info: TranscriptInfo = {
    session_id: found.id,
    ...(typeof header.cwd === "string" && header.cwd !== "" ? { cwd: header.cwd } : {}),
    ...(typeof header.timestamp === "string" ? { started_at: header.timestamp } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
    ...(parent && named && isAbsolute(named) && named.endsWith(".jsonl")
      ? { parent_path: named }
      : {}),
  };
  return { info, titled };
}

/** Whether a session file sits in Oh My Pi's own `.omp` folder. */
function inOmpFolder(path: string): boolean {
  return /[\\/]\.omp[\\/]/.test(path);
}

/** Whether a session file bears Oh My Pi's mark: the title line it writes first (`titled`), or a
 * place in its `.omp` folder (versions before June 2026 wrote no title line). In a session folder
 * pi sweeps too, only the title line counts: the rest there are pi's, `.omp` in the path or not. */
function ompMarked(path: string, titled: boolean | undefined, host?: CaptureHost): boolean {
  return titled === true || (inOmpFolder(path) && !(host && inSharedFolder(path, host)));
}

/** Whether a session file is in a folder both pi's and Oh My Pi's sweeps cover. */
function inSharedFolder(path: string, host: CaptureHost): boolean {
  const folders = sessionFolders(host);
  return below(folders.omp, path) && below(folders.pi, path);
}

/** Whether `path` is below `dir`. */
function below(dir: string, path: string): boolean {
  const inside = relative(dir, path);
  return inside !== "" && !isAbsolute(inside) && !/^\.\.(?:[\\/]|$)/.test(inside);
}

/** Which session a pi session file is, from its header line. Oh My Pi's count too, outside its
 * own folder: one pointed at pi's folder (`PI_CODING_AGENT_DIR`) runs pi's extension, whose
 * hooks hand them over as pi's. So do those in a session folder both share, `.omp` in its path
 * or not. */
export function identifyPiSession(
  path: string,
  head: string,
  host?: CaptureHost,
): TranscriptInfo | null {
  const found = sessionHeader(path, head);
  return found && (!inOmpFolder(path) || (host && inSharedFolder(path, host))) ? found.info : null;
}

/** Which session a file pi's or Oh My Pi's hook named, or its sweep took, is: from its header
 * alone, wherever it is (pi's files in an `.omp` folder, Oh My Pi's older ones in a folder it
 * shares with pi). */
export function identifyFiledSession(path: string, head: string): TranscriptInfo | null {
  return sessionHeader(path, head)?.info ?? null;
}

/** pi's and Oh My Pi's session folders, worked out once for a run of calls on one host (a sweep's
 * files, one after another), not from pi's settings again for each file. */
const folderRuns = new WeakMap<CaptureHost, { pi: string; omp: string }>();
function sessionFolders(host: CaptureHost): { pi: string; omp: string } {
  let folders = folderRuns.get(host);
  if (!folders) {
    folders = { pi: piSessionsDir(host), omp: ompSessionsDir(host) };
    folderRuns.set(host, folders);
    queueMicrotask(() => folderRuns.delete(host));
  }
  return folders;
}

/** Which session an Oh My Pi session file is: one with its mark, or, given the host, any other in
 * the folder it keeps sessions in, unless pi sweeps that folder too (a shared
 * `PI_CODING_AGENT_SESSION_DIR`), where the rest are pi's. */
export function identifyOmpSession(
  path: string,
  head: string,
  host?: CaptureHost,
): TranscriptInfo | null {
  const found = sessionHeader(path, head);
  if (!found) return null;
  if (ompMarked(path, found.titled, host)) return found.info;
  if (!host) return null;
  const folders = sessionFolders(host);
  return below(folders.omp, path) && !below(folders.pi, path) ? found.info : null;
}

/** In a session folder both sweep, pi's leaves to omp's the files with Oh My Pi's mark. */
const sweptByOmp = (path: string, head: string, host: CaptureHost) =>
  below(sessionFolders(host).omp, path) &&
  ompMarked(path, path.endsWith(".jsonl") && headerOf(head)?.titled, host);

export function locatePiSession(sessionId: string, host: CaptureHost): string | undefined {
  return locateIn(piSessionsDir(host), sessionId);
}

export function locateOmpSession(sessionId: string, host: CaptureHost): string | undefined {
  return locateIn(ompSessionsDir(host), sessionId);
}

/** A session's file, `<timestamp>_<id>.jsonl`, in `root` or a folder in it. */
function locateIn(root: string, sessionId: string): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const named = (name: string) => sessionIdOfFile(name) === sessionId;
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const flat = entries.find((d) => d.isFile() && named(d.name));
  if (flat) return join(root, flat.name);
  const folders = entries.filter((d) => d.isDirectory()).map((d) => d.name);
  for (const folder of folders) {
    try {
      const name = readdirSync(join(root, folder)).find(named);
      if (name) return join(root, folder, name);
    } catch {}
  }
  return undefined;
}

/** Where pi or Oh My Pi keeps its extensions. */
interface ExtensionHome {
  readonly host: ExtensionHost;
  agentDir(host: CaptureHost): string;
}

const PI_HOME: ExtensionHome = { host: PI_HOST, agentDir: piAgentDir };
const OMP_HOME: ExtensionHome = { host: OMP_HOST, agentDir: ompAgentDir };

export function extensionPath(host: CaptureHost, home: ExtensionHome = PI_HOME): string {
  return join(home.agentDir(host), "extensions", "seshi.ts");
}

export function ompExtensionPath(host: CaptureHost): string {
  return extensionPath(host, OMP_HOME);
}

function installerFor(home: ExtensionHome): Installer {
  const { agent, app, marker } = home.host;
  const owned = (context: InstallContext): OwnedFile[] => [
    {
      path: extensionPath(context, home),
      text: piExtension(context.command, home.host),
      marker,
      summary: `seshi's extension: its hooks and /${CAPTURE_COMMAND}`,
    },
  ];
  const reload = `${app} loads it when it starts: restart ${app}, or run /reload in a running session`;
  return {
    detect: (host) => existsSync(home.agentDir(host)),

    async install(context: InstallContext): Promise<InstallReport> {
      const { changed, notes } = installOwnedFiles(owned(context), agent);
      if (changed.length > 0) notes.push(reload);
      return { changed, notes };
    },

    async plan(context: InstallContext): Promise<InstallPlan> {
      const { files, notes } = planOwnedFiles(owned(context), agent);
      if (files.some((f) => f.action !== "unchanged")) notes.push(reload);
      return { files, notes };
    },

    async uninstall(context: InstallContext): Promise<InstallReport> {
      return { changed: removeOwnedFiles(owned(context)), notes: [] };
    },

    async status(context: InstallContext): Promise<InstallStatus> {
      const states = owned(context).map(ownedFileState);
      return {
        installed: states.every((s) => s.ours),
        files: states.map(({ path, present, ours }) => ({ path, present, ours })),
        notes: ownedFileNotes(states, agent),
      };
    },
  };
}

export const piInstaller = installerFor(PI_HOME);
export const ompInstaller = installerFor(OMP_HOME);

export const PI_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: PI_HOOKS,
  sweep: [
    {
      root: "~/.pi/agent/sessions",
      resolve: (host) => sessionFolders(host).pi,
      // A folder per working directory, or (a session folder set) the files themselves.
      depths: [1, 2],
      match: (relative) => /^(?:[^/]+\/)?[^/]+_[\w-]+\.jsonl$/.test(relative),
      leaves: sweptByOmp,
    },
  ],
  identify: identifyPiSession,
  identifyFiled: identifyFiledSession,
  locate: locatePiSession,
  installer: piInstaller,
  redactToolCalls: redactPiToolCalls,
};

/** How many generations of subagents below a session the sweep looks: Oh My Pi itself walks no
 * more than 8 folders up from a subagent's file to its session. */
const OMP_SUBAGENT_GENERATIONS = 8;

export const OMP_CAPTURE: CaptureAgent = {
  name: OMP,
  format: OMP,
  encoding: "jsonl",
  chunkable: true,
  hooks: hooksFor(OMP),
  sweep: [
    {
      root: "~/.omp/agent/sessions",
      resolve: (host) => sessionFolders(host).omp,
      // A folder per working directory, or (a session folder set) the files themselves; below a
      // session's file, a folder per generation of its subagents.
      depths: Array.from({ length: OMP_SUBAGENT_GENERATIONS + 2 }, (_, i) => i + 1),
      match: (relative) => /^(?:[^/]+\/)?[^/]+_[\w-]+(?:\/[^/]+)*\.jsonl$/.test(relative),
      // Below those, only a session's or a subagent's own folder, the one beside its file: not
      // the rest of what Oh My Pi keeps there.
      enters: (relative, beside) =>
        !relative.includes("/") ||
        beside.has(`${relative.slice(relative.lastIndexOf("/") + 1)}.jsonl`),
    },
  ],
  identify: identifyOmpSession,
  identifyFiled: identifyFiledSession,
  locate: locateOmpSession,
  installer: ompInstaller,
  redactToolCalls: redactPiToolCalls,
};
