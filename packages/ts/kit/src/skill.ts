import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CAPTURE_COMMAND, type InstallContext, type PlannedFile } from "./capture";
import { commandLine, plannedText, readTextFile, writeChangedFile } from "./files";

export const SKILL_MARKER =
  "<!-- written by seshi capture install; seshi capture uninstall removes it -->";

/** The skill's folder name before it was `session-capture`. seshi's own skill there is removed
 * by install and by uninstall (the folder too, when nothing else is in it); anyone else's is
 * left. */
const OLD_SKILL_NAME = "seshi";

/** The `session-capture` skill: turn Session Capture off or on for the session the agent is in,
 * say whether it is captured, or share it with the org (and unshare it). One text for every agent, since Cursor also reads Claude Code's
 * and the shared skill folders: the agent names itself with `--agent`. */
export function captureSkill(command: readonly string[]): string {
  const seshi = commandLine(command);
  const name = CAPTURE_COMMAND;
  return `---
name: ${name}
description: Turn Session Capture off or on for this session, show whether it is being captured, or share it with the team (or unshare it). Use when the user runs /${name} or $${name}, or asks to stop, pause, resume or check session capture or seshi, or to share or unshare this session.
---
${SKILL_MARKER}

# Session Capture

seshi uploads this session to the team's session store as it happens. The user controls it.
In each command, \`<agent>\` is the agent you are: \`claude-code\` in Claude Code, \`codex\` in
Codex, \`cursor\` in Grok Build's editor and CLI, \`grok\` in the grok CLI (where
\`GROK_SESSION_ID\` is set), \`copilot-cli\` in Copilot CLI, \`antigravity\` in Antigravity,
\`devin\` in Devin CLI, \`droid\` in Factory Droid. Grok Build is Cursor's new name, so its CLI
is the one once called Cursor CLI; the grok CLI is a separate program, xAI's \`grok\` command.

- Off: run \`${seshi} capture off --session --agent <agent>\`. Nothing more of this session is
  uploaded, and what was already uploaded is retracted from the session store.
- On: run \`${seshi} capture on --session --agent <agent>\`. The session is uploaded again from
  its start.
- Status, or no word after the command: run \`${seshi} capture status --session --agent <agent>\`
  and tell the user what it says.
- Share (or "share this session"): run \`${seshi} share --session --agent <agent>\`. Every
  member of the team may then read the session, and its subagents'.
- Unshare: run \`${seshi} unshare --session --agent <agent>\`. Only its owner (and admins) may
  read it again.

\`--session\` with no id means this session. seshi knows it in Claude Code and Droid
(\`SESHI_SESSION_ID\`, which their SessionStart hook sets), in Codex (\`CODEX_THREAD_ID\`), in Copilot
CLI (\`COPILOT_AGENT_SESSION_ID\`), in the grok CLI (\`GROK_SESSION_ID\`) and in Devin CLI
(\`DEVIN_TRACEPARENT\`, which its SessionStart hook records). Elsewhere it is the one session of that agent seen in the
current folder in the past day, so in a session that has not finished a turn yet seshi may not
know it: say so. When seshi answers that more than one ran
here, show the user the sessions it lists and ask which, then run the command again with
\`--session <id>\`.

In Codex, Grok Build's editor and CLI, Antigravity and Devin CLI, when the user's whole message is
\`$${name}\` with \`off\`, \`on\`, \`status\`, \`share\` or \`unshare\` after it (\`/${name} …\` in
Grok Build's editor and CLI, Antigravity and Devin CLI), seshi's own hook has already done it
before you see the message: do not run it again.
After off, on or status, run \`${seshi} capture status --session --agent <agent>\`, which only
reads, and confirm in one sentence. After share or unshare in Codex, Grok Build's editor and CLI
and Antigravity, run nothing: they show the user seshi's answer (shared, or why not), so say in one sentence that
seshi's hook took the request, without saying whether it worked. Devin CLI shows the user
nothing, so there run \`${seshi} capture status --session --agent devin\` and then
\`${seshi} sessions show devin/<id>\` with the id it names (both only read), and tell the user the
visibility it shows: \`org\` is shared, \`owner\` is not.

Share and unshare change the session in the session store, so they need the network. Until its
first turn has finished, seshi has not uploaded the session and says so: tell the user to ask
again after this turn. Off and on write seshi's state folder (\`~/.local/state/seshi\`, outside
the workspace). A sandbox blocks both. In a sandbox, run the command with escalated permissions,
saying it changes Session Capture for this session (or who may read it), and let the user
approve it. If that is refused, tell the user to type the command as a message of its own
(\`$${name} off\`, \`$${name} share\`, … in Codex; \`/${name} off\`, \`/${name} share\`, … in
Grok Build's editor and CLI), or to run it in a terminal.

Report the command's output to the user in one or two sentences. Do not run any other seshi
command unless the user asks for it.
`;
}

