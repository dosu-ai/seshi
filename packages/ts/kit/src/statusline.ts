import { lstatSync } from "node:fs";
import { commandLine, isSeshiStatusline, readTextFile } from "./files";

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

/** Point `settings.statusLine` at seshi's, keeping one someone else set up to run first. Writes
 * nothing: returns what to write to `target.chain` when someone else's status line is to be kept
 * there, and its notes. */
export function attachStatusLine(
  settings: Record<string, unknown>,
  command: readonly string[],
  target: StatusLineTarget,
): { chain?: Record<string, unknown>; notes: string[] } {
  const status = settings.statusLine as { command?: unknown; padding?: unknown } | undefined;
  const own = commandLine(command);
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
  if (isSeshiStatusline(status.command, own)) {
    settings.statusLine = { ...status, command: ours(savedStatusLine(target.chain) !== undefined) };
    return { notes: [] };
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

/** Take seshi's status line out of `settings`, putting back one it chained. Changes nothing on
 * disk: returns whether the settings changed, and the files for the caller to remove when it
 * writes them. A saved status line that is not a file throws here, before anything changed.
 * `command` is the one install ran seshi by, so a status line it wrote is known by it too. */
export function detachStatusLine(
  settings: Record<string, unknown>,
  target: StatusLineTarget,
  command: readonly string[],
): { touched: boolean; remove: string[] } {
  const status = settings.statusLine as { command?: unknown } | undefined;
  if (!status || !isSeshiStatusline(status.command, commandLine(command))) {
    return { touched: false, remove: [] };
  }
  const kind = fileKind(target.chain);
  if (kind === "other") {
    throw new Error(`${target.chain} is not a file; move it aside, then run again`);
  }
  const saved = savedStatusLine(target.chain);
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
): string[] {
  const status = settings.statusLine as { command?: unknown } | undefined;
  if (status && !isSeshiStatusline(status.command, commandLine(command))) {
    return [
      `${target.label}'s status line is someone else's: run seshi capture install ${installAgent} to show Session Capture after it`,
    ];
  }
  return savedStatusLine(target.chain) ? [chainedNote(target)] : [];
}
