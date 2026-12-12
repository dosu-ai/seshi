/** Capturing omp sessions (F9). omp (oh-my-pi) is built on pi: it loads pi's extensions, so the
 * extension, its hooks and the installer are pi's (`./capture`), named `omp` and written to
 * omp's own agent folder. Loaded alone by `seshi hook omp <event>`, so it imports only
 * `@seshi/kit`, pi's capture module and `node:` modules (X3.3), never the transcript adapter.
 *
 * omp keeps its files in `~/.omp/agent`: `PI_CONFIG_DIR` renames `.omp`, a named profile
 * (`OMP_PROFILE`, else `PI_PROFILE`) moves it to `~/.omp/profiles/<name>/agent`, and only for the
 * default profile `PI_CODING_AGENT_DIR` replaces it. Sessions are in `sessions/<cwd>/` there, or
 * on macOS and Linux in `$XDG_DATA_HOME/omp` once that exists (`PI_CODING_AGENT_SESSION_DIR`
 * moves them either way): pi's JSONL with a `title` line first, then pi's header,
 * `{"type":"session","version":3,"id","timestamp","cwd","parentSession"?}`. A subagent's session
 * is a file in a folder named after its parent's (`<timestamp>_<id>/<Name>.jsonl`, then
 * `<Name>/<Name>.<Child>.jsonl` and so on down, as deep as `task.maxRecursionDepth` lets it go),
 * its header's `parentSession` the parent's file. */

import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { type CaptureAgent, type CaptureHost, expandTilde, type TranscriptInfo } from "@seshi/kit";
import {
  extensionInstaller,
  identifySession,
  locateSession,
  piHooks,
  redactPiToolCalls,
} from "./capture";
import { readHead } from "./head";

export const AGENT = "omp";

/** The lines omp writes above pi's header. */
const PREAMBLE = ["title"] as const;

/** The active profile, as omp picks it (`normalizeProfileName`): `OMP_PROFILE` when set (empty
 * is the default one), else `PI_PROFILE`. Empty, `default` or an unusable name is the default
 * profile (omp refuses to start with an unusable one). */
function profile(host: CaptureHost): string | undefined {
  const chosen = host.env.OMP_PROFILE !== undefined ? host.env.OMP_PROFILE : host.env.PI_PROFILE;
  const name = chosen?.trim();
  if (!name || name === "default") return undefined;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) && !name.endsWith(".") ? name : undefined;
}

/** omp's folder and its default agent folder, for the active profile. */
function ompRoots(host: CaptureHost): { root: string; named?: string; agent: string } {
  const base = join(host.home, host.env.PI_CONFIG_DIR || ".omp");
  const named = profile(host);
  if (named) {
    const root = join(base, "profiles", named);
    return { root, named, agent: join(root, "agent") };
  }
  return { root: base, agent: join(base, "agent") };
}

export function ompAgentDir(host: CaptureHost): string {
  const { named, agent } = ompRoots(host);
  // A named profile ignores `PI_CODING_AGENT_DIR`.
  const configured = named ? undefined : host.env.PI_CODING_AGENT_DIR;
  return configured ? expandTilde(configured, host.home) : agent;
}

/** omp's data folder under `XDG_DATA_HOME` (macOS and Linux), when it has moved there: for the
 * default profile `$XDG_DATA_HOME/omp` once that exists, for a named one
 * `$XDG_DATA_HOME/omp/profiles/<name>` once that does. Not when `PI_CODING_AGENT_DIR` moved the
 * agent folder elsewhere. */
function xdgDataDir(host: CaptureHost): string | undefined {
  if (host.platform !== "darwin" && host.platform !== "linux") return undefined;
  const data = host.env.XDG_DATA_HOME;
  if (!data) return undefined;
  const { named, agent } = ompRoots(host);
  if (ompAgentDir(host) !== agent) return undefined;
  const dir = named ? join(data, "omp", "profiles", named) : join(data, "omp");
  return existsSync(dir) ? dir : undefined;
}

/** Where omp keeps sessions: `PI_CODING_AGENT_SESSION_DIR`, else `sessions/` in its XDG data
 * folder or its agent folder. */
export function ompSessionsDir(host: CaptureHost): string {
  const configured = host.env.PI_CODING_AGENT_SESSION_DIR;
  if (configured) return expandTilde(configured, host.home);
  return join(xdgDataDir(host) ?? ompAgentDir(host), "sessions");
}

/** The session id in a top-level omp session filename, `<ISO-timestamp>_<id>.jsonl`. A named
 * subagent's file (`explore_code.jsonl`) has no timestamp prefix and returns undefined. */
function ompTopLevelId(file: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([\w-]+)\.jsonl$/.exec(basename(file))?.[1];
}

/** The session a parent file named in a header is: by the file's own header, which a subagent's
 * (`<Name>.jsonl`, a name that may hold `_`) needs, else by its name, `<timestamp>_<id>.jsonl`,
 * when a top-level parent file is gone. */
function parentOf(file: string): string | undefined {
  return identifySession(file, readHead(file), PREAMBLE)?.session_id ?? ompTopLevelId(file);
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

/** How deep below the sessions folder a session can be: its working directory's folder, then a
 * folder per generation of subagents. omp's `task.maxRecursionDepth` can lift the limit, so
 * this is a bound past any tree a person runs, not omp's; the walk stops where folders do. */
const DEEPEST = 64;
const DEPTHS = Array.from({ length: DEEPEST }, (_, i) => i + 1);

/** A session's file: by the id in its name (`<timestamp>_<id>.jsonl`), else, for a subagent's
 * (`<Name>.jsonl`) or one resumed by path (`current.jsonl`), by the id in its header. */
export function locateOmpSession(sessionId: string, host: CaptureHost): string | undefined {
  const root = ompSessionsDir(host);
  const named = locateSession(sessionId, root);
  if (named) return named;
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const walk = (dir: string, depth: number): string | undefined => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (identifySession(full, readHead(full), PREAMBLE)?.session_id === sessionId) return full;
      } else if (entry.isDirectory() && depth < DEEPEST) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(root, 1);
}

export const ompInstaller = extensionInstaller(AGENT, ompAgentDir);

export const OMP_CAPTURE: CaptureAgent = {
  name: AGENT,
  format: AGENT,
  encoding: "jsonl",
  chunkable: true,
  hooks: piHooks(AGENT, parentOf),
  sweep: [
    {
      root: "~/.omp/agent/sessions",
      resolve: ompSessionsDir,
      // A folder per working directory, and below a session's file, its subagents' sessions.
      depths: DEPTHS,
      match: (relative) => relative.endsWith(".jsonl"),
    },
  ],
  identify: identifyOmpSession,
  locate: locateOmpSession,
  installer: ompInstaller,
  redactToolCalls: redactPiToolCalls,
};
