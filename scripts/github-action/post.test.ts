/** The action's end step in this process, with `spawnSync` standing in for seshi and a clock of
 * the test's own: the time its uploads share, and what it leaves when a step throws. */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main, post, TIME_LIMITS_MS } from "./action";

type Call = { args: string[]; timeout: number | undefined };
const calls = vi.hoisted(() => [] as Call[]);
/** What a seshi command does besides answering: move the clock, throw. */
const behave = vi.hoisted(() => ({ on: (_args: string[]): void => {} }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: (_command: string, args: string[], options: { timeout?: number }) => {
    calls.push({ args, timeout: options.timeout });
    behave.on(args);
    if (args.join(" ") === "upload --help") writeFileSync(_command, "stub binary");
    // A seshi whose upload takes --in.
    const stdout = args.join(" ") === "upload --help" ? "[--in <folder>]" : "";
    return { status: 0, stdout, stderr: "", output: [], pid: 0, signal: null };
  },
}));

let dir: string;
let env: Record<string, string>;
let now: number;
const clock = () => now;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-action-post-"));
  mkdirSync(join(dir, "tmp"));
  for (const file of ["env", "path", "state"]) writeFileSync(join(dir, file), "");
  env = {
    PATH: "/usr/bin:/bin",
    HOME: join(dir, "home"),
    RUNNER_TEMP: join(dir, "tmp"),
    GITHUB_ENV: join(dir, "env"),
    GITHUB_PATH: join(dir, "path"),
    GITHUB_STATE: join(dir, "state"),
    GITHUB_ACTION_REF: "main",
    GITHUB_WORKSPACE: join(dir, "work"),
    INPUT_SERVER: "https://seshi.acme.com",
    INPUT_TOKEN: "seshi_abc_s3cret",
    INPUT_AGENTS: "codex, claude-code, cursor",
  };
  now = Date.parse("2026-12-18T10:00:00Z");
  calls.length = 0;
  behave.on = () => {};
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the start step, then the end step with what it saved and seshi doing `on` besides; what
 * the end step said. */
function endStep(on: (args: string[]) => void): string[] {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
  try {
    main(env, now);
    const state: Record<string, string> = {};
    for (const line of readFileSync(join(dir, "state"), "utf8").split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) state[`STATE_${line.slice(0, at)}`] = line.slice(at + 1);
    }
    expect(state.STATE_server).toBe("https://seshi.acme.com");
    calls.length = 0;
    lines.length = 0;
    behave.on = on;
    post({ ...env, ...state }, clock);
  } finally {
    log.mockRestore();
  }
  return lines;
}

const configsLeft = () =>
  readdirSync(join(dir, "tmp")).filter((name) => name.startsWith("seshi-config-"));

it("gives all the uploads one time limit, however many agents there are", () => {
  // Each upload takes 12 minutes.
  const lines = endStep((args) => {
    if (args[0] === "upload") now += 12 * 60_000;
  });
  expect(calls.map((c) => [c.args[0], c.args.at(-1), c.timeout])).toEqual([
    ["login", "-", TIME_LIMITS_MS.login],
    ["upload", "--agent=codex", 20 * 60_000],
    // What is left of the 20 minutes.
    ["upload", "--agent=claude-code", 8 * 60_000],
    ["logout", "https://seshi.acme.com", TIME_LIMITS_MS.logout],
  ]);
  expect(lines.filter((l) => l.startsWith("::warning"))).toEqual([
    "::warning title=seshi::seshi's uploads ran past their 20 minutes, so cursor was not uploaded",
  ]);
  expect(configsLeft()).toEqual([]);
});

it("signs out and deletes its config folder when something throws while it uploads", () => {
  const lines = endStep((args) => {
    if (args[0] === "upload") throw new Error("spawnSync broke");
  });
  expect(calls.map((c) => c.args[0])).toEqual(["login", "upload", "logout"]);
  expect(lines).toContain("::warning title=seshi::seshi's action: spawnSync broke");
  expect(configsLeft()).toEqual([]);
});

it("deletes its config folder when signing out throws", () => {
  const lines = endStep((args) => {
    if (args[0] === "logout") throw new Error("spawnSync broke");
  });
  expect(calls.map((c) => c.args[0])).toEqual(["login", "upload", "upload", "upload", "logout"]);
  expect(lines).toContain("::warning title=seshi::seshi's action: spawnSync broke");
  expect(configsLeft()).toEqual([]);
});
