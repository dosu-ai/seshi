/** Capturing omp sessions (F9). omp (oh-my-pi) is built on pi: it loads pi's extensions, so the
 * extension, its hooks and the installer are pi's (`./capture`), named `omp` and written to
 * omp's own agent folder. Loaded alone by `seshi hook omp <event>`, so it imports only
 * `@seshi/kit`, pi's capture module and `node:` modules (X3.3), never the transcript adapter.
 *
 * omp keeps its files in `~/.omp/agent`: `PI_CONFIG_DIR` renames `.omp`, a named profile
 * (`OMP_PROFILE`, else `PI_PROFILE`) moves it to `~/.omp/profiles/<name>/agent`, and only for the
 * default profile `PI_CODING_AGENT_DIR` replaces it. Sessions are in `sessions/<cwd>/` there
 * (`PI_CODING_AGENT_SESSION_DIR` moves them): pi's JSONL with a `title` line first, then pi's
 * header, `{"type":"session","version":3,"id","timestamp","cwd","parentSession"?}`. A subagent's
 * session is a file in a folder named after its parent's (`<timestamp>_<id>/<Name>.jsonl`, and
 * so on down), its header's `parentSession` the parent's file. */

import { join } from "node:path";
import { type CaptureAgent, type CaptureHost, expandTilde, type TranscriptInfo } from "@seshi/kit";
import {
  extensionInstaller,
  identifySession,
  locateSession,
  piHooks,
  redactPiToolCalls,
  sessionIdOfFile,
} from "./capture";
import { readHead } from "./head";

export const AGENT = "omp";

/** The lines omp writes above pi's header. */
const PREAMBLE = ["title"] as const;

/** The active profile, as omp picks it: `OMP_PROFILE` when set (empty is the default one), else
 * `PI_PROFILE`. An empty or unusable name is the default profile. */
function profile(host: CaptureHost): string | undefined {
  const chosen = host.env.OMP_PROFILE !== undefined ? host.env.OMP_PROFILE : host.env.PI_PROFILE;
  const name = chosen?.trim();
  return name && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ? name : undefined;
}

export function ompAgentDir(host: CaptureHost): string {
  const root = join(host.home, host.env.PI_CONFIG_DIR || ".omp");
  const named = profile(host);
  if (named) return join(root, "profiles", named, "agent");
  const configured = host.env.PI_CODING_AGENT_DIR;
  return configured ? expandTilde(configured, host.home) : join(root, "agent");
}

/** Where omp keeps sessions: `PI_CODING_AGENT_SESSION_DIR`, else `sessions/` in its agent folder. */
export function ompSessionsDir(host: CaptureHost): string {
  const configured = host.env.PI_CODING_AGENT_SESSION_DIR;
  return configured ? expandTilde(configured, host.home) : join(ompAgentDir(host), "sessions");
}

/** The session a parent file named in a header is: by its name, `<timestamp>_<id>.jsonl`, or for a
 * subagent's (`<Name>.jsonl`), by its own header. */
function parentOf(file: string): string | undefined {
  return sessionIdOfFile(file) ?? identifySession(file, readHead(file), PREAMBLE)?.session_id;
}

/** Which session an omp session file is: a `title` line, then pi's header. Anything else omp
 * keeps as JSONL next to its sessions is not one. */
export function identifyOmpSession(path: string, head: string): TranscriptInfo | null {
  const info = identifySession(path, head, PREAMBLE);
  if (!info) return null;
  const line = head.split("\n", PREAMBLE.length + 1)[PREAMBLE.length] ?? "";
  let parentFile: unknown;
  try {
    parentFile = (JSON.parse(line) as { parentSession?: unknown }).parentSession;
  } catch {}
  if (typeof parentFile !== "string" || parentFile === "") return info;
  const { parent_session_id: _byName, ...rest } = info;
  const parent = parentOf(parentFile);
  return parent ? { ...rest, parent_session_id: parent } : rest;
}

export function locateOmpSession(sessionId: string, host: CaptureHost): string | undefined {
  return locateSession(sessionId, ompSessionsDir(host));
}

export const ompInstaller = extensionInstaller(AGENT, ompAgentDir);

export const OMP_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: piHooks(AGENT),
  sweep: [
    {
      root: "~/.omp/agent/sessions",
      resolve: ompSessionsDir,
      // A folder per working directory, and below a session's file, its subagents' sessions.
      depths: [1, 2, 3, 4],
      match: (relative) => relative.endsWith(".jsonl"),
    },
  ],
  identify: identifyOmpSession,
  locate: locateOmpSession,
  installer: ompInstaller,
  redactToolCalls: redactPiToolCalls,
};
