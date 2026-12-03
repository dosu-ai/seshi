/** `seshi capture install|uninstall claude-code --cloud`: seshi's hooks committed to a
 * repository for its Claude Code cloud sessions. */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Machine } from "../tooling/cli";

let machine: Machine;
let repo: string;
beforeEach(() => {
  machine = new Machine();
  repo = join(machine.dir, "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
});
afterEach(() => machine.cleanup());

describe("seshi capture install claude-code --cloud", () => {
  it("writes the script and hooks into the repository, and says what the environment needs", async () => {
    const sub = join(repo, "src");
    mkdirSync(sub);
    const result = await machine.seshi([
      "capture",
      "install",
      "claude-code",
      "--cloud",
      "--server",
      "https://seshi.acme.com/",
      "--repo",
      sub,
    ]);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("allow the domain seshi.acme.com");
    expect(result.out).toContain("network secret for seshi.acme.com");
    expect(readFileSync(join(repo, ".claude/seshi-cloud.sh"), "utf8")).toContain(
      "server='https://seshi.acme.com'",
    );
    const settings = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
    expect(Object.keys(settings.hooks).sort()).toEqual(
      ["PreCompact", "SessionEnd", "SessionStart", "Stop", "SubagentStop"].sort(),
    );

    const removed = await machine.seshi([
      "capture",
      "uninstall",
      "claude-code",
      "--cloud",
      "--repo",
      repo,
    ]);
    expect(removed.code, removed.err).toBe(0);
    expect(existsSync(join(repo, ".claude/seshi-cloud.sh"))).toBe(false);
  });

  it("uses the server this machine signs in to, and previews with --dry-run", async () => {
    machine.cliConfig('server = "https://seshi.acme.com"\n');
    const preview = await machine.seshi([
      "capture",
      "install",
      "claude-code",
      "--cloud",
      "--repo",
      repo,
      "--dry-run",
      "--json",
    ]);
    expect(preview.code, preview.err).toBe(0);
    expect(JSON.parse(preview.out)).toMatchObject({
      server: "https://seshi.acme.com",
      dry_run: true,
    });
    expect(existsSync(join(repo, ".claude"))).toBe(false);
  });

  it("refuses another agent, no server, a folder outside a repository and stray flags", async () => {
    const args = ["capture", "install", "--cloud", "--server", "https://s.com", "--repo"];
    expect((await machine.seshi([...args.slice(0, 2), "codex", ...args.slice(2), repo])).code).toBe(
      2,
    );
    expect(
      (await machine.seshi(["capture", "install", "claude-code", "--cloud", "--repo", repo])).code,
    ).toBe(2);
    expect((await machine.seshi([...args, machine.dir])).code).toBe(2);
    expect((await machine.seshi(["capture", "install", "--server", "https://s.com"])).code).toBe(2);
    expect((await machine.seshi(["capture", "status", "--cloud"])).code).toBe(2);
    expect((await machine.seshi([...args, repo, "--service"])).code).toBe(2);
  });
});
