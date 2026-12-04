#!/usr/bin/env bun

import { VERSION } from "@seshi/model";
import { EXIT } from "./cli/exit";
import { readStdin } from "./cli/stdin";
import { COMMANDS, type CommandContext, type CommandSpec, HELP_GROUPS } from "./commands/index";

export interface MainOptions {
  env?: Record<string, string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** The command registry; the built-in one by default. */
  commands?: Readonly<Record<string, CommandSpec>>;
  integrations?: CommandContext["integrations"];
  stdin?: CommandContext["stdin"];
  /** Whether output and input are terminals: this process's own when `stdout` is not given,
   * else neither. */
  tty?: CommandContext["tty"];
  terminal?: CommandContext["terminal"];
  secrets?: CommandContext["secrets"];
  spawn?: CommandContext["spawn"];
  exec?: CommandContext["exec"];
}

export function takeNoColor(argv: readonly string[]): { noColor: boolean; rest: string[] } {
  const end = argv.indexOf("--");
  const head = end === -1 ? argv : argv.slice(0, end);
  const tail = end === -1 ? [] : argv.slice(end);
  const kept = head.filter((a) => a !== "--no-color");
  return { noColor: kept.length !== head.length, rest: [...kept, ...tail] };
}

function usage(commands: Readonly<Record<string, CommandSpec>>): string {
  const names = Object.keys(commands)
    .filter((name) => !commands[name]?.hidden)
    .sort();
  const width = Math.max(...names.map((name) => name.length), "--version".length);
  const line = (name: string) => `  ${name.padEnd(width)}  ${commands[name]?.summary}`;
  const grouped = new Set<string>();
  const sections: string[] = [];
  for (const group of HELP_GROUPS) {
    const listed = group.commands.filter((name) => names.includes(name));
    if (listed.length === 0) continue;
    for (const name of listed) grouped.add(name);
    sections.push(`${group.title}:`, ...listed.map(line), "");
  }
  const rest = names.filter((name) => !grouped.has(name));
  if (rest.length > 0) sections.push("advanced:", ...rest.map(line), "");
  return [
    "usage: seshi <command> [options]",
    "",
    ...sections,
    `  ${"--version".padEnd(width)}  print the version`,
    `  ${"--help".padEnd(width)}  show this help`,
    "",
    "every command takes --json (one JSON document on stdout) and --no-color (also NO_COLOR)",
    "",
    "new here? run: seshi local  (private local sandbox with a redacted sample session)",
  ].join("\n");
}

/** Runs `argv` (the arguments after the program name). The exit code, or `undefined` when the
 * command keeps the process running. */
export async function main(argv: string[], options: MainOptions = {}): Promise<number | undefined> {
  const commands = options.commands ?? COMMANDS;
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const [name, ...rest] = argv;

  if (name === "--version" || name === "-v" || name === "version") {
    stdout(`seshi ${VERSION}`);
    return 0;
  }
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    (name === undefined ? stderr : stdout)(usage(commands));
    return name === undefined ? 2 : 0;
  }
  const spec = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!spec) {
    stderr(`seshi: unknown command '${name}'\n\n${usage(commands)}`);
    return 2;
  }
  const command = await spec.load();
  const { noColor, rest: args } = takeNoColor(rest);
  const tty =
    options.tty ??
    (options.stdout === undefined
      ? { stdout: process.stdout.isTTY === true, stdin: process.stdin.isTTY === true }
      : { stdout: false, stdin: false });
  const terminal =
    options.terminal ??
    (options.stdout === undefined && tty.stdout && tty.stdin
      ? () => import("./cli/terminal").then((m) => m.processTerminal())
      : undefined);
  return command.run({
    argv: args,
    env: options.env ?? process.env,
    stdout,
    stderr,
    integrations:
      options.integrations ?? (() => import("./integrations").then((m) => m.INTEGRATIONS)),
    stdin: options.stdin ?? readStdin,
    tty,
    ...(noColor ? { noColor } : {}),
    ...(terminal ? { terminal } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.exec ? { exec: options.exec } : {}),
    spawn:
      options.spawn ??
      (async (words, spawnOptions) => {
        const { selfCommand, spawnDetached } = await import("./cli/spawn");
        const env = options.env ?? process.env;
        // Seshi itself starts in the home folder, not the agent's repository: run from source,
        // bun would otherwise read that repository's bunfig.toml (and its preload).
        await spawnDetached(
          spawnOptions?.self ? [...selfCommand(), ...words] : words,
          env,
          spawnOptions?.self ? env.HOME || env.USERPROFILE || undefined : undefined,
        );
      }),
  });
}

// On Windows a write to a pipe can still be pending when process.exit runs, and is then lost.
function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.write("", () => resolve()));
}

/** Run this process's command line and exit with its code: what an entry point calls. No
 * top-level await: the compiled binary is bytecode, which needs a CommonJS-shaped entry. */
export function start(): void {
  let settled = false;
  // Bun exits 0 when the event loop empties, even while a command still awaits something that
  // will never answer: say so, and fail, instead of reporting success with no output.
  process.on("beforeExit", () => {
    if (settled) return;
    process.stderr.write(
      "seshi: stopped before finishing: something it waited on never answered\n",
    );
    process.exit(EXIT.failure);
  });
  void main(process.argv.slice(2)).then(async (code) => {
    settled = true;
    if (code === undefined) return;
    await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
    process.exit(code);
  });
}

if (import.meta.main) start();
