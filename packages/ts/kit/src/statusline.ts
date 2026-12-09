import { lstatSync } from "node:fs";
import {
  commandLine,
  commandWords,
  isSeshiCommand,
  isSeshiStatusline,
  normalCommandLine,
  readTextFile,
} from "./files";
import { installedSkillProgram } from "./skill";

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

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Wrappers with every event that another seshi setting names (`corroborated`); for installs from
 * before the command was recorded, also programs in seshi's form nothing places. For a recorded
 * install, an unknown hook may replace ours when its event has no known hook. */
export function legacyHookPrograms(
  agent: string,
  hooks: readonly (readonly [string, readonly unknown[]])[],
  corroborated: (program: string) => boolean,
  known: readonly string[],
  skillsDir?: string,
): {
  programs: string[];
  unresolved: string[];
  possibleReplacements: string[];
  replacedProgram?: string;
  defaultHooks?: "separate" | "duplicates";
  hasHookEntries: boolean;
} {
  const events = new Map<string, Set<string>>();
  for (const [event, entries] of hooks) {
    const form = new RegExp(
      `^(.+?)[ \\t]+hook[ \\t]+${escaped(agent)}[ \\t]+${escaped(event)}[ \\t]*$`,
    );
    for (const entry of entries) {
      const program = typeof entry === "string" ? form.exec(entry)?.[1] : undefined;
      if (!program) continue;
      const seen = events.get(program) ?? new Set<string>();
      seen.add(event);
      events.set(program, seen);
    }
  }
  const ownEvents = new Set<string>();
  const candidates = [...events].filter(([program, seen]) => {
    if (!isSeshiCommand(program, known)) return true;
    for (const event of seen) ownEvents.add(event);
    return false;
  });
  const possibleReplacements = candidates
    .filter(([, seen]) => [...seen].some((event) => !ownEvents.has(event)))
    .map(([program]) => program);
  const recovered = candidates
    .filter(([program, seen]) => seen.size === hooks.length && corroborated(program))
    .map(([program]) => program);
  const recognized = recovered.length > 0 || candidates.length < events.size;
  const ambiguous = candidates
    .filter(
      ([program, seen]) =>
        !recovered.includes(program) &&
        (!recognized || seen.size === hooks.length || corroborated(program)),
    )
    .map(([program]) => program);
  // A corroborated launcher alongside known hooks can belong to a separate profile.
  const replacedProgram = ownEvents.size === 0 && recovered.length === 1 ? recovered[0] : undefined;
  const standard = [...events].filter(([p]) => isSeshiCommand(p, []));
  const skill = skillsDir && installedSkillProgram(skillsDir);
  const named = (p: string) => corroborated(p) || (skill && isSeshiCommand(skill, [p]));
  let defaultHooks: "separate" | "duplicates" | undefined;
  const defaultEvents = new Set(standard.flatMap(([, seen]) => [...seen]));
  const defaultNamed = standard.some(([p]) => named(p));
  if (defaultEvents.size > 0 && defaultEvents.size === hooks.length && defaultNamed) {
    defaultHooks = "separate";
  } else if (
    standard.length &&
    [...events].some(
      ([p, seen]) =>
        !isSeshiCommand(p, []) &&
        isSeshiCommand(p, known) &&
        seen.size === hooks.length &&
        named(p),
    ) &&
    !defaultNamed
  ) {
    // An older plain reinstall could append default hooks beside a complete, corroborated wrapper.
    defaultHooks = "duplicates";
  }
  return {
    programs: recovered,
    unresolved: ambiguous,
    possibleReplacements,
    replacedProgram,
    defaultHooks,
    hasHookEntries: events.size > 0,
  };
}

