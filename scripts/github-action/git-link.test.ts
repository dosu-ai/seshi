/** The action when git's config cannot be linked into the config folder its end step uploads
 * from: it signs in to nothing and uploads nothing, since seshi would then miss git's rewrites of
 * remote URLs, which repository exclusions match. A file of its own: `symlinkSync` is made to
 * fail, and `spawnSync` to record calls, for the whole file. */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main, post } from "./action";

const spawned = vi.hoisted(() => [] as string[][]);
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: (command: string, args: string[]) => {
    spawned.push([command, ...args]);
    if (args.join(" ") === "upload --help") writeFileSync(command, "stub binary");
    // A seshi whose upload takes --in.
    const stdout = args.join(" ") === "upload --help" ? "[--in <folder>]" : "";
    return { status: 0, stdout, stderr: "", output: [], pid: 0, signal: null };
  },
}));

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  symlinkSync: () => {
    throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
  },
}));

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-action-link-"));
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
  };
  spawned.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What the step said, as workflow commands. */
function said(step: () => void): string[] {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
  try {
    step();
  } finally {
    log.mockRestore();
  }
  return lines;
}

it("installs and checks seshi without git's config, which only the end step links", () => {
  mkdirSync(join(dir, "home", ".config", "git"), { recursive: true });
  const lines = said(() => main(env));
  expect(lines.some((l) => l.includes("::warning"))).toBe(false);
  expect(spawned.map((call) => call.slice(1).join(" "))).toEqual([
    expect.stringContaining("install.sh"),
    "upload --help",
  ]);
  expect(readFileSync(join(dir, "state"), "utf8")).toContain("server=https://seshi.acme.com\n");
});

it("signs in to nothing and uploads nothing when git's config can't be linked at the end", () => {
  said(() => main(env));
  // GitHub gives the end step what the start saved, as STATE_<name>.
  const state: Record<string, string> = {};
  for (const line of readFileSync(join(dir, "state"), "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) state[`STATE_${line.slice(0, at)}`] = line.slice(at + 1);
  }
  expect(state.STATE_server).toBe("https://seshi.acme.com");
  mkdirSync(join(dir, "home", ".config", "git"), { recursive: true });
  spawned.length = 0;
  const lines = said(() => post({ ...env, ...state }));
  expect(
    lines.some((l) => l.includes("::warning") && l.includes("could not link git's config")),
  ).toBe(true);
  expect(spawned).toEqual([]);
  expect(readdirSync(join(dir, "tmp")).filter((n) => n.startsWith("seshi-config-"))).toEqual([]);
});