/** The skill's file in an agent's skills folder (`~/.claude/skills`, `~/.agents/skills`, …). */
export function skillFile(skillsDir: string): string {
  return join(skillsDir, CAPTURE_COMMAND, "SKILL.md");
}

const commandLinesSeen = new WeakMap<InstallContext, Map<string, string[]>>();

/** Commands that run seshi for this agent; without a recorded one, the skill seshi wrote names it.
 * Worked out once per context: an install's helpers all see the skill as it was before it ran. */
export function installedCommandLines(context: InstallContext, skillsDir: string): string[] {
  const seen = commandLinesSeen.get(context) ?? new Map<string, string[]>();
  commandLinesSeen.set(context, seen);
  const cached = seen.get(skillsDir);
  if (cached) return cached;
  const lines = readCommandLines(context, skillsDir);
  seen.set(skillsDir, lines);
  return lines;
}

function readCommandLines(context: InstallContext, skillsDir: string): string[] {
  const lines = [commandLine(context.command), ...(context.legacyPrograms ?? [])];
  if (context.recorded) lines.push(commandLine(context.recorded));
  else {
    try {
      const skill = readTextFile(skillFile(skillsDir));
      const previous = skill?.includes(SKILL_MARKER)
        ? /^- Off: run `(.+) capture off --session --agent <agent>`/m.exec(skill)?.[1]
        : undefined;
      if (previous) lines.push(previous);
    } catch {
      // The skill is optional.
    }
  }
  return [...new Set(lines)];
}

function oldSkillFile(skillsDir: string): string {
  return join(skillsDir, OLD_SKILL_NAME, "SKILL.md");
}

function lstatOrNone(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** The link the skill at `path` is reached through, if any: its folder or its file (a junction,
 * on Windows). A link reaches a skill kept elsewhere, perhaps shared, so seshi never writes
 * through it, and removes only the link, never what it reaches. The folder is looked at first, so
 * a folder that links to itself is never followed (ELOOP). */
function linkOf(path: string): string | undefined {
  const folder = dirname(path);
  if (lstatOrNone(folder)?.isSymbolicLink()) return folder;
  return lstatOrNone(path)?.isSymbolicLink() ? path : undefined;
}

/** Why install leaves the skill at `path` as it is, if it does: it is someone else's, or a link. */
function blockedSkill(path: string, verb: "was" | "is"): string | undefined {
  if (linkOf(path) !== undefined) {
    return `${path} is a link or in a linked folder, so it ${verb} left as it is`;
  }
  const existing = readTextFile(path);
  return existing !== undefined && !existing.includes(SKILL_MARKER)
    ? `${path} is someone else's skill, so it ${verb} left as it is`
    : undefined;
}

function unwritableNote(skillsDir: string, error: unknown, verb: "was" | "is"): string {
  return `${skillsDir} cannot be written (${notWritable(error)}), so the ${CAPTURE_COMMAND} skill ${verb} not added there; capture works without it`;
}

/** Write the skill into `skillsDir` unless someone else's skill (or a link) is there, and remove
 * seshi's own skill under its old name.
 *
 * A skills folder seshi cannot read or write (a read-only mount, such as the shared skills store
 * Docker Sandboxes mounts at `~/.claude/skills`) only costs the skill: the hooks, written before
 * this, capture without it, so the install goes on and says so in a note. */
export function installSkill(
  skillsDir: string,
  command: readonly string[],
): { changed: string[]; notes: string[] } {
  const path = skillFile(skillsDir);
  let changed: string[];
  try {
    const blocked = blockedSkill(path, "was");
    if (blocked !== undefined) return { changed: [], notes: [blocked] };
    changed = writeChangedFile(path, captureSkill(command)) ? [path] : [];
  } catch (error) {
    return { changed: [], notes: [unwritableNote(skillsDir, error, "was")] };
  }
  const old = oldSkillFile(skillsDir);
  try {
    const removed = removeOne(old);
    return {
      changed,
      notes: [
        ...removed.changed.map((p) => `removed ${p}, the skill's old name`),
        ...removed.notes,
      ],
    };
  } catch (error) {
    return {
      changed,
      notes: [`${old}, the skill's old name, cannot be removed (${notWritable(error)})`],
    };
  }
}

/** Throw `EROFS`/`EACCES`/`EPERM` (without writing) when the nearest existing folder that would
 * receive a write at `dir` cannot be written to. */
function assertWritableDir(dir: string): void {
  let current = dir;
  for (;;) {
    try {
      lstatSync(current);
      accessSync(current, constants.W_OK);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current) return;
        current = parent;
        continue;
      }
      throw error;
    }
  }
}

