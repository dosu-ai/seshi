/** The GitHub Action: its helpers, then main.mjs and post.mjs under real Node, as a runner runs
 * them, with GitHub's files in a temporary folder, a local release for install.sh and a shell
 * script standing in for seshi that records how it was called. Nothing leaves this machine. */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { INTEGRATIONS } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checksumFile, tarGz, zip } from "../release/archive";
import { CHECKSUMS, TARGETS } from "../release/targets";
import {
  agentNames,
  checkedMirror,
  checkedServer,
  escapeMessage,
  input,
  releaseVersion,
  run,
  runLink,
  sinceFor,
  systemFirst,
  UPLOAD_IN_USAGE,
  uploadArgs,
} from "./action";

describe("the action's helpers", () => {
  it("reads inputs as GitHub passes them", () => {
    expect(input({ INPUT_SERVER: " https://seshi.acme.com \n" }, "server")).toBe(
      "https://seshi.acme.com",
    );
    expect(input({ "INPUT_BASE-URL": "file:///r" }, "base-url")).toBe("file:///r");
    expect(input({ INPUT_FOLDER: " /w/app " }, "folder", false)).toBe(" /w/app ");
    expect(input({}, "token")).toBe("");
  });

  it("links the run", () => {
    const env = {
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_RUN_ID: "42",
    };
    expect(runLink(env)).toBe("https://github.com/acme/app/actions/runs/42");
    expect(runLink({ ...env, GITHUB_RUN_ID: undefined })).toBeUndefined();
  });

  it("installs the version asked for, else the action's release, else the latest", () => {
    expect(releaseVersion("v1.4.0", "v1.2.3")).toBe("1.4.0");
    expect(releaseVersion("", "v1.2.3")).toBe("1.2.3");
    expect(releaseVersion("", "main")).toBeUndefined();
    expect(releaseVersion("", "0123456789abcdef0123456789abcdef01234567")).toBeUndefined();
    expect(() => releaseVersion("latest", undefined)).toThrow(/X\.Y\.Z/);
  });

  it("reaches back to the action's own start, and no earlier", () => {
    expect(sinceFor(Date.parse("2026-12-16T21:00:00.358Z"))).toBe("2026-12-16T21:00:00.358Z");
  });

  it("uploads one agent, or every agent, from a folder", () => {
    expect(agentNames(" codex, claude-code\ncursor ")).toEqual(["codex", "claude-code", "cursor"]);
    expect(uploadArgs("6m", "/w/app")).toEqual(["upload", "--since=6m", "--in=/w/app"]);
    expect(uploadArgs("6m", "/w/app", "codex")).toEqual([
      "upload",
      "--since=6m",
      "--in=/w/app",
      "--agent=codex",
    ]);
    // Joined to its option, a folder that starts with `-` is not read as an option.
    expect(uploadArgs("6m", "-w")).toEqual(["upload", "--since=6m", "--in=-w"]);
  });

  it("takes only an https server, or http to this machine, with no spaces or control characters", () => {
    expect(checkedServer("https://seshi.acme.com")).toBe("https://seshi.acme.com");
    for (const local of ["http://127.0.0.1:8080", "http://localhost:9", "http://[::1]:9"]) {
      expect(checkedServer(local)).toBe(local);
    }
    for (const bad of [
      "https://seshi.\nacme.com",
      "https://seshi acme.com",
      "seshi.acme.com",
      "file:///x",
      "http://seshi.acme.com",
      "http://127.example.com",
    ]) {
      expect(() => checkedServer(bad)).toThrow(/https URL/);
    }
  });

  it("takes a mirror over https or file, or http only to this machine", () => {
    for (const ok of [
      "https://mirror.acme.com/seshi",
      "file:///srv/releases",
      "http://localhost:8080",
    ]) {
      expect(checkedMirror(ok)).toBe(ok);
    }
    expect(() => checkedMirror("http://mirror.acme.com/seshi")).toThrow(/base-url takes/);
    // install.sh tells https by its scheme in lower case.
    expect(checkedMirror("HTTPS://mirror.acme.com/Seshi")).toBe("https://mirror.acme.com/Seshi");
  });

  it("puts the system's own folders ahead of the job's PATH", () => {
    expect(systemFirst("/opt/tools:/usr/bin")).toBe(
      "/usr/bin:/bin:/usr/sbin:/sbin:/opt/tools:/usr/bin",
    );
    expect(systemFirst(undefined)).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
  });

  it("knows a seshi whose upload takes --in by what its upload --help shows", () => {
    const home = mkdtempSync(join(tmpdir(), "seshi-upload-help-"));
    try {
      const main = resolve(import.meta.dirname, "../../apps/seshi/src/main.ts");
      const help = spawnSync(process.execPath, ["run", main, "upload", "--help"], {
        env: { HOME: home, PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: join(home, "config") },
        encoding: "utf8",
      });
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain(UPLOAD_IN_USAGE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("stops a command that runs past its time limit", () => {
    const started = Date.now();
    expect(run("sh", ["-c", "sleep 10"], { PATH: "/usr/bin:/bin" }, { timeoutMs: 200 })).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("escapes a workflow command's message", () => {
    expect(escapeMessage("50% done\r\nnext")).toBe("50%25 done%0D%0Anext");
  });

  it("names every agent seshi captures in the agents input", () => {
    const yml = readFileSync(resolve(import.meta.dirname, "../../action.yml"), "utf8");
    const named = /as seshi names them \(([^)]*)\)/.exec(yml)?.[1]?.split(", ");
    const captured = INTEGRATIONS.flatMap((i) => (i.capture ? [i.capture.name] : []));
    expect(named).toEqual(captured.sort());
  });
});

/** A real Node on the PATH that strips types (22.18 and 23.6 on, as GitHub's node24 does). Under
 * `bun --bun`, the first `node` on the PATH is Bun's stand-in, which prints no version. */
function typeStrippingNode(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir, "node");
    if (!dir || !existsSync(path)) continue;
    const version = spawnSync(path, ["--version"], { encoding: "utf8" }).stdout ?? "";
    const [major = 0, minor = 0] = (/^v(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
    if (major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18)) return path;
  }
  return undefined;
}
const node = typeStrippingNode();
const ci = process.env.CI === "true" && process.platform !== "win32";

it.runIf(ci)(
  "finds a Node that strips types, as CI sets up, so the runs below are not skipped",
  () => {
    expect(node).toBeDefined();
  },
);

const HERE = import.meta.dirname;
const enc = (s: string) => new TextEncoder().encode(s);

/** Records each call's arguments, PATH, a login's stdin, the SESHI_, INPUT_ and config folder
 * variables it saw, and the CLI config, files and git link an upload saw. A login saves the
 * token in the config folder, as seshi does. An upload runs git by name, as seshi does. With
 * FAKE_OLD, its upload's usage is that of a seshi from before --in; with FAKE_HELP_FAIL, its
 * upload --help fails saying so. */
const STAND_IN = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
echo "$PATH" >> "$FAKE_LOG.path"
env | grep -E '^(SESHI_|INPUT_|XDG_CONFIG_HOME=|XDG_STATE_HOME=)' | sort >> "$FAKE_LOG.env"
if [ "$*" = "upload --help" ]; then
  if [ -n "$FAKE_HELP_FAIL" ]; then echo "seshi: $FAKE_HELP_FAIL" >&2; exit 2; fi
  if [ -n "$FAKE_OLD" ]; then echo "usage: seshi upload (--since <duration> | --all)"; else echo "usage: seshi upload (--since <age|time> | --all) [--in <folder>]"; fi
  exit 0
fi
case "$1" in
  --version) echo "seshi 1.2.3" ;;
  login) cat > "$FAKE_LOG.stdin"; cp "$FAKE_LOG.stdin" "$XDG_CONFIG_HOME/seshi/signed-in"; exit "\${FAKE_LOGIN_EXIT:-0}" ;;
  logout) exit "\${FAKE_LOGOUT_EXIT:-0}" ;;
  upload)
    { cat "$XDG_CONFIG_HOME/seshi/config.toml" 2>/dev/null || echo "no config"; } >> "$FAKE_LOG.config"
    [ ! -L "$XDG_CONFIG_HOME/git" ] || echo "git linked to $(readlink "$XDG_CONFIG_HOME/git")" >> "$FAKE_LOG.config"
    ls -A "$XDG_CONFIG_HOME/seshi" >> "$FAKE_LOG.files"
    git --version > /dev/null 2>&1
    exit "\${FAKE_UPLOAD_EXIT:-0}" ;;
