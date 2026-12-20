import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { expandTilde } from "@seshi/kit";
import { type CaptureState, type SessionState, sessionKey } from "./state";

/** A subagent can contain a prompt or output from any ancestor. A missing
 * parent or a cycle is not sufficient evidence of a scoped conversation. */
export function admitsHistory(
  state: CaptureState,
  session: SessionState,
  admits: (member: SessionState) => boolean,
): boolean {
  return historyGap(state, session, admits) === undefined;
}

/** Why `admitsHistory` leaves `session` out: `admits` refused `member` (it or a parent), or
 * `member`'s parent is not known (a stand-in root, not in the state, or a loop). */
export function historyGap(
  state: CaptureState,
  session: SessionState,
  admits: (member: SessionState) => boolean,
): { member: SessionState; refused: boolean } | undefined {
  const seen = new Set<string>();
  for (let member = session; ; ) {
    if (!admits(member)) return { member, refused: true };
    if (member.parent_stand_in) return { member, refused: false };
    if (!member.parent_session_id) return undefined;
    seen.add(member.session_id);
    const parent = state.sessions[sessionKey(session.agent, member.parent_session_id)];
    if (!parent || seen.has(parent.session_id)) return { member, refused: false };
    member = parent;
  }
}

/** Whether a folder the state records for `session`, or for a parent it records up to a stand-in
 * root, is outside `folders`. Reading their logs only adds folders to those, so this settles that
 * `admitsHistory` leaves it out without reading them. */
export function recordedOutside(
  state: CaptureState,
  session: SessionState,
  folders: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const named = (s: SessionState) => !!s.cwd || !!s.folders?.some(Boolean);
  const gap = historyGap(state, session, (s) => !named(s) || isIn(s, folders, platform));
  return gap?.refused === true;
}

/** Bun may trim a trailing literal backslash even in realpath on POSIX. */
export function ambiguousRoot(folder: string): boolean {
  return (
    folder === "" ||
    (process.platform !== "win32" && folder.split("/").some((part) => part.endsWith("\\")))
  );
}

/** `--in`'s folder, absolute, and its real path when a symbolic link leads to it. */
export function foldersOf(folder: string, home: string): string[] {
  if (ambiguousRoot(folder)) return [];
  const absolute = resolve(expandTilde(folder, home));
  if (ambiguousRoot(absolute)) return [];
  const real = realOf(absolute);
  if (real === undefined || ambiguousRoot(real)) return [];
  return real !== absolute ? [absolute, real] : [absolute];
}

/** A folder's real path: its nearest parent that is there, resolved, then the rest of it, so a
 * folder that is gone still resolves through a link above it. Undefined below a broken link, a
 * loop or a folder that can't be read: where it led can't be told for sure. */
function realOf(folder: string): string | undefined {
  const rest: string[] = [];
  for (let at = folder; ; at = dirname(at)) {
    try {
      const resolved = realpathSync(at);
      if (resolved !== at) {
        // Never add an alias for a different filesystem object.
        const source = statSync(at);
        const target = statSync(resolved);
        if (source.dev !== target.dev || source.ino !== target.ino) return undefined;
      }
      return join(resolved, ...rest);
    } catch (error) {
      const gone = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!gone || isLink(at) || dirname(at) === at) return undefined;
      rest.unshift(basename(at));
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether a path has a `..` after a folder name: where that leads depends on whether the folder
 * is a link, which the path's text can't tell. A leading `..` climbs from a real folder. */
export function climbsAfterName(path: string, platform: NodeJS.Platform): boolean {
  const parts = path.split(platform === "win32" ? /[\\/]/ : "/");
  const named = parts.findIndex((p) => p !== "" && p !== "." && p !== "..");
  return named >= 0 && parts.slice(named).includes("..");
}

/** Whether every folder the session was in (its folder, each it moved through, each workspace it
 * mounted) is in `folders`, by its path and by where its links lead: a link in `/repo` to a folder
 * elsewhere isn't `/repo`'s. None with a `..` after a name, or below a broken link, is. */
export function isIn(
  session: { cwd?: string; folders?: string[] },
  folders: readonly string[],
  platform: NodeJS.Platform,
  real: (folder: string) => string | undefined = realOf,
): boolean {
  const paths = platform === "win32" ? win32 : posix;
  const inside = (f: string) =>
    folders.some((base) => {
      const relative = paths.relative(base, f);
      return (
        !paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${paths.sep}`)
      );
    });
  const own = [session.cwd, ...(session.folders ?? [])].filter((f): f is string => !!f);
  return (
    own.length > 0 &&
    own.every((f) => {
      // Only the command-line root is relative to this process. A transcript
      // without an absolute folder cannot establish where the session ran.
      if (!paths.isAbsolute(f) || climbsAfterName(f, platform)) return false;
      if (
        platform === "win32" &&
        !paths.parse(f).root.includes(":") &&
        !paths.normalize(f).startsWith("\\\\")
      )
        return false;
      const path = paths.normalize(f);
      const resolved = real(path);
      return inside(path) && resolved !== undefined && inside(resolved);
    })
  );
}
