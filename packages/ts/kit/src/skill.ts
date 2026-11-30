import { existsSync, lstatSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { CAPTURE_COMMAND } from "./capture";
import { commandLine, readTextFile, writeFileAtomic } from "./files";

export const SKILL_MARKER =
  "<!-- written by seshi capture install; seshi capture uninstall removes it -->";

/** The skill's folder name before it was `session-capture`. seshi's own skill there is removed
 * by install and by uninstall; anyone else's is left. */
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
Codex, \`cursor\` in Cursor.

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

\`--session\` with no id means this session. seshi knows it in Claude Code (\`SESHI_SESSION_ID\`,
which its SessionStart hook sets) and in Codex (\`CODEX_THREAD_ID\`). Elsewhere it is the one
session of that agent seen in the current folder in the past day, so in a session that has not
finished a turn yet seshi may not know it: say so. When seshi answers that more than one ran
here, show the user the sessions it lists and ask which, then run the command again with
\`--session <id>\`.

In Codex and Cursor, when the user's whole message is \`$${name}\` with \`off\`, \`on\`,
\`status\`, \`share\` or \`unshare\` after it (\`/${name} …\` in Cursor), seshi's own hook has
already done it before you see the message, and shown the user the result: do not run it again.
After off, on or status, run \`${seshi} capture status --session --agent <agent>\`, which only
reads, and confirm in one sentence; after share or unshare, run nothing: the user has seshi's
answer (shared, or why not), so say in one sentence that seshi's hook took the request, without
saying whether it worked.

Share and unshare change the session in the session store, so they need the network. Until its
first turn has finished, seshi has not uploaded the session and says so: tell the user to ask
again after this turn. Off and on write seshi's state folder (\`~/.local/state/seshi\`, outside
the workspace). A sandbox blocks both. In a sandbox, run the command with escalated permissions,
saying it changes Session Capture for this session (or who may read it), and let the user
approve it. If that is refused, tell the user to type the command as a message of its own
(\`$${name} off\`, \`$${name} share\`, … in Codex; \`/${name} off\`, \`/${name} share\`, … in
Cursor), or to run it in a terminal.

Report the command's output to the user in one or two sentences. Do not run any other seshi
command unless the user asks for it.
`;
}

/** The skill's file in an agent's skills folder (`~/.claude/skills`, `~/.agents/skills`, …). */
export function skillFile(skillsDir: string): string {
  return join(skillsDir, CAPTURE_COMMAND, "SKILL.md");
}

/** Write the skill into `skillsDir` unless someone else's skill is there, and remove seshi's own
 * skill under its old name.
 *
 * A skills folder seshi cannot read or write (a read-only mount, such as the shared skills store
 * Docker Sandboxes mounts at `~/.claude/skills`) only costs the skill: the hooks, written before
 * this, capture without it, so the install goes on and says so in a note. */
export function installSkill(
  skillsDir: string,
  command: readonly string[],
): { changed: string[]; notes: string[] } {
  const path = skillFile(skillsDir);
  try {
    const existing = readTextFile(path);
    if (existing !== undefined && !existing.includes(SKILL_MARKER)) {
      return { changed: [], notes: [`${path} is someone else's skill, so it was left as it is`] };
    }
    writeFileAtomic(path, captureSkill(command));
  } catch (error) {
    return {
      changed: [],
      notes: [
        `${skillsDir} cannot be written (${notWritable(error)}), so the ${CAPTURE_COMMAND} skill was not added there; capture works without it`,
      ],
    };
  }
  const old = join(skillsDir, OLD_SKILL_NAME, "SKILL.md");
  try {
    const removed = removeOne(old);
    return {
      changed: [path],
      notes: [
        ...removed.changed.map((p) => `removed ${p}, the skill's old name`),
        ...removed.notes,
      ],
    };
  } catch (error) {
    return {
      changed: [path],
      notes: [`${old}, the skill's old name, cannot be removed (${notWritable(error)})`],
    };
  }
}

/** Remove the skill's folder from `skillsDir`, under its name and its old one, where the skill
 * there is seshi's. A folder seshi cannot change (a read-only mount) keeps the skill, with a note:
 * the uninstall goes on. */
export function removeSkill(skillsDir: string): { changed: string[]; notes: string[] } {
  const changed: string[] = [];
  const notes: string[] = [];
  const left = (path: string, error: unknown) =>
    notes.push(
      `${dirname(path)} cannot be changed (${notWritable(error)}), so seshi's skill there, if any, was left`,
    );
  // Check both names before removing either: an error that is not a read-only folder's (ENOTDIR
  // where a file has the old name) stops the uninstall with both in place.
  const ours = [skillFile(skillsDir), join(skillsDir, OLD_SKILL_NAME, "SKILL.md")].filter(
    (path) => {
      try {
        return isOurSkill(path);
      } catch (error) {
        left(path, error);
        return false;
      }
    },
  );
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

/** Remove the folder of the skill at `path` when the skill there is seshi's. A folder that is a
 * link to another goes as a link: what it points to stays. */
function removeOne(path: string): { changed: string[]; notes: string[] } {
  if (!isOurSkill(path)) return { changed: [], notes: [] };
  const folder = dirname(path);
  if (lstatSync(folder).isSymbolicLink()) {
    unlinkSync(folder);
    return { changed: [path], notes: [] };
  }
  // The file first: a folder that cannot be changed then fails with why (EROFS, EACCES), where
  // removing the folder whole fails only with ENOTEMPTY.
  unlinkSync(path);
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    return {
      changed: [path],
      notes: [
        `${folder} cannot be removed (${notWritable(error)}), so it was left, without the skill`,
      ],
    };
  }
  return { changed: [path], notes: [] };
}

export function isOurSkill(path: string): boolean {
  return readTextFile(path)?.includes(SKILL_MARKER) ?? false;
}
