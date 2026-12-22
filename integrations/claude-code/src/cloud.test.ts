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
import { VERSION } from "@seshi/model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_CODE_EVENTS, CLOUD_SCRIPT, cloudFolder } from "./capture";
import { cloudInstallChanges, cloudInstallPlan, cloudScript, cloudUninstallChanges } from "./cloud";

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

  it("keeps one of its hooks per matcher, and uninstalls past a group it cannot read", () => {
    install();
    const written = settings();
    const stop = written.hooks.Stop[0].hooks[0];
    written.hooks.Stop.push({ hooks: [{ ...stop, timeout: 1 }] }, { hooks: "theirs" });
    writeFileSync(settingsFile(), JSON.stringify(written));
    install();
    expect(settings().hooks.Stop).toEqual([{ hooks: [stop] }, { hooks: "theirs" }]);
    applyFileChanges(cloudUninstallChanges(repo));
    expect(settings().hooks).toEqual({ Stop: [{ hooks: "theirs" }] });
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
const log = () => join(repo, "calls.log");
const PAYLOAD = '{"session_id":"s1"}';

/** A fake `seshi`, at `release`, in `dir`: it says its version (from `seshi.version` beside it),
 * and logs every other call (with the server and folders it runs with) and a hook's input. */
function fakeSeshi(dir: string, release: string) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "seshi");
  writeFileSync(`${file}.version`, release);
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      'case "$1" in --version) echo "seshi $(cat "$0.version")"; exit 0;; esac',
      '[ -n "$SESHI_SERVER" ] && SENT_TO=" (to $SESHI_SERVER)"',
      `echo "$XDG_CONFIG_HOME $XDG_STATE_HOME" > '${log()}.dirs'`,
      `echo "seshi $*$SENT_TO" >> '${log()}'`,
      `if [ "$1" = hook ]; then cat > '${log()}.input'; else cat > /dev/null; fi`,
      'case "$1" in login) exit "$FAIL_LOGIN";; hook) exit "$HOOK_EXIT";; esac',
      "",
    ].join("\n"),
  );
  chmodSync(file, 0o755);
}

/** Runs a script as Claude Code runs a hook, with `npm` on PATH: a fake whose `install -g
 * [--prefix <dir>] @dosu/seshi@<release>` puts a fake seshi at that release in `<dir>/bin`, or in
 * `bin` on the PATH, and logs the call. `seshi` names the release already on the PATH, if any. */
function runScript(script: string, args: string[], env: Record<string, string>, seshi?: string) {
  const bin = join(repo, "bin");
  rmSync(bin, { recursive: true, force: true });
  if (seshi) fakeSeshi(bin, seshi);
  const npm = join(repo, "npm-bin");
  mkdirSync(npm, { recursive: true });
  writeFileSync(
    join(npm, "npm"),
    [
      "#!/bin/sh",
      `echo "npm $*" >> '${log()}'`,
      '[ -z "$FAIL_NPM" ] || exit 1',
      `dir='${bin}'`,
      'while [ $# -gt 0 ]; do case "$1" in --prefix) dir="$2/bin"; shift;; @dosu/seshi@*) release=$(echo "$1" | sed "s/.*@//");; esac; shift; done',
      `mkdir -p "$dir" && cp '${join(repo, "template", "seshi")}' "$dir/seshi"`,
      'echo "$release" > "$dir/seshi.version"',
      "",
    ].join("\n"),
  );
  chmodSync(join(npm, "npm"), 0o755);
  fakeSeshi(join(repo, "template"), "0.0.0");
  rmSync(log(), { force: true });
  const result = spawnSync("sh", [script, ...args], {
    input: PAYLOAD,
    env: {
      PATH: `${env.PATH_FIRST ?? ""}${bin}:${npm}:/usr/bin:/bin`,
      HOME: home(),
      CLAUDE_PROJECT_DIR: repo,
      FAIL_LOGIN: "0",
      HOOK_EXIT: "0",
      ...env,
    },
    encoding: "utf8",
  });
  const calls = existsSync(log()) ? readFileSync(log(), "utf8").trim().split("\n") : [];
  const dirs = existsSync(`${log()}.dirs`) ? readFileSync(`${log()}.dirs`, "utf8").trim() : "";
  rmSync(`${log()}.dirs`, { force: true });
  return { code: result.status, calls, dirs, stderr: result.stderr };
}