/** Whether the status line, or the saved one, is exactly what seshi writes for a program. */
export function legacyStatusLine(
  settings: Record<string, unknown>,
  target: StatusLineTarget,
): (program: string) => boolean {
  const current = (settings.statusLine as { command?: unknown } | undefined)?.command;
  const saved = savedStatusLine(target.chain)?.command;
  const plain = commandLine(["statusline", ...target.args]);
  const chained = `${plain} --chain ${commandLine([target.chain])}`;
  return (program) =>
    [current, saved].some((line) => {
      if (typeof line !== "string") return false;
      const match = /^(.+?)[ \t]+(statusline(?:[ \t]+.*)?)$/.exec(line);
      if (!match?.[1] || !match[2] || !isSeshiCommand(match[1], [program])) return false;
      const args = normalCommandLine(match[2]);
      return args === plain || args === chained;
    });
}

function sharedChainNote(target: StatusLineTarget): string {
  return `${target.label}'s other status line uses ${target.chain}; its command and backup are kept in place`;
}

/** What to say when the status line kept in `target.chain` is seshi's own. */
export function lostNote(target: StatusLineTarget): string {
  return `the status line seshi kept for you in ${target.chain} is seshi's own, saved there by an earlier seshi run through another command, so ${target.label}'s status line from before is gone: set it again in ${target.label}, then run seshi capture install to show Session Capture after it`;
}

/** Whether `line` chains `target.chain`, however the path is quoted. */
export function usesStatusLineChain(line: unknown, target: StatusLineTarget): boolean {
  if (typeof line !== "string") return false;
  const words = commandWords(line);
  const run = words.indexOf("statusline");
  const at = run === -1 ? -1 : words.indexOf("--chain", run + 1);
  const file = at === -1 ? undefined : words[at + 1];
  return file !== undefined && commandLine([file]) === commandLine([target.chain]);
}

/** The saved line, unless it is seshi's own (an older seshi run through a wrapper saved itself). */
function keptLine(target: StatusLineTarget, lines: readonly string[]) {
  const saved = savedStatusLine(target.chain);
  // A backup that chains itself cannot be restored, even through an unknown launcher.
  return saved &&
    !isSeshiStatusline(saved.command, lines) &&
    !usesStatusLineChain(saved.command, target)
    ? saved
    : undefined;
}

/** Point `settings.statusLine` at seshi's, chaining someone else's. Writes nothing: returns what
 * to save in `target.chain`, and notes. `also`: other commands seshi's line may start with. */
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
  if (isSeshiStatusline(status.command, lines)) {
    // Its other settings (padding, `refreshInterval`) stay as they are.
    const chained = usesStatusLineChain(status.command, target);
    const kept = chained ? keptLine(target, lines) : undefined;
    settings.statusLine = { ...status, command: ours(kept !== undefined) };
    const lost = chained && !kept && savedStatusLine(target.chain) !== undefined;
    return { notes: lost ? [lostNote(target)] : [] };
  }
  if (usesStatusLineChain(status.command, target)) {
    return { notes: [sharedChainNote(target)] };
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

/** Take seshi's status line out of `settings`, restoring the line it chained. Writes nothing:
 * returns whether `settings` changed and the files to remove; throws if the saved line isn't a
 * file. */
export function detachStatusLine(
  settings: Record<string, unknown>,
  target: StatusLineTarget,
  command: readonly string[],
  also: readonly string[] = [],
): { touched: boolean; remove: string[] } {
  const status = settings.statusLine as { command?: unknown } | undefined;
  const lines = [commandLine(command), ...also];
  if (!status || !isSeshiStatusline(status.command, lines)) {
    return { touched: false, remove: [] };
  }
  const kind = fileKind(target.chain);
  if (kind === "other") {
    throw new Error(`${target.chain} is not a file; move it aside, then run again`);
  }
  const saved = usesStatusLineChain(status.command, target) ? keptLine(target, lines) : undefined;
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
  if (status && !isSeshiStatusline(status.command, lines)) {
    if (usesStatusLineChain(status.command, target)) return [sharedChainNote(target)];
    return [
      `${target.label}'s status line is someone else's: run seshi capture install ${installAgent} to show Session Capture after it`,
    ];
  }
  const saved = savedStatusLine(target.chain);
  if (!saved || !usesStatusLineChain(status?.command, target)) return [];
  return [keptLine(target, lines) ? chainedNote(target) : lostNote(target)];
}
