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
 * unshare). */

import { existsSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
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
import { extensionMarker, piExtension } from "./extension";
import { redactPiToolCalls } from "./tool-calls";

export { redactPiToolCalls } from "./tool-calls";

export const AGENT = "pi";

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

/** Where pi keeps sessions: `PI_CODING_AGENT_SESSION_DIR`, else `sessionDir` in its settings,
 * else `sessions/` in its agent folder. Only the last has a folder per working directory; pi
 * writes the files straight into a folder set either way. */
export function piSessionsDir(host: CaptureHost): string {
  const configured = host.env.PI_CODING_AGENT_SESSION_DIR;
  if (configured) return expandTilde(configured, host.home);
  return settingsSessionDir(host) ?? join(piAgentDir(host), "sessions");
}

/** The session id in a session file's name, `<timestamp>_<id>.jsonl`. */
export function sessionIdOfFile(path: string): string | undefined {
  return /_([\w-]+)\.jsonl$/.exec(basename(path))?.[1];
}

/** The session a parent's file is, from its path. */
export type ParentOf = (file: string) => string | undefined;

function capture(
  agent: string,
  payload: unknown,
  final: boolean,
  parentOf: ParentOf = sessionIdOfFile,
): HookCapture {
  const object = payloadObject(payload, agent);
  const session = stringField(object, "session_id");
  if (!session) throw new Error(`${agent}: the hook payload has no session_id`);
  const path = stringField(object, "transcript_path");
  const cwd = stringField(object, "cwd");
  const parentFile = stringField(object, "parent_session");
  const parent = parentFile ? parentOf(parentFile) : undefined;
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

/** The hooks the extension calls, for pi or an agent built on it (omp), which reads a parent's
 * session from its file with `parentOf` (pi: by the file's name). */
export function piHooks(
  agent: string,
  parentOf: ParentOf = sessionIdOfFile,
): readonly HookHandler[] {
  return [
    {
      event: "Stop",
      reply,
      parse: (payload) => ({ captures: [capture(agent, payload, false, parentOf)] }),
    },
    {
      event: "SessionEnd",
      reply,
      parse: (payload) => ({ captures: [capture(agent, payload, true, parentOf)] }),
    },
    {
      // `/session-capture off|on|status|share|unshare`, a command the extension registers: pi never
      // sends it to the model.
      event: "Command",
      reply,
      parse(payload) {
        // Only seshi's own command sends this event, so its name (which an extension written
        // before a rename still sends) is dropped and only the words after it are read.
        const prompt = stringField(payloadObject(payload, agent), "prompt") ?? "";
        const args = prompt.replace(/^\s*[$/]\S*/, "");
        const asked = captureCommandPrompt(`/${CAPTURE_COMMAND} ${args}`);
        const { session_id, cwd } = capture(agent, payload, false);
        const which = { session_id, ...(cwd ? { cwd } : {}) };
        if (!asked) return { captures: [], say: UNKNOWN_COMMAND };
        if (asked === "status") return { captures: [], announce: which };
        return { captures: [], request: { action: asked, session: which } };
      },
    },
  ];
}

export const PI_HOOKS: readonly HookHandler[] = piHooks(AGENT);

/** Which session a pi session file is, from its header line. */
export function identifyPiSession(path: string, head: string): TranscriptInfo | null {
  return identifySession(path, head, []);
}

/** Which session a session file is, from its header: the first line, or for an agent that writes
 * lines of its own above it (omp's \`title\`), the line after exactly those, of those types. */
export function identifySession(
  path: string,
  head: string,
  preamble: readonly string[],
): TranscriptInfo | null {
  if (!path.endsWith(".jsonl")) return null;
  const lines = head.split("\n", preamble.length + 1);
  let header: Record<string, unknown>;
  try {
    for (const [index, type] of preamble.entries()) {
      const row = JSON.parse(lines[index] ?? "") as Record<string, unknown>;
      if (row?.type !== type) return null;
    }
    header = JSON.parse(lines[preamble.length] ?? "") as Record<string, unknown>;
  } catch {
    return null;
  }
  if (header?.type !== "session" || typeof header.id !== "string" || header.id === "") return null;
  const parent =
    typeof header.parentSession === "string" ? sessionIdOfFile(header.parentSession) : undefined;
  return {
    session_id: header.id,
    ...(typeof header.cwd === "string" && header.cwd !== "" ? { cwd: header.cwd } : {}),
    ...(typeof header.timestamp === "string" ? { started_at: header.timestamp } : {}),
    ...(parent ? { parent_session_id: parent } : {}),
  };
}

export function locatePiSession(sessionId: string, host: CaptureHost): string | undefined {
  return locateSession(sessionId, piSessionsDir(host));
}

/** A session's file under \`root\`, by the id in its name: in \`root\` or one folder down. */
export function locateSession(sessionId: string, root: string): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const suffix = `_${sessionId}.jsonl`;
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const flat = entries.find((d) => d.isFile() && d.name.endsWith(suffix));
  if (flat) return join(root, flat.name);
  const folders = entries.filter((d) => d.isDirectory()).map((d) => d.name);
  for (const folder of folders) {
    try {
      const name = readdirSync(join(root, folder)).find((n) => n.endsWith(suffix));
      if (name) return join(root, folder, name);
    } catch {}
  }
  return undefined;
}

export function extensionPath(host: CaptureHost): string {
  return join(piAgentDir(host), "extensions", "seshi.ts");
}

/** The installer for pi's extension, or an agent built on pi that loads the same extensions
 * from its own agent folder (omp). */
export function extensionInstaller(
  agent: string,
  agentDir: (host: CaptureHost) => string,
  label = agent,
): Installer {
  const owned = (context: InstallContext): OwnedFile[] => [
    {
      path: join(agentDir(context), "extensions", "seshi.ts"),
      text: piExtension(context.command, agent),
      marker: extensionMarker(agent),
      summary: `seshi's extension: its hooks and /${CAPTURE_COMMAND}`,
    },
  ];
  const reload = `${label} loads it when it starts: restart ${label}, or run /reload in a running session`;
  return {
    detect: (host) => existsSync(agentDir(host)),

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

export const piInstaller: Installer = extensionInstaller(AGENT, piAgentDir);

export const PI_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: PI_HOOKS,
  sweep: [
    {
      root: "~/.pi/agent/sessions",
      resolve: piSessionsDir,
      // A folder per working directory, or (a session folder set) the files themselves.
      depths: [1, 2],
      match: (relative) => /^(?:[^/]+\/)?[^/]+_[\w-]+\.jsonl$/.test(relative),
    },
  ],
  identify: identifyPiSession,
  locate: locatePiSession,
  installer: piInstaller,
  redactToolCalls: redactPiToolCalls,
};