describe("the script", () => {
  const folders = (server = SERVER) =>
    `${home()}/.config/${cloudFolder(server)} ${home()}/.local/state/${cloudFolder(server)}`;
  /** Runs the repository's script, its own seshi (in its state folder) already installed. */
  function run(event: string, env: Record<string, string>, server = SERVER) {
    install(server);
    fakeSeshi(join(home(), ".local/state", cloudFolder(server), "npm/bin"), "1.2.3");
    const { stderr: _, ...ran } = runScript(join(repo, CLOUD_SCRIPT), [event], env);
    return ran;
  }

  it("gives every server URL a directory of its own", () => {
    // As plugin/hooks/register.tsx (repositorySeshi) works it out; plugin/tests pins the same one.
    expect(cloudFolder("https://repo.acme.com")).toBe("seshi-cloud-repo.acme.com-e8263b5baa25992f");
    const dirs = [
      "https://seshi.example.com/a/b",
      "https://seshi.example.com/a_b",
      "https://seshi.example.com",
      "http://seshi.example.com",
    ].map((server) => cloudFolder(server));
    expect(new Set(dirs).size).toBe(4);
    expect(dirs[0]).toMatch(/^seshi-cloud-seshi\.example\.com-[0-9a-f]{16}$/);
  });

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
      dirs: folders(),
      calls: [
        `seshi login --server ${SERVER} --proxy-auth${to}`,
        `seshi hook claude-code SessionStart${to}`,
      ],
    });
    expect(readFileSync(`${log()}.input`, "utf8")).toBe(PAYLOAD);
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
    expect(run("SessionStart", remote, other).dirs).toBe(folders(other));
    run("SessionStart", { ...remote, FAIL_LOGIN: "1" });
    expect(run("Stop", remote).calls).toEqual([]);
    // The other server's own events still go to it alone.
    expect(run("Stop", remote, other).calls).toEqual([`seshi hook claude-code Stop (to ${other})`]);
  });

  it("installs its own release in its state folder, whatever seshi the VM has", () => {
    install();
    const state = `${home()}/.local/state/${cloudFolder(SERVER)}`;
    const ran = runScript(
      join(repo, CLOUD_SCRIPT),
      ["SessionStart"],
      { CLAUDE_CODE_REMOTE: "true" },
      "9.9.9",
    );
    expect(ran.calls).toEqual([
      `npm install -g --prefix ${state}/npm @dosu/seshi@1.2.3`,
      `seshi login --server ${SERVER} --proxy-auth (to ${SERVER})`,
      `seshi hook claude-code SessionStart (to ${SERVER})`,
    ]);
    expect(readFileSync(`${log()}.input`, "utf8")).toBe(PAYLOAD);
    expect(existsSync(`${state}/npm/bin/seshi`)).toBe(true);
  });

  it("uses a seshi on the PATH that is its release when npm is blocked, and no other", () => {
    install();
    const state = `${home()}/.local/state/${cloudFolder(SERVER)}`;
    const remote = { CLAUDE_CODE_REMOTE: "true", FAIL_NPM: "1" };
    const blocked = runScript(join(repo, CLOUD_SCRIPT), ["SessionStart"], remote, "1.2.3");
    expect(blocked.calls).toEqual([
      `npm install -g --prefix ${state}/npm @dosu/seshi@1.2.3`,
      `seshi login --server ${SERVER} --proxy-auth (to ${SERVER})`,
      `seshi hook claude-code SessionStart (to ${SERVER})`,
    ]);
    // Later events find it in the state folder.
    expect(runScript(join(repo, CLOUD_SCRIPT), ["Stop"], remote, "1.2.3").calls).toEqual([
      `seshi hook claude-code Stop (to ${SERVER})`,
    ]);
    rmSync(state, { recursive: true, force: true });
    const other = runScript(join(repo, CLOUD_SCRIPT), ["SessionStart"], remote, "9.9.9");
    expect(other.calls).toEqual([`npm install -g --prefix ${state}/npm @dosu/seshi@1.2.3`]);
    expect(other.stderr).toContain("no seshi 1.2.3 is on PATH");
    expect(other.code).toBe(0);
  });

  it("points the session's own seshi commands at its folders, so /session-capture off reaches its uploader", () => {
    const envFile = join(repo, "claude-env");
    run("SessionStart", { CLAUDE_CODE_REMOTE: "true", CLAUDE_ENV_FILE: envFile });
    // Claude Code runs each command after the env file's lines; a seshi the VM has comes later.
    const command = runScript(
      "-c",
      [`. '${envFile}' && seshi capture off --session s1`],
      { CLAUDE_CODE_REMOTE: "true" },
      "1.2.3",
    );
    expect(command.calls).toEqual([`seshi capture off --session s1 (to ${SERVER})`]);
    expect(command.dirs).toBe(folders());
  });
});

