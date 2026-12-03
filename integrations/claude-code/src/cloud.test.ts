import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFileChanges } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_CODE_EVENTS } from "./capture";
import {
  CLOUD_SCRIPT,
  cloudInstallChanges,
  cloudInstallPlan,
  cloudScript,
  cloudUninstallChanges,
} from "./cloud";

const SERVER = "https://seshi.acme.com";
let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "seshi-cloud-"));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const settingsFile = () => join(repo, ".claude/settings.json");
const settings = () => JSON.parse(readFileSync(settingsFile(), "utf8"));
const install = () =>
  applyFileChanges(cloudInstallChanges({ repo, server: SERVER, version: "1.2.3" }));

describe("seshi's cloud hooks in a repository", () => {
  it("writes the script and a hook for every event, keeping the repository's own", () => {
    mkdirSync(join(repo, ".claude"));
    const own = { type: "command", command: "npm run lint" };
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        permissions: { allow: ["Bash(npm test)"] },
        hooks: { Stop: [{ hooks: [own] }] },
      }),
    );
    install();
    const written = settings();
    expect(written.permissions).toEqual({ allow: ["Bash(npm test)"] });
    for (const event of CLAUDE_CODE_EVENTS) {
      const commands = written.hooks[event].flatMap((g: { hooks: { command: string }[] }) =>
        g.hooks.map((h) => h.command),
      );
      expect(commands).toContain(`sh "$CLAUDE_PROJECT_DIR/${CLOUD_SCRIPT}" ${event}`);
    }
    expect(written.hooks.Stop[0].hooks).toEqual([own]);
    expect(written.hooks.SessionStart[0].hooks[0].timeout).toBe(180);
    const script = readFileSync(join(repo, CLOUD_SCRIPT), "utf8");
    expect(script).toContain(`server='${SERVER}'`);
    expect(script).toContain("version='1.2.3'");
    expect(script).toContain("--proxy-auth");
  });

  it("installs again without adding a second hook", () => {
    install();
    const once = readFileSync(settingsFile(), "utf8");
    install();
    expect(readFileSync(settingsFile(), "utf8")).toBe(once);
    expect(
      cloudInstallPlan({ repo, server: SERVER, version: "1.2.3" }).map((f) => f.action),
    ).toEqual(["unchanged", "unchanged"]);
  });

  it("uninstalls only what it wrote", () => {
    mkdirSync(join(repo, ".claude"));
    const own = { type: "command", command: "npm run lint" };
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [own] }] } }));
    install();
    applyFileChanges(cloudUninstallChanges(repo));
    expect(existsSync(join(repo, CLOUD_SCRIPT))).toBe(false);
    expect(settings()).toEqual({ hooks: { Stop: [{ hooks: [own] }] } });
    expect(cloudUninstallChanges(repo)).toEqual([]);
  });

  it("refuses a server or version that cannot go in the script as it is", () => {
    expect(() => cloudScript("https://x.com/'; rm -rf ~", "1.0.0")).toThrow();
    expect(() => cloudScript(SERVER, "1.0.0; echo")).toThrow();
  });
});

describe("the script", () => {
  /** Runs the script with a fake `seshi` and `npm` on PATH, which log how they were called. */
  function run(event: string, env: Record<string, string>, withSeshi = true) {
    install();
    const bin = join(repo, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(repo, "calls.log");
    rmSync(log, { force: true });
    const fake = (name: string) => {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> '${log}'\ncat > /dev/null\n`);
      chmodSync(file, 0o755);
    };
    if (withSeshi) fake("seshi");
    fake("npm");
    const result = spawnSync("sh", [join(repo, CLOUD_SCRIPT), event], {
      input: '{"session_id":"s1"}',
      env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
      encoding: "utf8",
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return { code: result.status, calls };
  }

  it("does nothing outside a cloud session", () => {
    expect(run("Stop", {})).toEqual({ code: 0, calls: [] });
    expect(run("SessionStart", { CLAUDE_CODE_REMOTE: "false" })).toEqual({ code: 0, calls: [] });
  });

  it("signs in through the proxy and hands each event to seshi in a cloud session", () => {
    expect(run("SessionStart", { CLAUDE_CODE_REMOTE: "true" })).toEqual({
      code: 0,
      calls: [`seshi login --server ${SERVER} --proxy-auth`, "seshi hook claude-code SessionStart"],
    });
    expect(run("Stop", { CLAUDE_CODE_REMOTE: "true" }).calls).toEqual([
      "seshi hook claude-code Stop",
    ]);
  });

  it("installs its own seshi release on a VM without one", () => {
    const { calls } = run("SessionStart", { CLAUDE_CODE_REMOTE: "true" }, false);
    expect(calls[0]).toBe("npm install -g @dosu/seshi@1.2.3");
  });
});
