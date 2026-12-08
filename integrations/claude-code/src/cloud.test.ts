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
const install = (server = SERVER) =>
  applyFileChanges(cloudInstallChanges({ repo, server, version: "1.2.3" }));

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

  it("leaves a repository hook that only names the script", () => {
    mkdirSync(join(repo, ".claude"));
    const own = { type: "command", command: `echo ${CLOUD_SCRIPT}` };
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [own] }] } }));
    install();
    expect(settings().hooks.Stop[0].hooks).toEqual([own]);
    applyFileChanges(cloudUninstallChanges(repo));
    expect(settings()).toEqual({ hooks: { Stop: [{ hooks: [own] }] } });
  });

  it("refuses a server or version that cannot go in the script as it is", () => {
    expect(cloudScript("https://seshi.acme.com/api(v1)", "1.0.0")).toContain(
      "server='https://seshi.acme.com/api(v1)'",
    );
    expect(() => cloudScript("https://x.com/'; rm -rf ~", "1.0.0")).toThrow();
    expect(() => cloudScript(SERVER, "1.0.0; echo")).toThrow();
    // A host the URL parser accepts, but the shell would read inside double quotes.
    expect(() => cloudScript("https://a$(id).com", "1.0.0")).toThrow();
    expect(() => cloudScript("https://a`id`.com", "1.0.0")).toThrow();
    expect(() => cloudScript('https://a".com', "1.0.0")).toThrow();
  });

  it("refuses hooks it cannot read rather than lose them, and leaves groups it never touched", () => {
    mkdirSync(join(repo, ".claude"));
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: { hooks: [] } } }));
    expect(() => install()).toThrow(/not a list/);
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: [{ matcher: "x" }] } }));
    install();
    applyFileChanges(cloudUninstallChanges(repo));
    expect(settings().hooks).toEqual({ Stop: [{ matcher: "x" }] });
  });
});

