import { lstatSync } from "node:fs";
import type { InstallContext } from "./capture";
import { commandLine, isSeshiStatusline, readTextFile, seshiHookPrograms } from "./files";

/** Where an agent's status line setting lives (`settings.statusLine`), and where install keeps a
 * status line someone else set up, which seshi's runs first (`seshi statusline --chain <file>`);
 * uninstall puts it back. Claude Code and the Cursor CLI read the same shape. */
export interface StatusLineTarget {
  /** The agent's name, for the notes. */
  label: string;
  /** The file holding the status line seshi's replaced. */
  chain: string;
  /** Words after `statusline`, such as `--agent cursor`. */
  args: readonly string[];
  /** The shell the agent runs a status line in on Windows, when not Git Bash (Claude Code's):
   * seshi runs the one it keeps there the same way. */
  windowsShell?: "cmd";
}

export function savedStatusLine(file: string): Record<string, unknown> | undefined {
  try {
    const saved = (JSON.parse(readTextFile(file) ?? "") as { statusLine?: unknown }).statusLine;
    return typeof saved === "object" && saved !== null && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function chainedNote(target: StatusLineTarget): string {
  return `${target.label} already had a status line: seshi's now shows after it (yours is kept in ${target.chain}, and seshi capture uninstall puts it back)`;
}

/** What to say when the status line kept in `target.chain` is seshi's own. */
export function lostNote(target: StatusLineTarget): string {
  return `the status line seshi kept for you in ${target.chain} is seshi's own, saved there by an earlier seshi run through another command, so ${target.label}'s status line from before is gone: set it again in ${target.label}, then run seshi capture install to show Session Capture after it`;
}

/** The command lines other than `context.command`'s that seshi's entries may start with: the
 * command an earlier install recorded, and those seshi's hooks among `hooks` run it by. */
export function formerLines(
  context: InstallContext,
  hooks: readonly unknown[],
  agent: string,
): string[] {
  const own = commandLine(context.command);
  const lines = [
    ...(context.recorded ? [commandLine(context.recorded)] : []),
    ...seshiHookPrograms(hooks, agent),
  ];
  return [...new Set(lines)].filter((line) => line !== own);
}

/** Whether `line` is seshi's status line: it starts with one of `lines`, or it chains the file
 * seshi keeps someone's status line in. */
function seshis(line: unknown, lines: readonly string[], target: StatusLineTarget): boolean {
  if (isSeshiStatusline(line, lines)) return true;
  return typeof line === "string" && line.endsWith(` --chain ${commandLine([target.chain])}`);
}

/** The status line kept in `target.chain`, unless it is seshi's own: an earlier seshi, run through
 * a wrapper, took its own line for someone's and kept it there, where it then ran itself. */
function keptLine(target: StatusLineTarget, lines: readonly string[]) {
  const saved = savedStatusLine(target.chain);
  return saved && !seshis(saved.command, lines, target) ? saved : undefined;
}

/** Point `settings.statusLine` at seshi's, keeping one someone else set up to run first. Writes
 * nothing: returns what to write to `target.chain` when someone else's status line is to be kept
 * there, and its notes. `also`: other command lines seshi's own line may start with
 * (`formerLines`). */
export function attachStatusLine(
  settings: Record<string, unknown>,
  command: readonly string[],
  target: StatusLineTarget,
  also: readonly string[] = [],
): { chain?: Record<string, unknown>; notes: string[] } {
  const status = settings.statusLine as { command?: unknown; padding?: unknown } | undefined;
  const lines = [commandLine(command), ...also];
  const ours = (chained: boolean) =>
    commandLine([
      ...command,
      "statusline",
      ...target.args,
      ...(chained ? ["--chain", target.chain] : []),
    ]);
  if (status === undefined) {
    settings.statusLine = { type: "command", command: ours(false), padding: 0 };
    return { notes: [] };
  }
  if (seshis(status.command, lines, target)) {
    // Its other settings (padding, `refreshInterval`) stay as they are.
    const kept = keptLine(target, lines);
    settings.statusLine = { ...status, command: ours(kept !== undefined) };
    const lost = !kept && savedStatusLine(target.chain) !== undefined;
    return { notes: lost ? [lostNote(target)] : [] };
  }
  // Its other settings (Copilot's and Claude Code's `refreshInterval`) carry over to seshi's.
  settings.statusLine = {
    ...status,
    type: "command",
    command: ours(true),
    padding: typeof status.padding === "number" ? status.padding : 0,
  };
  return {
    chain: {
      statusLine: status,
      ...(target.windowsShell ? { windowsShell: target.windowsShell } : {}),
    },
    notes: [chainedNote(target)],
  };
}

/** Take seshi's status line out of `settings`, putting back one it chained (never one of seshi's
 * own). Changes nothing on disk: returns whether the settings changed, and the files for the
 * caller to remove when it writes them. A saved status line that is not a file throws here,
 * before anything changed. `command` and `also` as `attachStatusLine` takes them. */
export function detachStatusLine(
  settings: Record<string, unknown>,
  target: StatusLineTarget,
  command: readonly string[],
  also: readonly string[] = [],
): { touched: boolean; remove: string[] } {
  const status = settings.statusLine as { command?: unknown } | undefined;
  const lines = [commandLine(command), ...also];
  if (!status || !seshis(status.command, lines, target)) {
    return { touched: false, remove: [] };
  }
  const kind = fileKind(target.chain);
  if (kind === "other") {
    throw new Error(`${target.chain} is not a file; move it aside, then run again`);
  }
  const saved = keptLine(target, lines);
  if (saved) settings.statusLine = saved;
  else delete settings.statusLine;
  return { touched: true, remove: kind === "file" ? [target.chain] : [] };
}

/** A symlink counts as a file (a dotfiles manager may link it): it is read through, and removing
 * it removes only the link. */
function fileKind(path: string): "file" | "missing" | "other" {
  try {
    const stat = lstatSync(path);
    return stat.isFile() || stat.isSymbolicLink() ? "file" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

/** What `status` says about the status line. */
export function statusLineNotes(
  settings: Record<string, unknown>,
  target: StatusLineTarget,
  installAgent: string,
  command: readonly string[],
  also: readonly string[] = [],
): string[] {
  const status = settings.statusLine as { command?: unknown } | undefined;
  const lines = [commandLine(command), ...also];
  if (status && !seshis(status.command, lines, target)) {
    return [
      `${target.label}'s status line is someone else's: run seshi capture install ${installAgent} to show Session Capture after it`,
    ];
  }
  const saved = savedStatusLine(target.chain);
  if (!saved) return [];
  return [keptLine(target, lines) ? chainedNote(target) : lostNote(target)];
}
