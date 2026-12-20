/**
 * An agent can run two copies of seshi's hook for one event, a plugin's and install's, each with
 * the same payload at about the same moment. The first call captures and answers; the agent shows
 * what each prints, so the other does neither.
 */
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { CapturePaths } from "./paths";

/** A call this soon after the same one is its copy. A transcript that grew in between makes the
 * agent's next event a different call, so this matters only for payloads that name none. */
const COPY_MS = 2_000;
/** Claims older than this are removed when a call finishes: well past `COPY_MS`. */
const KEEP_MS = 60_000;

export interface HookClaim {
  /** The same call ran moments ago from another copy of seshi's hooks. */
  copy: boolean;
  /** Mark the call finished: a copy that comes right after it still counts as one. */
  done(): void;
}

const mtime = (path: string): number | undefined => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

/** What a payload's transcript looked like, so a turn that added to it is a new call. */
function transcriptState(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const p = payload as Record<string, unknown>;
  const path = p.transcript_path ?? p.transcriptPath;
  if (typeof path !== "string" || path === "") return "";
  try {
    const s = statSync(path);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return "";
  }
}

/** Claim this call, or find it is a copy of one that just ran. A claim that cannot be made (an
 * unwritable folder, say) leaves the call to run as it would without one. */
export function claimHook(
  paths: CapturePaths,
  agent: string,
  event: string,
  text: string,
  payload: unknown,
  now: () => number = Date.now,
): HookClaim {
  try {
    return claim(paths, agent, event, text, payload, now);
  } catch {
    return { copy: false, done: () => {} };
  }
}

function claim(
  paths: CapturePaths,
  agent: string,
  event: string,
  text: string,
  payload: unknown,
  now: () => number,
): HookClaim {
  const dir = join(paths.dir, "hook-calls");
  const key = createHash("sha256")
    .update(`${agent}\n${event}\n${transcriptState(payload)}\n${text}`)
    .digest("hex")
    .slice(0, 32);
  const file = join(dir, key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const touch = () => {
    const at = new Date(now());
    try {
      utimesSync(file, at, at);
    } catch {
      closeSync(openSync(file, "a", 0o600));
    }
  };
  const done = () => {
    try {
      touch();
      const at = now();
      for (const name of readdirSync(dir)) {
        const changed = mtime(join(dir, name));
        if (changed !== undefined && at - changed > KEEP_MS)
          rmSync(join(dir, name), { force: true });
      }
    } catch {
      // Tidying up only: the call already ran.
    }
  };
  try {
    closeSync(openSync(file, "wx", 0o600));
    return { copy: false, done };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const at = mtime(file);
  if (at !== undefined && now() - at <= COPY_MS) return { copy: true, done: () => {} };
  touch();
  return { copy: false, done };
}