esac
`;

/** A release under `<root>/releases`, as its tag's (`download/v<version>`) or as the latest. */
function writeRelease(root: string, version: string, latest = false): void {
  const folder = join(root, latest ? "releases/latest/download" : `releases/download/v${version}`);
  mkdirSync(folder, { recursive: true });
  const files = new Map<string, Uint8Array>();
  for (const target of TARGETS) {
    const entries = [{ name: target.binary, data: enc(STAND_IN), mode: 0o755 }];
    const archive = target.os === "windows" ? zip(entries) : tarGz(entries);
    writeFileSync(join(folder, target.asset), archive);
    files.set(target.asset, archive);
  }
  writeFileSync(join(folder, CHECKSUMS), checksumFile(files));
}

describe.skipIf(node === undefined || process.platform === "win32")(
  "the action on a runner",
  () => {
    let dir: string;
    let log: string;
    let base: Record<string, string>;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "seshi-action-"));
      log = join(dir, "seshi.log");
      for (const sub of ["home", "tmp", "github"]) mkdirSync(join(dir, sub));
      for (const file of ["env", "path", "state"]) writeFileSync(join(dir, "github", file), "");
      writeRelease(join(dir, "site"), "1.2.3");
      base = {
        PATH: "/usr/bin:/bin",
        HOME: join(dir, "home"),
        RUNNER_TEMP: join(dir, "tmp"),
        GITHUB_ENV: join(dir, "github/env"),
        GITHUB_PATH: join(dir, "github/path"),
        GITHUB_STATE: join(dir, "github/state"),
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_RUN_ID: "42",
        GITHUB_ACTION_REF: "v1.2.3",
        GITHUB_WORKSPACE: join(dir, "work/app"),
        FAKE_LOG: log,
        INPUT_SERVER: "https://seshi.acme.com",
        INPUT_TOKEN: "seshi_abc_s3cret",
        INPUT_AGENTS: "codex, claude-code",
        INPUT_VERSION: "",
        "INPUT_BASE-URL": pathToFileURL(join(dir, "site/releases")).href,
      };
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function step(entry: "main" | "post", env: Record<string, string>) {
      const r = spawnSync(node as string, [resolve(HERE, `${entry}.mjs`)], {
        env,
        encoding: "utf8",
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    }
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    /** The files under `folder` that hold the token. */
    function holdingToken(folder: string): string[] {
      return readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => {
        const path = join(folder, name);
        return lstatSync(path).isFile() && read(path).includes("seshi_abc_s3cret");
      });
    }
    /** The config folders the action has left under RUNNER_TEMP. */
    const configsLeft = () =>
      readdirSync(base.RUNNER_TEMP as string).filter((name) => name.startsWith("seshi-config-"));
    /** GitHub gives post the state main saved, as STATE_<name>. */
    function stateEnv(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const line of read(base.GITHUB_STATE as string).split("\n")) {
        const at = line.indexOf("=");
        if (at > 0) out[`STATE_${line.slice(0, at)}`] = line.slice(at + 1);
      }
      return out;
    }

    it("installs the action's release; at the end signs in, uploads each agent and signs out", () => {
      const main = step("main", base);
      expect(main.status).toBe(0);
      expect(main.out).toContain("::add-mask::seshi_abc_s3cret");
      expect(main.out).not.toContain("::warning");
      const state = stateEnv();
      const bin = (state.STATE_seshi as string).replace(/\/seshi$/, "");
      // A folder of this use's own, under RUNNER_TEMP.
      expect(bin.startsWith(join(dir, "tmp", "seshi-bin-"))).toBe(true);
      // Not signed in while the job's steps run: no token anywhere a later step could read.
      expect(read(log)).toBe("--version\nupload --help\n");
      expect(holdingToken(dir)).toEqual([]);
      expect(configsLeft()).toEqual([]);
      // seshi saw a config folder of the action's own, the keychain off and the run's label, and
      // none of the action's inputs.
      expect(read(`${log}.env`)).toContain(`XDG_CONFIG_HOME=${join(dir, "tmp", "seshi-config-")}`);
      expect(read(`${log}.env`)).toContain("SESHI_KEYCHAIN=false");
      expect(read(`${log}.env`)).toContain(
        "SESHI_LABELS__RUN=https://github.com/acme/app/actions/runs/42",
      );
      expect(read(`${log}.env`)).not.toContain("INPUT_");
      expect(read(base.GITHUB_PATH as string)).toBe(`${bin}\n`);
      // Later steps: no uploader of their own, this use's state folder, the run's label.
      const stateHome = state.STATE_state_home as string;
      expect(stateHome.startsWith(join(dir, "tmp", "seshi-state-"))).toBe(true);
      expect(read(`${log}.env`)).toContain(`XDG_STATE_HOME=${stateHome}`);
      expect(read(base.GITHUB_ENV as string)).toBe(
        `SESHI_NO_UPLOADER=1\nXDG_STATE_HOME=${stateHome}\nSESHI_LABELS__RUN=https://github.com/acme/app/actions/runs/42\n`,
      );
      expect(state).toMatchObject({
        STATE_server: "https://seshi.acme.com",
        STATE_agents: "codex,claude-code",
        STATE_folder: base.GITHUB_WORKSPACE,
      });

      writeFileSync(log, "");
      writeFileSync(`${log}.env`, "");
      const post = step("post", { ...base, ...state });
      expect(post.status).toBe(0);
      expect(post.out).toContain("::add-mask::seshi_abc_s3cret");
      expect(post.out).not.toContain("::warning");
      const work = base.GITHUB_WORKSPACE as string;
      const lines = read(log).trimEnd().split("\n");
      // From the very moment the action started.
      const since = new Date(Number(state.STATE_started)).toISOString();
      expect(lines).toEqual([
        "login --server https://seshi.acme.com --token -",
        `upload --since=${since} --in=${work} --agent=codex`,
        `upload --since=${since} --in=${work} --agent=claude-code`,
        "logout --server https://seshi.acme.com",
      ]);
      expect(read(`${log}.stdin`)).toBe("seshi_abc_s3cret");
      // All in one config folder of its own, gone with the token once it signed out.
      const configs = new Set(
        read(`${log}.env`)
          .split("\n")
          .filter((line) => line.startsWith("XDG_CONFIG_HOME=")),
      );
      expect(configs.size).toBe(1);
      expect(
        [...configs][0]?.startsWith(`XDG_CONFIG_HOME=${join(dir, "tmp", "seshi-config-")}`),
      ).toBe(true);
      expect(configsLeft()).toEqual([]);
      expect(holdingToken(join(dir, "tmp"))).toEqual([]);
    });

    it("uploads only from the folder input when one is given, as given", () => {
      // A folder whose name ends in a space is another folder than the one without it.
      const folder = "/srv/checkouts/app ";
      const one = { ...base, INPUT_AGENTS: "", INPUT_FOLDER: folder };
      expect(step("main", one).status).toBe(0);
      expect(stateEnv().STATE_folder).toBe(folder);
      writeFileSync(log, "");
      expect(step("post", { ...one, ...stateEnv() }).status).toBe(0);
      expect(read(log)).toContain(` --in=${folder}\n`);
    });

    function ownSeshi(): string {
      const own = join(dir, "own-bin");
      mkdirSync(own);
      writeFileSync(join(own, "seshi"), STAND_IN, { mode: 0o755 });
      return own;
    }

    it("installs the tag's release even with a seshi on the PATH", () => {
      const own = ownSeshi();
      expect(step("main", { ...base, PATH: `${own}:/usr/bin:/bin` }).status).toBe(0);
      expect(stateEnv().STATE_seshi?.startsWith(join(dir, "tmp", "seshi-bin-"))).toBe(true);
    });

    it("installs the latest release, not a seshi on the PATH, when pinned to a commit with no version", () => {
      writeRelease(join(dir, "site"), "1.2.3", true);
      const own = ownSeshi();
      const main = step("main", {
        ...base,
        PATH: `${own}:/usr/bin:/bin`,
        GITHUB_ACTION_REF: "0123456789abcdef0123456789abcdef01234567",
      });
      expect(main.status).toBe(0);
      expect(main.out).not.toContain("::warning");
      const seshi = stateEnv().STATE_seshi as string;
      expect(seshi.startsWith(join(dir, "tmp", "seshi-bin-"))).toBe(true);
      expect(read(base.GITHUB_PATH as string)).toBe(`${seshi.replace(/\/seshi$/, "")}\n`);
    });

    it("skips sign-in when the installed executable changes between steps", () => {
      expect(step("main", base).status).toBe(0);
      const state = stateEnv();
      writeFileSync(state.STATE_seshi as string, "#!/bin/sh\nexit 0\n");
      const post = step("post", { ...base, ...state });
      expect(post.out).toContain("skipping sign-in");
      expect(read(`${log}.stdin`)).toBe("");
    });

    it("installs and runs seshi with the system's own tools ahead of ones an earlier step put on the PATH", () => {
      const planted = join(dir, "planted");
      mkdirSync(planted);
      const system = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
      const tools = ["sh", "curl", "wget", "tar", "sha256sum", "shasum", "mktemp", "git"];
      // Each tool the system has, and a seshi, which the action never looks for on the PATH.
      const names = [...tools.filter((t) => system.some((d) => existsSync(join(d, t)))), "seshi"];
      for (const name of names) {
        const body = `#!/bin/sh\necho ${name} >> "${planted}.log"\nexit 1\n`;
        writeFileSync(join(planted, name), body, { mode: 0o755 });
      }
      const job = { ...base, PATH: `${planted}:/usr/bin:/bin` };
      const main = step("main", job);
      expect(main.status).toBe(0);
      expect(main.out).not.toContain("::warning");
      expect(step("post", { ...job, ...stateEnv() }).status).toBe(0);
      expect(read(`${log}.stdin`)).toBe("seshi_abc_s3cret");
      expect(read(`${planted}.log`)).toBe("");
      // Installing (its --version), checking, signing in, uploading and signing out; the job's
      // PATH still follows, for a runner whose tools are elsewhere.
      const paths = read(`${log}.path`).trimEnd().split("\n");
      expect(paths.length).toBe(6);
      expect(new Set(paths)).toEqual(new Set([`${system.join(":")}:${job.PATH}`]));
    });

    it("uploads nothing with a seshi from before upload --in, and says to set version", () => {
      const main = step("main", { ...base, FAKE_OLD: "1" });
      expect(main.status).toBe(0);
      expect(main.out).toContain("::warning title=seshi::the seshi installed is too old");
      expect(main.out).toContain("version input to a newer release");
      expect(read(log)).toBe("--version\nupload --help\n");
      expect(Object.keys(stateEnv())).toEqual(["STATE_started"]);
      expect(read(base.GITHUB_PATH as string)).toBe("");
    });

    it("names what failed when seshi upload --help fails, rather than call seshi too old", () => {
      const main = step("main", { ...base, FAKE_HELP_FAIL: "config.toml: line 3: expected '='" });
      expect(main.status).toBe(0);
      expect(main.out).toContain(
        "::warning title=seshi::seshi upload --help exited 2: seshi: config.toml: line 3: expected '='. This job's sessions are not uploaded",
      );
      expect(main.out).not.toContain("too old");
      expect(Object.keys(stateEnv())).toEqual(["STATE_started"]);
    });

    it("links git's config into the config folder it uploads from", () => {
      const git = join(dir, "home/.config/git");
      mkdirSync(git, { recursive: true });
      writeFileSync(join(git, "config"), "[url]\n");
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      expect(step("post", { ...one, ...stateEnv() }).status).toBe(0);
      expect(read(`${log}.config`)).toBe(`no config\ngit linked to ${git}\n`);
    });

    it("gives each use of the action folders of its own", () => {
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      const first = stateEnv();
      writeFileSync(base.GITHUB_STATE as string, "");
      expect(step("main", one).status).toBe(0);
      const second = stateEnv();
      expect(second.STATE_seshi).not.toBe(first.STATE_seshi);
      expect(second.STATE_state_home).not.toBe(first.STATE_state_home);
      // Each end step signs in, uploads and signs out in a config folder of its own.
      const configs = (state: Record<string, string>) => {
        writeFileSync(`${log}.env`, "");
        expect(step("post", { ...one, ...state }).status).toBe(0);
        return new Set(
          read(`${log}.env`)
            .split("\n")
            .filter((line) => line.startsWith("XDG_CONFIG_HOME=")),
        );
      };
      const [a, b] = [configs(first), configs(second)];
      expect(a.size).toBe(1);
      expect(b.size).toBe(1);
      expect([...a][0]).not.toBe([...b][0]);
    });

    it("carries the runner's own seshi settings into the folder it uploads from, and only those", () => {
      const own = join(dir, "home/.config/seshi");
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "config.toml"), '[labels]\nteam = "platform"\n');
      writeFileSync(join(own, "credentials.json"), "{}");
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      expect(step("post", { ...one, ...stateEnv() }).status).toBe(0);
      expect(read(`${log}.config`)).toBe('[labels]\nteam = "platform"\n');
      // Its own sign-in, and the runner's settings; not the runner's sign-in.
      expect(read(`${log}.files`)).toBe("config.toml\nsigned-in\n");
    });

    it("links git's config at the end when a step made it after the start", () => {
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      const state = stateEnv();
      mkdirSync(join(dir, "home/.config/git"), { recursive: true });
      expect(step("post", { ...one, ...state }).status).toBe(0);
      expect(read(`${log}.config`)).toBe(
        `no config\ngit linked to ${join(dir, "home/.config/git")}\n`,
      );
    });

    it("links git's config again at the end when the runner's config folder moved", () => {
      mkdirSync(join(dir, "home/.config/git"), { recursive: true });
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      // A step set XDG_CONFIG_HOME for the rest of the job.
      const moved = join(dir, "moved");
      mkdirSync(join(moved, "git"), { recursive: true });
      const post = step("post", { ...one, ...stateEnv(), XDG_CONFIG_HOME: moved });
      expect(post.status).toBe(0);
      expect(read(`${log}.config`)).toBe(`no config\ngit linked to ${join(moved, "git")}\n`);
    });

    it("drops git's link at the end when the runner's config folder moved to one without git", () => {
      mkdirSync(join(dir, "home/.config/git"), { recursive: true });
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      const moved = join(dir, "moved");
      mkdirSync(moved);
      const post = step("post", { ...one, ...stateEnv(), XDG_CONFIG_HOME: moved });
      expect(post.status).toBe(0);
      expect(read(`${log}.config`)).toBe("no config\n");
    });

    it("uploads by the runner's seshi config as it is when the job ends", () => {
      const own = join(dir, "home/.config/seshi");
      mkdirSync(own, { recursive: true });
      mkdirSync(join(dir, "home/.config/git"));
      writeFileSync(join(own, "config.toml"), '[labels]\nteam = "platform"\n');
      const one = { ...base, INPUT_AGENTS: "" };
      expect(step("main", one).status).toBe(0);
      const state = stateEnv();
      // A later step's `seshi capture off --path` writes the runner's own config.
      const off = '[[capture.paths]]\npath = "/w/app/secrets"\ncapture = false\n';
      writeFileSync(join(own, "config.toml"), off);
      expect(step("post", { ...one, ...state }).status).toBe(0);
      const git = join(dir, "home/.config/git");
      expect(read(`${log}.config`)).toBe(`${off}git linked to ${git}\n`);
      // A config the runner no longer has isn't carried over either.
      writeFileSync(base.GITHUB_STATE as string, "");
      writeFileSync(`${log}.config`, "");
      expect(step("main", one).status).toBe(0);
      rmSync(join(own, "config.toml"));
      const post = step("post", { ...one, ...stateEnv() });
      expect(post.out).not.toContain("::warning");
      expect(read(`${log}.config`)).toBe(`no config\ngit linked to ${git}\n`);
    });

    it("uploads nothing, and signs in to nothing, when it can't copy the runner's config at the end", () => {
      expect(step("main", base).status).toBe(0);
      // Not a file it can copy.
      mkdirSync(join(dir, "home/.config/seshi/config.toml"), { recursive: true });
      writeFileSync(log, "");
      const post = step("post", { ...base, ...stateEnv() });
      expect(post.status).toBe(0);
      expect(post.out).toContain("could not copy the runner's seshi config");
      expect(post.out).toContain("so it uploads nothing");
      expect(read(log)).toBe("");
      expect(configsLeft()).toEqual([]);
    });

    it("signs in, uploads and signs out with its own server and sign-in, whatever SESHI_SERVER and SESHI_TOKEN the job set", () => {
      const job = { SESHI_SERVER: "https://other.example", SESHI_TOKEN: "seshi_runner_token" };
      expect(step("main", { ...base, ...job }).status).toBe(0);
      const state = stateEnv();
      step("post", { ...base, ...state, ...job });
      expect(read(`${log}.env`)).not.toContain("SESHI_TOKEN");
      const seen = read(`${log}.env`)
        .split("\n")
        .filter((l) => l.startsWith("SESHI_SERVER="));
      expect(seen.length).toBeGreaterThanOrEqual(4);
      expect(new Set(seen)).toEqual(new Set(["SESHI_SERVER=https://seshi.acme.com"]));
    });

    it("checks its inputs before it signs in", () => {
      for (const [name, value, message] of [
        ["INPUT_SERVER", "https://seshi.\nacme.com", "https URL"],
        ["INPUT_SERVER", "http://seshi.acme.com", "https URL"],
        ["INPUT_AGENTS", "codex; rm", "agent names"],
        ["INPUT_FOLDER", "/w/app\n/etc", "line break"],
      ] as const) {
        writeFileSync(base.GITHUB_STATE as string, "");
        const main = step("main", { ...base, [name]: value });
        expect(main.status).toBe(0);
        expect(main.out).toContain(message);
        expect(read(log)).toBe("");
        expect(Object.keys(stateEnv())).toEqual(["STATE_started"]);
      }
    });

    it("escapes the token it masks", () => {
      const main = step("main", { ...base, INPUT_TOKEN: "seshi_abc_50%off" });
      expect(main.out).toContain("::add-mask::seshi_abc_50%25off\n");
    });

    it("warns and uploads nothing without a token, as on a fork's pull request", () => {
      const main = step("main", { ...base, INPUT_TOKEN: "" });
      expect(main.status).toBe(0);
      expect(main.out).toContain("::warning title=seshi::no token");
      expect(Object.keys(stateEnv())).toEqual(["STATE_started"]);
      // Hooks still leave the job's sessions alone rather than send them as the runner's.
      expect(read(base.GITHUB_ENV as string)).toMatch(/^SESHI_NO_UPLOADER=1\nXDG_STATE_HOME=.+\n$/);
      const post = step("post", { ...base, ...stateEnv() });
      expect(post.status).toBe(0);
      expect(read(log)).toBe("");
    });

    it("warns when seshi already captures sessions on the runner's account", () => {
      const own = join(dir, "home", ".local", "state", "seshi");
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "state.json"), "{}");
      const main = step("main", base);
      expect(main.status).toBe(0);
      expect(main.out).toContain("::warning title=seshi::seshi already captures sessions");
      // It still goes on: the warning is for whoever runs the runner.
      expect(Object.keys(stateEnv())).toContain("STATE_server");
      // An earlier use's state folder in this job, with its hooks' state, is not the account's.
      const earlier = join(dir, "tmp", "seshi-state-x");
      mkdirSync(join(earlier, "seshi"), { recursive: true });
      writeFileSync(join(earlier, "seshi", "state.json"), "{}");
      writeFileSync(base.GITHUB_STATE as string, "");
      const again = step("main", {
        ...base,
        HOME: join(dir, "other-home"),
        XDG_STATE_HOME: earlier,
      });
      expect(again.out).not.toContain("already captures");
    });

    it("installs nothing from a mirror reached in the clear", () => {
      const main = step("main", { ...base, "INPUT_BASE-URL": "http://mirror.acme.com/seshi" });
      expect(main.status).toBe(0);
      expect(main.out).toContain("base-url takes");
      expect(read(log)).toBe("");
      expect(Object.keys(stateEnv())).toEqual(["STATE_started"]);
    });

    it("warns and uploads nothing for a version that is not X.Y.Z", () => {
      const main = step("main", { ...base, INPUT_VERSION: "latest" });
      expect(main.status).toBe(0);
      expect(main.out).toContain("version takes X.Y.Z");
      expect(read(log)).toBe("");
    });

    it("uploads nothing, and signs in to nothing, when the folder to upload from was lost", () => {
      expect(step("main", base).status).toBe(0);
      // Saved folder first and server last, so a write cut short loses the server instead.
      const names = read(base.GITHUB_STATE as string)
        .split("\n")
        .filter(Boolean)
        .map((line) => line.slice(0, line.indexOf("=")));
      expect(names).toEqual([
        "started",
        "folder",
        "agents",
        "seshi",
        "sha256",
        "state_home",
        "server",
      ]);
      writeFileSync(log, "");
      const { STATE_folder: _, ...state } = stateEnv();
      const post = step("post", { ...base, ...state });
      expect(post.status).toBe(0);
      expect(post.out).toContain("lost the folder to upload from");
      expect(read(log)).toBe("");
    });

    it("uploads nothing when the end step has no token", () => {
      expect(step("main", base).status).toBe(0);
      writeFileSync(log, "");
      const post = step("post", { ...base, ...stateEnv(), INPUT_TOKEN: "" });
      expect(post.status).toBe(0);
      expect(post.out).toContain("had no token when the job ended");
      expect(read(log)).toBe("");
    });

    it("signs out and deletes its config folder, token and all, when signing in fails partway", () => {
      expect(step("main", base).status).toBe(0);
      writeFileSync(log, "");
      const post = step("post", { ...base, ...stateEnv(), FAKE_LOGIN_EXIT: "1" });
      expect(post.status).toBe(0);
      expect(post.out).toContain("did not sign in");
      expect(read(log)).toBe(
        "login --server https://seshi.acme.com --token -\nlogout --server https://seshi.acme.com\n",
      );
      expect(configsLeft()).toEqual([]);
      expect(holdingToken(join(dir, "tmp"))).toEqual([]);
    });

    it("deletes its config folder even when signing out fails", () => {
      expect(step("main", base).status).toBe(0);
      const post = step("post", { ...base, ...stateEnv(), FAKE_LOGOUT_EXIT: "1" });
      expect(post.status).toBe(0);
      expect(read(log)).toContain("logout --server https://seshi.acme.com");
      expect(configsLeft()).toEqual([]);
      expect(holdingToken(join(dir, "tmp"))).toEqual([]);
    });

    it("warns, and still signs out, when an upload fails", () => {
      expect(step("main", base).status).toBe(0);
      writeFileSync(log, "");
      const post = step("post", { ...base, ...stateEnv(), FAKE_UPLOAD_EXIT: "7" });
      expect(post.status).toBe(0);
      expect(post.out).toContain("::warning title=seshi::seshi upload --since");
      expect(post.out).toContain("exited 7");
      expect(read(log)).toContain("logout --server https://seshi.acme.com");
      expect(configsLeft()).toEqual([]);
    });
  },
);