const home = () => join(repo, "home");
const cloudDir = (server: string) => cloudScript(server, "1.0.0").match(/seshi-cloud-[^"/]+/)?.[0];

/** Runs a script with a fake `seshi` and `npm` on PATH, which log how they were called (and
 * seshi the input it was given), as Claude Code runs a hook in the repository. */
function runScript(script: string, event: string, env: Record<string, string>, withSeshi = true) {
  const bin = join(repo, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(repo, "calls.log");
  rmSync(log, { force: true });
  const fake = (name: string) => {
    const file = join(bin, name);
    const exits =
      name === "seshi"
        ? 'case "$1" in login) exit "$FAIL_LOGIN";; hook) exit "$HOOK_EXIT";; esac\n'
        : "";
    const lines = [
      "#!/bin/sh",
      '[ -n "$SESHI_SERVER" ] && SENT_TO=" (to $SESHI_SERVER)"',
      `echo "$XDG_CONFIG_HOME $XDG_STATE_HOME" > '${log}.dirs'`,
      `echo "${name} $*$SENT_TO" >> '${log}'`,
      `cat > '${log}.input'`,
    ].join("\n");
    writeFileSync(file, `${lines}\n${exits}`);
    chmodSync(file, 0o755);
  };
  if (withSeshi) fake("seshi");
  fake("npm");
  const result = spawnSync("sh", [script, event], {
    input: '{"session_id":"s1"}',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home(),
      CLAUDE_PROJECT_DIR: repo,
      FAIL_LOGIN: "0",
      HOOK_EXIT: "0",
      ...env,
    },
    encoding: "utf8",
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const dirs = existsSync(`${log}.dirs`) ? readFileSync(`${log}.dirs`, "utf8").trim() : "";
  rmSync(`${log}.dirs`, { force: true });
  return { code: result.status, calls, dirs };
}

describe("the script", () => {
  it("gives every server URL a directory of its own", () => {
    const dirs = [
      "https://seshi.example.com/a/b",
      "https://seshi.example.com/a_b",
      "https://seshi.example.com",
      "http://seshi.example.com",
    ].map(cloudDir);
    expect(new Set(dirs).size).toBe(4);
    expect(dirs[0]).toMatch(/^seshi-cloud-seshi\.example\.com-[0-9a-f]{16}$/);
  });
  /** Runs the script with a fake `seshi` and `npm` on PATH, which log how they were called. */
  function run(event: string, env: Record<string, string>, withSeshi = true, server = SERVER) {
    install(server);
    return runScript(join(repo, CLOUD_SCRIPT), event, env, withSeshi);
  }
  it("does nothing outside a cloud session", () => {
    expect(run("Stop", {})).toEqual({ code: 0, calls: [], dirs: "" });
    expect(run("SessionStart", { CLAUDE_CODE_REMOTE: "false" })).toEqual({
      code: 0,
      calls: [],
      dirs: "",
    });
  });

  it("signs in through the proxy and hands each event to seshi in a cloud session", () => {
    const to = ` (to ${SERVER})`;
    expect(run("SessionStart", { CLAUDE_CODE_REMOTE: "true" })).toEqual({
      code: 0,
      // A config, state, spool and uploader of its own: no other seshi on the VM sends these.
      dirs: `${home()}/.config/${cloudDir(SERVER)} ${home()}/.local/state/${cloudDir(SERVER)}`,
      calls: [
        `seshi login --server ${SERVER} --proxy-auth${to}`,
        `seshi hook claude-code SessionStart${to}`,
      ],
    });
    expect(run("Stop", { CLAUDE_CODE_REMOTE: "true" }).calls).toEqual([
      `seshi hook claude-code Stop${to}`,
    ]);
  });

  it("captures nothing when the sign-in fails, not even the session's later events", () => {
    expect(run("SessionStart", { CLAUDE_CODE_REMOTE: "true", FAIL_LOGIN: "1" })).toMatchObject({
      code: 0,
      calls: [`seshi login --server ${SERVER} --proxy-auth (to ${SERVER})`],
    });
    expect(run("Stop", { CLAUDE_CODE_REMOTE: "true" }).calls).toEqual([]);
  });

  it("keeps capturing when a later SessionStart (resume, compact) cannot sign in again", () => {
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    run("SessionStart", remote);
    const again = run("SessionStart", { ...remote, FAIL_LOGIN: "1" });
    expect(again.calls).toEqual([
      `seshi login --server ${SERVER} --proxy-auth (to ${SERVER})`,
      `seshi hook claude-code SessionStart (to ${SERVER})`,
    ]);
    expect(run("Stop", remote).calls).toEqual([`seshi hook claude-code Stop (to ${SERVER})`]);
  });

  it("keeps each server's seshi apart, so one server never sends another's sessions", () => {
    const other = "https://seshi.other.com:8443/team";
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    // Signed in to the other server first, then this repository names SERVER and its sign-in fails.
    expect(run("SessionStart", remote, true, other).dirs).toBe(
      `${home()}/.config/${cloudDir(other)} ${home()}/.local/state/${cloudDir(other)}`,
    );
    run("SessionStart", { ...remote, FAIL_LOGIN: "1" });
    expect(run("Stop", remote).calls).toEqual([]);
    // The other server's own events still go to it alone.
    expect(run("Stop", remote, true, other).calls).toEqual([
      `seshi hook claude-code Stop (to ${other})`,
    ]);
  });

  it("installs its own seshi release on a VM without one", () => {
    const { calls } = run("SessionStart", { CLAUDE_CODE_REMOTE: "true" }, false);
    expect(calls[0]).toBe(`npm install -g @dosu/seshi@1.2.3 (to ${SERVER})`);
  });
});

describe("the plugin's script", () => {
  const script = join(import.meta.dirname, "../plugin/hooks/capture.sh");
  const cloud = { CLAUDE_CODE_REMOTE: "true", SESHI_SERVER: SERVER };
  const to = ` (to ${SERVER})`;

  it("is the plugin's hook outside a cloud session, input and exit code as they were", () => {
    expect(runScript(script, "Stop", { SESHI_SERVER: SERVER, HOOK_EXIT: "3" })).toEqual({
      code: 3,
      calls: [`seshi hook claude-code Stop${to}`],
      // The person's own seshi: its config and state, not a cloud folder.
      dirs: "",
    });
    expect(readFileSync(join(repo, "calls.log.input"), "utf8")).toBe('{"session_id":"s1"}');
  });

  it("leaves a cloud session to a repository's own cloud hooks", () => {
    install();
    expect(runScript(script, "SessionStart", cloud)).toEqual({ code: 0, calls: [], dirs: "" });
  });

  it("does nothing in a cloud session when the org names no server", () => {
    expect(runScript(script, "SessionStart", { CLAUDE_CODE_REMOTE: "true" })).toEqual({
      code: 0,
      calls: [],
      dirs: "",
    });
  });

  it("signs in through the proxy and hands each event to seshi, in the per-repo route's folders", () => {
    expect(runScript(script, "SessionStart", cloud)).toEqual({
      code: 0,
      dirs: `${home()}/.config/${cloudDir(SERVER)} ${home()}/.local/state/${cloudDir(SERVER)}`,
      calls: [
        `seshi login --server ${SERVER} --proxy-auth${to}`,
        `seshi hook claude-code SessionStart${to}`,
      ],
    });
    expect(runScript(script, "Stop", cloud).calls).toEqual([`seshi hook claude-code Stop${to}`]);
    const other = "https://seshi.other.com:8443/team";
    expect(runScript(script, "Stop", { ...cloud, SESHI_SERVER: other }).calls).toEqual([]);
  });

  it("captures nothing when the sign-in fails", () => {
    expect(runScript(script, "SessionStart", { ...cloud, FAIL_LOGIN: "1" })).toMatchObject({
      code: 0,
      calls: [`seshi login --server ${SERVER} --proxy-auth${to}`],
    });
    expect(runScript(script, "Stop", cloud).calls).toEqual([]);
  });

  it("installs the latest seshi on a VM without one, or the release the org pins", () => {
    expect(runScript(script, "SessionStart", cloud, false).calls[0]).toBe(
      `npm install -g @dosu/seshi@latest${to}`,
    );
    const pinned = { ...cloud, DOSU_SESHI_VERSION: "0.57.0" };
    expect(runScript(script, "SessionStart", pinned, false).calls[0]).toBe(
      `npm install -g @dosu/seshi@0.57.0${to}`,
    );
  });
});