/** What `installSkill` would write and remove, without writing. A skills folder seshi cannot read
 * or write plans nothing, with the note install would leave. */
export function planSkill(
  skillsDir: string,
  command: readonly string[],
): { files: PlannedFile[]; notes: string[] } {
  const path = skillFile(skillsDir);
  let file: PlannedFile;
  try {
    const blocked = blockedSkill(path, "is");
    if (blocked !== undefined) return { files: [], notes: [blocked] };
    file = plannedText(path, captureSkill(command), `the /${CAPTURE_COMMAND} skill`);
    if (file.action !== "unchanged") assertWritableDir(dirname(path));
  } catch (error) {
    return { files: [], notes: [unwritableNote(skillsDir, error, "is")] };
  }
  const old = oldSkillFile(skillsDir);
  try {
    if (!isOurSkill(old)) return { files: [file], notes: [] };
    const removeIn = linkOf(old) === dirname(old) ? skillsDir : dirname(old);
    accessSync(removeIn, constants.W_OK);
    return {
      files: [
        file,
        { path: old, action: "remove" as const, summary: "seshi's skill under its old name" },
      ],
      notes: [],
    };
  } catch (error) {
    return {
      files: [file],
      notes: [`${old}, the skill's old name, cannot be removed (${notWritable(error)})`],
    };
  }
}

/** Remove the skill from `skillsDir`, under its name and its old one, where the skill there is
 * seshi's. A folder seshi cannot change (a read-only mount) keeps the skill, with a note: the
 * uninstall goes on. */
export function removeSkill(skillsDir: string): { changed: string[]; notes: string[] } {
  const changed: string[] = [];
  const notes: string[] = [];
  const left = (path: string, error: unknown) =>
    notes.push(
      `${dirname(path)} cannot be changed (${notWritable(error)}), so seshi's skill there, if any, was left`,
    );
  // Check both names before removing either: an error that is not a read-only folder's (ENOTDIR
  // where a file has the old name) stops the uninstall with both in place.
  const ours = [skillFile(skillsDir), oldSkillFile(skillsDir)].filter((path) => {
    try {
      return isOurSkill(path);
    } catch (error) {
      left(path, error);
      return false;
    }
  });
  for (const path of ours) {
    try {
      const removed = removeOne(path);
      changed.push(...removed.changed);
      notes.push(...removed.notes);
    } catch (error) {
      left(path, error);
    }
  }
  return { changed, notes };
}

/** The skill's entry in an installer's status. A skills folder seshi cannot read leaves it
 * unknown, with a note, so the status of the hooks still shows. */
export function skillStatus(skillsDir: string): {
  file: { path: string; present: boolean; ours: boolean };
  notes: string[];
} {
  const path = skillFile(skillsDir);
  try {
    return { file: { path, present: existsSync(path), ours: isOurSkill(path) }, notes: [] };
  } catch (error) {
    return {
      file: { path, present: false, ours: false },
      notes: [
        `${skillsDir} cannot be read (${notWritable(error)}), so whether the ${CAPTURE_COMMAND} skill is there is not known`,
      ],
    };
  }
}

/** The code of a file system error that means the folder cannot be read or written (EROFS,
 * EACCES, EPERM); any other error is a real fault, and is thrown again. */
function notWritable(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EROFS" || code === "EACCES" || code === "EPERM") return code;
  throw error;
}

/** Remove the skill at `path` when it is seshi's, and its folder once nothing else is in it: a
 * file someone keeps beside it stays. A folder that is a link goes as a link: what it points to
 * stays. */
function removeOne(path: string): { changed: string[]; notes: string[] } {
  if (!isOurSkill(path)) return { changed: [], notes: [] };
  const folder = dirname(path);
  if (linkOf(path) === folder) {
    // On Windows a linked folder (junction or directory symlink) is removed with rmdir, not unlink.
    if (process.platform === "win32") rmdirSync(folder);
    else unlinkSync(folder);
    return { changed: [path], notes: [] };
  }
  // The file first: a folder that cannot be changed then fails with why (EROFS, EACCES), where
  // removing the folder whole fails only with ENOTEMPTY.
  unlinkSync(path);
  try {
    rmdirSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") {
      return { changed: [path], notes: [] };
    }
    return {
      changed: [path],
      notes: [
        `${folder} cannot be removed (${notWritable(error)}), so it was left, without the skill`,
      ],
    };
  }
  return { changed: [path], notes: [] };
}

/** Whether the skill at `path` is seshi's: its text, read through any link, has seshi's marker. A
 * link that loops, or that reaches a file where a folder should be, holds no skill. */
export function isOurSkill(path: string): boolean {
  try {
    return readTextFile(path)?.includes(SKILL_MARKER) ?? false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === "ELOOP" || code === "ENOTDIR") && linkOf(path) !== undefined) return false;
    throw err;
  }
}