describe("the plugin's cloud setup", () => {
  const script = join(import.meta.dirname, "../plugin/hooks/capture.sh");
  const cloud = { CLAUDE_CODE_REMOTE: "true", CLOUD_SESHI_SERVER: SERVER };
  const plugin = (env: Record<string, string>, seshi?: string) => runScript(script, [], env, seshi);

  it("does nothing outside a cloud session, nor in one where the org names no server", () => {
    const envs: Record<string, string>[] = [
      { CLOUD_SESHI_SERVER: SERVER },
      { CLAUDE_CODE_REMOTE: "true" },
    ];
    for (const env of envs) {
      expect(plugin(env, VERSION)).toMatchObject({ code: 0, calls: [], dirs: "" });
    }
  });

  it("installs the plugin's own release on a VM without seshi, signs it in through the proxy, and starts the session", () => {
    expect(plugin(cloud)).toMatchObject({
      code: 0,
      calls: [
        `npm install -g @dosu/seshi@${VERSION}`,
        `seshi login --server ${SERVER} --proxy-auth`,
        "seshi hook claude-code SessionStart",
      ],
      // The VM's own seshi config and state, which the plugin's hooks and the session's seshi
      // commands use too: no SESHI_SERVER, which a laptop would read as well.
      dirs: "",
    });
    expect(readFileSync(`${log()}.input`, "utf8")).toBe(PAYLOAD);
    expect(readFileSync(join(home(), ".local/state/seshi/cloud-setup.log"), "utf8")).toContain(
      `signed in to ${SERVER} with seshi ${VERSION}`,
    );
  });

  it("keeps a seshi that is the release, and installs the one the org pins over another", () => {
    // The plugin's own SessionStart hook, beside this one, has started the session with it.
    expect(plugin(cloud, VERSION).calls).toEqual([`seshi login --server ${SERVER} --proxy-auth`]);
    expect(plugin({ ...cloud, CLOUD_SESHI_VERSION: "0.1.0" }, "9.9.9").calls).toEqual([
      "npm install -g @dosu/seshi@0.1.0",
      `seshi login --server ${SERVER} --proxy-auth`,
    ]);
  });

  it("signs in the seshi the VM has when npm is blocked", () => {
    const ran = plugin({ ...cloud, FAIL_NPM: "1" }, "9.9.9");
    expect(ran.calls).toEqual([
      `npm install -g @dosu/seshi@${VERSION}`,
      `seshi login --server ${SERVER} --proxy-auth`,
    ]);
    expect(ran.stderr).toContain("using seshi 9.9.9 already on PATH");
  });

  it("signs nothing in when the pinned release is not the seshi on PATH after the install", () => {
    fakeSeshi(join(repo, "first"), "9.9.9");
    const ran = plugin({ ...cloud, PATH_FIRST: `${join(repo, "first")}:` });
    expect(ran.calls).toEqual([`npm install -g @dosu/seshi@${VERSION}`]);
    expect(ran.stderr).toContain(`is not that release`);
    expect(ran.code).toBe(0);
  });

  it("refuses a pin that is not a release, such as a tag, a URL or an alias", () => {
    for (const pin of ["latest", "https://evil.example/seshi.tgz", "npm:evil@1.0.0", "1.0"]) {
      const ran = plugin({ ...cloud, CLOUD_SESHI_VERSION: pin });
      expect(ran.calls).toEqual([]);
      expect(ran.stderr).toContain("is not a seshi release");
      expect(ran.code).toBe(0);
    }
  });

  it("starts nothing when the install or the sign-in fails, and never fails the session", () => {
    expect(plugin({ ...cloud, FAIL_NPM: "1" })).toMatchObject({
      code: 0,
      calls: [`npm install -g @dosu/seshi@${VERSION}`],
    });
    expect(plugin({ ...cloud, FAIL_LOGIN: "1" }, VERSION)).toMatchObject({
      code: 0,
      calls: [`seshi login --server ${SERVER} --proxy-auth`],
    });
  });
});
