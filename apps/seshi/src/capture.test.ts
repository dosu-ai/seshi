/** The app's capture wiring: the lazy agent registry, CLI config edits, service entries, how
 * the binary starts itself, and `seshi capture`'s argument handling. */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { acquireUploaderLock, capturePaths } from "@seshi/capture";
import { capturesOf, SKILL_MARKER } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySecrets } from "./account/secrets";
import { allCaptureAgents, CAPTURE_AGENTS, captureAgent } from "./capture-agents";
import { rulePath, setCapturePath, setTableKey } from "./capture-config";
import {
  installService,
  launchdPlist,
  serviceEntry,
  serviceInstalled,
  systemdUnit,
  uninstallService,
  windowsTaskCommand,
} from "./capture-service";
import { EXIT } from "./cli/exit";
import { hookCommand, inNpxCache, isCompiled, selfCommand } from "./cli/spawn";
import {
  type CaptureAgentPlan,
  type CaptureInstallPlan,
  parseCaptureArgs,
  planCaptureInstall,
  resolveSession,
} from "./commands/capture";
import { pathsOf } from "./commands/capture-host";
import {
  accountFiles,
  accountFingerprint,
  reopened,
  waitForLock,
  watchAccount,
} from "./commands/daemon";
import type { CommandContext } from "./commands/index";
import { INTEGRATIONS } from "./integrations";
import { main } from "./main";

describe("the capture agents", () => {
  it("are the integration registry's, loaded one at a time", async () => {
    const fromRegistry = capturesOf(INTEGRATIONS);
    expect(Object.keys(CAPTURE_AGENTS).sort()).toEqual(fromRegistry.map((a) => a.name).sort());
    for (const agent of await allCaptureAgents()) {
      expect(fromRegistry).toContain(agent);
    }
    expect(captureAgent("toString")).toBeUndefined();
    expect((await captureAgent("codex"))?.format).toBe("codex");
  });
});

describe("editing the CLI config", () => {
  it("sets a key in a table, adding the table where it is valid", () => {
    expect(setTableKey("", "capture", "enabled", "false")).toBe("[capture]\nenabled = false\n");
    expect(setTableKey('server = "x"\n', "capture", "enabled", "false")).toBe(
      'server = "x"\n\n[capture]\nenabled = false\n',
    );
    expect(
      setTableKey(
        "[capture]\nenabled = true\n[other]\nenabled = 1\n",
        "capture",
        "enabled",
        "false",
      ),
    ).toBe("[capture]\nenabled = false\n[other]\nenabled = 1\n");
    expect(setTableKey("[capture] # mine\nremotes = []\n", "capture", "enabled", "false")).toBe(
      "[capture] # mine\nenabled = false\nremotes = []\n",
    );
    // Before an array of sub-tables, so [capture] is not defined after [[capture.paths]].
    expect(
      setTableKey(
        '[[capture.paths]]\npath = "/a"\ncapture = false\n',
        "capture",
        "enabled",
        "true",
      ),
    ).toBe('[capture]\nenabled = true\n\n[[capture.paths]]\npath = "/a"\ncapture = false\n');
  });

  it("sets a folder rule in place, or adds one", () => {
    const same = (a: string, b: string) => a === b;
    const text =
      '[[capture.paths]]\npath = "~/a"\ncapture = true\n\n[[capture.paths]]\npath = "~/b"\n';
    expect(setCapturePath(text, "~/a", false, same)).toBe(
      '[[capture.paths]]\npath = "~/a"\ncapture = false\n\n[[capture.paths]]\npath = "~/b"\n',
    );
    expect(setCapturePath(text, "~/b", false, same)).toContain('path = "~/b"\ncapture = false');
    expect(setCapturePath("", "/c", true, same)).toBe(
      '[[capture.paths]]\npath = "/c"\ncapture = true\n',
    );
    expect(rulePath("/home/me/code", "/home/me", "linux")).toBe("~/code");
    expect(rulePath("/home/me", "/home/me", "linux")).toBe("~");
    expect(rulePath("/srv/x", "/home/me", "linux")).toBe("/srv/x");
    expect(rulePath("/home/mexico", "/home/me", "linux")).toBe("/home/mexico");
    // Windows: either slash, any case, and `~/` with forward slashes, which expandTilde takes.
    expect(rulePath("C:\\Users\\Me\\code\\app", "C:\\Users\\me", "win32")).toBe("~/code/app");
    expect(rulePath("c:/users/me", "C:\\Users\\Me", "win32")).toBe("~");
    expect(rulePath("D:\\work", "C:\\Users\\me", "win32")).toBe("D:\\work");
  });
});

describe("service entries", () => {
  let home: string;
  let calls: string[][];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-service-"));
    calls = [];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const context = (platform: NodeJS.Platform, code = 0) => ({
    home,
    platform,
    command: ["/Applications/Se shi/seshi"],
    logFile: "/tmp/log",
    exec: async (words: string[]) => {
      calls.push(words);
      return { code, output: code === 0 ? "" : "boom" };
    },
  });

  it("wait for the running uploader's lock instead of exiting (--keep-alive)", async () => {
    const paths = capturePaths({ env: {}, home, platform: "linux" });
    const held = acquireUploaderLock(paths);
    expect(held).not.toBeNull();
    const waiting = waitForLock(paths, new AbortController().signal, 5);
    setTimeout(() => held?.release(), 30);
    const taken = await waiting;
    expect(taken?.held()).toBe(true);
    // Stopped while waiting: no lock, no hang.
    const stop = new AbortController();
    const stopped = waitForLock(paths, stop.signal, 10_000);
    stop.abort();
    expect(await stopped).toBeNull();
    taken?.release();
  });

  it("writes them for each OS, quoting what needs quoting", () => {
    expect(launchdPlist(["/a&b/seshi"], "/l")).toContain("<string>/a&amp;b/seshi</string>");
    expect(systemdUnit(["/opt/se shi"])).toContain('ExecStart="/opt/se shi" daemon --keep-alive');
    expect(windowsTaskCommand(["C:\\Program Files\\seshi.exe"])).toBe(
      '"C:\\Program Files\\seshi.exe" daemon --keep-alive',
    );
  });

  it("carry the folders' variables the hooks see, and name the settings they cannot", async () => {
    const env = {
      XDG_STATE_HOME: "/home/a/state",
      XDG_CONFIG_HOME: "/home/a/100%cfg",
      CLAUDE_CONFIG_DIR: "/home/a/claude",
      SESHI_USER: "alice@acme.com",
      SESHI_SESSION_ID: "s1",
      PATH: "/usr/bin",
    };
    const mac = await installService({ ...context("darwin"), env });
    const plist = readFileSync(mac.entry, "utf8");
    expect(plist).toContain(
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>XDG_STATE_HOME</key>\n    <string>/home/a/state</string>",
    );
    expect(plist).not.toContain("SESHI_USER");
    expect(plist).not.toContain("alice");
    expect(mac.notes).toEqual([expect.stringMatching(/^SESHI_USER is set here, but the service/)]);

    const linux = await installService({ ...context("linux"), env });
    const unit = readFileSync(linux.entry, "utf8");
    expect(unit).toContain('Environment="XDG_STATE_HOME=/home/a/state"\n');
    expect(unit).toContain('Environment="XDG_CONFIG_HOME=/home/a/100%%cfg"\n');
    // The agent's folder the sweep looks in moves with it too.
    expect(unit).toContain('Environment="CLAUDE_CONFIG_DIR=/home/a/claude"\n');
    expect(unit).not.toContain("alice");

    // Windows keeps seshi's folders in the profile the task has, and a task carries nothing:
    // a moved agent folder is named, as a setting is.
    const windows = await installService({ ...context("win32"), env });
    expect(windows.notes).toEqual([
      expect.stringMatching(/^CLAUDE_CONFIG_DIR is set here/),
      expect.stringMatching(/^SESHI_USER is set here/),
    ]);
    expect(systemdUnit(["/opt/seshi"])).not.toContain("Environment=");
    expect(launchdPlist(["/opt/seshi"], "/l")).not.toContain("EnvironmentVariables");
  });

  it("carries Oh My Pi's renamed folder, PI_CONFIG_DIR, to the service's sweep", async () => {
    const env = { PI_CONFIG_DIR: ".work-omp" };
    const unit = readFileSync((await installService({ ...context("linux"), env })).entry, "utf8");
    expect(unit).toContain('Environment="PI_CONFIG_DIR=.work-omp"\n');
    const windows = await installService({ ...context("win32"), env });
    expect(windows.notes).toEqual([expect.stringMatching(/^PI_CONFIG_DIR is set here/)]);
  });

  it("carries Oh My Pi's profile, an empty OMP_PROFILE included, which overrides PI_PROFILE", async () => {
    const unitFor = async (env: Record<string, string>) =>
      readFileSync((await installService({ ...context("linux"), env })).entry, "utf8");
    expect(await unitFor({ OMP_PROFILE: "work" })).toContain('Environment="OMP_PROFILE=work"\n');
    const legacy = await unitFor({ OMP_PROFILE: "", PI_PROFILE: "old" });
    expect(legacy).toContain('Environment="OMP_PROFILE="\n');
    expect(legacy).toContain('Environment="PI_PROFILE=old"\n');
    expect(await unitFor({ PI_PROFILE: "" })).not.toContain("PI_PROFILE");
  });

  it("carries the grok CLI's moved folder, GROK_HOME, to the service's sweep", async () => {
    const env = { GROK_HOME: "/home/a/grok" };
    const unit = readFileSync((await installService({ ...context("linux"), env })).entry, "utf8");
    expect(unit).toContain('Environment="GROK_HOME=/home/a/grok"\n');
    const windows = await installService({ ...context("win32"), env });
    expect(windows.notes).toEqual([expect.stringMatching(/^GROK_HOME is set here/)]);
  });

  it("carries the variables pi, Devin and OpenCode find their sessions by", async () => {
    const env = {
      XDG_DATA_HOME: "/home/a/data",
      PI_CODING_AGENT_DIR: "/home/a/pi",
      PI_CODING_AGENT_SESSION_DIR: "/home/a/pi-sessions",
      DEVIN_SESSIONS_DIR: "/home/a/devin",
      OPENCODE_DB: "/home/a/opencode.db",
    };
    const unit = readFileSync((await installService({ ...context("linux"), env })).entry, "utf8");
    for (const [name, value] of Object.entries(env)) {
      expect(unit).toContain(`Environment="${name}=${value}"\n`);
    }
    // Windows: a task carries nothing, so each is named; OpenCode reads XDG_DATA_HOME there too.
    const windows = await installService({ ...context("win32"), env });
    expect(windows.notes).toEqual(
      Object.keys(env).map((name) => expect.stringMatching(new RegExp(`^${name} is set here`))),
    );
  });

  it("installs and removes a launchd agent", async () => {
    const report = await installService(context("darwin"));
    expect(report).toMatchObject({ changed: true, problems: [] });
    expect(readFileSync(report.entry, "utf8")).toContain(
      "<string>/Applications/Se shi/seshi</string>",
    );
    expect(calls).toEqual([
      ["launchctl", "unload", report.entry],
      ["launchctl", "load", "-w", report.entry],
    ]);
    expect(await serviceInstalled(context("darwin"))).toBe(true);
    await uninstallService(context("darwin"));
    expect(existsSync(report.entry)).toBe(false);
  });

  it("installs a systemd user unit and restarts it, so a reinstall takes effect", async () => {
    await installService(context("linux"));
    expect(calls).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "seshi-uploader.service"],
      ["systemctl", "--user", "restart", "seshi-uploader.service"],
    ]);
  });

  it("installs and removes a systemd user unit, reporting a failed command", async () => {
    const report = await installService(context("linux", 1));
    expect(report.problems).toEqual([
      "systemctl --user daemon-reload exited 1: boom",
      "systemctl --user enable seshi-uploader.service exited 1: boom",
      "systemctl --user restart seshi-uploader.service exited 1: boom",
    ]);
    expect(existsSync(join(home, ".config", "systemd", "user", "seshi-uploader.service"))).toBe(
      true,
    );
    expect((await uninstallService(context("linux"))).changed).toBe(true);
    expect((await uninstallService(context("linux"))).changed).toBe(false);
  });

  it("installs and removes a Task Scheduler task", async () => {
    await installService(context("win32"));
    expect(calls[0]?.slice(0, 7)).toEqual([
      "schtasks",
      "/Create",
      "/F",
      "/SC",
      "ONLOGON",
      "/TN",
      "seshi-uploader",
    ]);
    expect(await serviceInstalled(context("win32"))).toBe(true);
    await uninstallService(context("win32"));
    expect(calls.at(-1)).toEqual(["schtasks", "/Delete", "/F", "/TN", "seshi-uploader"]);
  });
});

describe("a running uploader", () => {
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it("notices a sign-in, init or capture install that changes the account's files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-account-"));
    try {
      const account = { cliFile: join(dir, "config.toml"), dir };
      const files = accountFiles(account);
      expect(files).toEqual([
        join(dir, "config.toml"),
        join(dir, "logins.json"),
        join(dir, "credentials.json"),
      ]);
      const seen = accountFingerprint(files);
      let changed: string | undefined;
      const watch = watchAccount(account, 5, seen, (now) => {
        changed = now;
      });
      writeFileSync(join(dir, "logins.json"), "{}\n");
      await until(() => changed !== undefined);
      watch.stop();
      expect(changed).toBe(accountFingerprint(files));
      expect(changed).not.toBe(seen);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not count the uploader's own session renewal as a change", () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-account-"));
    try {
      const files = accountFiles({ cliFile: join(dir, "config.toml"), dir });
      const logins = (expires: string) =>
        JSON.stringify({
          schema: "seshi/logins/1",
          logins: {
            "https://s.example": {
              server: "https://s.example",
              mode: "oidc",
              session: { issued_at: expires, expires_at: expires },
              generation: `renewed-${expires}`,
              signed_in_at: "2026-12-01T00:00:00Z",
            },
          },
        });
      const secrets = (session: string) =>
        JSON.stringify({ schema: "seshi/secrets/1", secrets: { "s:session": session } });
      writeFileSync(join(dir, "logins.json"), logins("2026-12-01T01:00:00Z"));
      writeFileSync(join(dir, "credentials.json"), secrets("old"));
      const before = accountFingerprint(files);
      writeFileSync(join(dir, "logins.json"), logins("2026-12-01T02:00:00Z"));
      writeFileSync(join(dir, "credentials.json"), secrets("renewed"));
      expect(accountFingerprint(files)).toBe(before);
      writeFileSync(join(dir, "config.toml"), 'server = "https://other.example"\n');
      expect(accountFingerprint(files)).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps its settings when the new ones cannot be opened", async () => {
    const lines: string[] = [];
    let closed = 0;
    const current = { name: "old", close: async () => void closed++ };
    const kept = await reopened(
      current,
      async () => {
        throw new Error("config.toml: bad TOML");
      },
      (line) => lines.push(line),
    );
    expect(kept).toBe(current);
    expect(closed).toBe(0);
    expect(lines[0]).toContain("could not use it (config.toml: bad TOML)");
    const next = { name: "new", close: async () => {} };
    expect(
      await reopened(
        current,
        async () => next,
        (line) => lines.push(line),
      ),
    ).toBe(next);
    expect(closed).toBe(1);
  });
});

describe("starting seshi again", () => {
  it("tells the compiled binary from bun running the source", () => {
    expect(isCompiled(["/usr/local/bin/seshi", "/$bunfs/root/seshi"], "/usr/local/bin/seshi")).toBe(
      true,
    );
    expect(isCompiled(["C:\\seshi.exe", "B:\\~BUN\\root\\seshi"], "C:\\seshi.exe")).toBe(true);
    expect(isCompiled(["/opt/bun", "/repo/apps/seshi/src/main.ts"], "/opt/bun")).toBe(false);
    expect(selfCommand(["/opt/bun", "/repo/main.ts"], "/opt/bun")).toEqual([
      "/opt/bun",
      "/repo/main.ts",
    ]);
    expect(selfCommand(["/bin/seshi", "/$bunfs/root/seshi"], "/bin/seshi")).toEqual(["/bin/seshi"]);
  });

  it("writes hooks with the binary's absolute path, or seshi from the PATH", () => {
    expect(hookCommand(["/opt/seshi/seshi", "/$bunfs/root/seshi"], "/opt/seshi/seshi")).toEqual([
      "/opt/seshi/seshi",
    ]);
    expect(hookCommand(["/opt/bun", "/repo/main.ts"], "/opt/bun")).toEqual(["seshi"]);
    // Installed from npm: the platform package's binary, not the Node launcher.
    const npm = "/usr/lib/node_modules/seshi/node_modules/@seshi/cli-linux-x64/bin/seshi";
    expect(hookCommand([npm, "/$bunfs/root/seshi"], npm)).toEqual([npm]);
    const exe = "C:\\npm\\node_modules\\@seshi\\cli-windows-x64\\bin\\seshi.exe";
    expect(hookCommand([exe, "B:\\~BUN\\root\\seshi"], exe)).toEqual([exe]);
  });

  it("knows a binary in npx's cache, which npx may delete", () => {
    expect(
      inNpxCache("/home/me/.npm/_npx/0a1b2c/node_modules/@seshi/cli-linux-x64/bin/seshi"),
    ).toBe(true);
    expect(inNpxCache("C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\0a1b\\seshi.exe")).toBe(
      true,
    );
    expect(inNpxCache("/usr/lib/node_modules/@seshi/cli-linux-x64/bin/seshi")).toBe(false);
    expect(inNpxCache("seshi")).toBe(false);
  });
});

describe("seshi capture install --dry-run", () => {
  let home: string;
  let executed: string[][];
  // Every folder seshi and the agents use, under the home folder on every platform.
  const env = () => ({
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: at("config"),
    XDG_STATE_HOME: at(".local", "state"),
    APPDATA: at("config"),
    LOCALAPPDATA: at("AppData", "Local"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    SESHI_NO_UPLOADER: "1",
  });
  const seshi = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      env: env(),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      integrations: async () => INTEGRATIONS,
      secrets: new MemorySecrets(),
      spawn: async () => {},
      exec: async (words) => {
        executed.push(words);
        return { code: 0, output: "" };
      },
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const context = (): CommandContext => ({
    argv: [],
    env: env(),
    stdout: () => {},
    stderr: () => {},
    integrations: async () => INTEGRATIONS,
  });
  const at = (...parts: string[]) => join(home, ...parts);
  const COMMAND = ["/opt/seshi"];
  const statePath = () => pathsOf(context()).paths.state;
  const rulesPath = () => pathsOf(context()).paths.rules;
  const legacy = () => at(".claude", "skills", "seshi");

  /** Every folder and file under the home folder, a file with its text. */
  const tree = (): Record<string, string> =>
    Object.fromEntries(
      (readdirSync(home, { recursive: true }) as string[]).map((p) => {
        const path = join(home, p);
        return [path, statSync(path).isDirectory() ? "<folder>" : readFileSync(path, "utf8")];
      }),
    );

  /** The files that differ between two trees, as a plan names what it does to them. */
  const changes = (before: Record<string, string>, after: Record<string, string>) =>
    [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((p) => before[p] !== "<folder>" && after[p] !== "<folder>")
      .filter((p) => before[p] !== after[p])
      .map((p) => [
        p,
        before[p] === undefined ? "create" : after[p] === undefined ? "remove" : "modify",
      ])
      .sort();

  const planned = (plan: CaptureInstallPlan) =>
    plan.agents
      .flatMap((a) => a.files)
      .filter((f) => f.action !== "unchanged")
      .map((f) => [f.path, f.action])
      .sort();

  /** A machine with every agent, each with something of its own seshi must keep. */
  function everyAgent(): void {
    mkdirSync(legacy(), { recursive: true });
    writeFileSync(
      at(".claude", "settings.json"),
      JSON.stringify({ statusLine: { type: "command", command: "my-line" } }),
    );
    writeFileSync(join(legacy(), "SKILL.md"), `${SKILL_MARKER}\n`);
    writeFileSync(join(legacy(), "notes.md"), "mine\n");
    mkdirSync(at(".codex"));
    mkdirSync(at("config", "amp"), { recursive: true });
    mkdirSync(at(".copilot"));
    mkdirSync(at(".factory"));
    writeFileSync(
      at(".factory", "settings.json"),
      JSON.stringify({ statusLine: { command: "droid-line" } }),
    );
    mkdirSync(at(".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(at(".codex", "config.toml"), 'model = "o3"\nnotify = ["say", "hi"]\n');
    mkdirSync(at(".cursor"));
    writeFileSync(
      at(".cursor", "cli-config.json"),
      JSON.stringify({ statusLine: { type: "command", command: "cursor-line" } }),
    );
    mkdirSync(at("config", "opencode"), { recursive: true });
    writeFileSync(at("config", "opencode", "cli.json"), JSON.stringify({ plugins: [] }));
    mkdirSync(at("config", "devin"), { recursive: true });
    mkdirSync(at(".grok"));
    mkdirSync(at(".pi", "agent"), { recursive: true });
    mkdirSync(at(".omp", "agent"), { recursive: true });
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-dry-run-"));
    executed = [];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("says what install would change, writing nothing: no agent file, state, rules or service", async () => {
    everyAgent();
    const before = tree();
    const run = await seshi([
      "capture",
      "install",
      "--dry-run",
      "--service",
      "--json",
      "--command",
      COMMAND.join(" "),
    ]);
    expect(run.code, run.err).toBe(0);
    expect(tree()).toEqual(before);
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(rulesPath())).toBe(false);
    expect(executed).toEqual([]);
    const report = JSON.parse(run.out);
    expect(report).toMatchObject({
      dry_run: true,
      skipped: [],
      state: { path: statePath(), action: "create" },
      command: COMMAND,
      service: { planned: true },
    });
    expect(report.agents.map((a: CaptureAgentPlan) => a.agent)).toEqual([
      "amp",
      "antigravity",
      "claude-code",
      "codex",
      "copilot-cli",
      "cursor",
      "devin",
      "droid",
      "grok",
      "omp",
      "opencode",
      "pi",
    ]);

    const human = await seshi(["capture", "install", "--dry-run", "--command", COMMAND.join(" ")]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("nothing was changed");
    expect(human.out).toContain(`remove    ${join(legacy(), "SKILL.md")}`);
    expect(tree()).toEqual(before);
  });

  it("plans every file install writes or removes, across every agent", async () => {
    everyAgent();
    const before = tree();
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(tree()).toEqual(before);
    expect(plan.agents.filter((a) => a.error !== undefined)).toEqual([]);
    expect(plan.stateExists).toBe(false);

    const run = await seshi(["capture", "install", "--command", COMMAND.join(" ")]);
    expect(run.code, run.err).toBe(0);
    const written = changes(before, tree()).filter(([p]) => p !== statePath());
    expect(written).toEqual(planned(plan));
    for (const path of [
      at(".claude", "seshi-statusline.json"),
      at(".codex", "hooks.json"),
      at(".cursor", "cli-config.json"),
      at(".cursor", "seshi-statusline.json"),
      at(".factory", "settings.local.json"),
      at(".factory", "seshi-statusline.json"),
      at("config", "opencode", "cli.json"),
      at(".pi", "agent", "extensions", "seshi.ts"),
      at("config", "amp", "plugins", "seshi.ts"),
    ]) {
      expect(written.map(([p]) => p)).toContain(path);
    }
    expect(existsSync(statePath())).toBe(true);
    expect(existsSync(rulesPath())).toBe(false);

    // Installed: a plan now changes nothing, and the state is there to modify.
    const again = await planCaptureInstall(context(), { command: COMMAND });
    expect(planned(again)).toEqual([]);
    expect(again.stateExists).toBe(true);
  });

  it("keeps a file someone put in the old skill folder, on install and on uninstall", async () => {
    everyAgent();
    expect((await seshi(["capture", "install", "claude-code"])).code).toBe(0);
    expect(existsSync(join(legacy(), "SKILL.md"))).toBe(false);
    expect(readFileSync(join(legacy(), "notes.md"), "utf8")).toBe("mine\n");
    writeFileSync(join(legacy(), "SKILL.md"), `${SKILL_MARKER}\n`);
    expect((await seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
    expect(existsSync(join(legacy(), "SKILL.md"))).toBe(false);
    expect(readFileSync(join(legacy(), "notes.md"), "utf8")).toBe("mine\n");
  });

  it("reports an agent whose config it cannot read, and plans the others", async () => {
    everyAgent();
    writeFileSync(at(".cursor", "hooks.json"), "{ broken");
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    const cursor = plan.agents.find((a) => a.agent === "cursor");
    expect(cursor?.error).toContain("not valid JSON");
    expect(cursor?.files).toEqual([]);
    expect(plan.agents.filter((a) => a.error === undefined)).toHaveLength(11);

    const before = tree();
    const run = await seshi(["capture", "install", "--dry-run", "--json"]);
    expect(run.code).toBe(EXIT.failure);
    expect(tree()).toEqual(before);
    const report = JSON.parse(run.out);
    expect(report.agents.find((a: CaptureAgentPlan) => a.agent === "cursor").error).toContain(
      "not valid JSON",
    );
    expect((await seshi(["capture", "install", "--dry-run"])).out).toContain("not install cursor");
  });

  it("stops at a state it cannot read, in a plan, a dry run and install, writing nothing", async () => {
    everyAgent();
    mkdirSync(join(statePath(), ".."), { recursive: true });
    writeFileSync(statePath(), "{ broken");
    const before = tree();
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(plan.stateError).toContain(statePath());
    expect(plan.stateAction).toBe("unchanged");
    expect(plan.agents.filter((a) => a.error !== undefined)).toEqual([]);

    const preview = await seshi(["capture", "install", "--dry-run", "--json"]);
    expect(preview.code).toBe(EXIT.config);
    expect(JSON.parse(preview.out).state).toMatchObject({
      action: "unchanged",
      error: expect.stringContaining("cannot be read"),
    });
    const human = await seshi(["capture", "install", "--dry-run"]);
    expect(human.code).toBe(EXIT.config);
    expect(human.out).toContain("would stop before changing anything");
    expect(human.out).toContain("state unreadable");
    expect(tree()).toEqual(before);

    const run = await seshi(["capture", "install", "--command", COMMAND.join(" ")]);
    expect(run.code).toBe(EXIT.config);
    expect(tree()).toEqual(before);
    expect(executed).toEqual([]);
  });

  it("rewrites no file a reinstall would leave as it is, the state included", async () => {
    everyAgent();
    expect((await seshi(["capture", "install", "--command", COMMAND.join(" ")])).code).toBe(0);
    const stamps = () =>
      Object.fromEntries(
        (readdirSync(home, { recursive: true }) as string[])
          .map((p) => join(home, p))
          .filter((p) => statSync(p).isFile())
          .map((p) => [p, [statSync(p).ino, statSync(p).mtimeMs]]),
      );
    const before = stamps();
    expect(Object.keys(before)).toContain(statePath());
    expect((await planCaptureInstall(context(), { command: COMMAND })).stateAction).toBe(
      "unchanged",
    );
    const again = await seshi(["capture", "install", "--json", "--command", COMMAND.join(" ")]);
    expect(again.code, again.err).toBe(0);
    expect(stamps()).toEqual(before);
    for (const r of JSON.parse(again.out).installed) expect(r.changed).toEqual([]);
    const human = await seshi(["capture", "install", "pi", "--command", COMMAND.join(" ")]);
    expect(human.out).toContain("installed pi (already up to date)");
  });

  it("leaves the state alone when no agent was installed", async () => {
    mkdirSync(at(".cursor"));
    writeFileSync(at(".cursor", "hooks.json"), "{ broken");
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(plan.stateAction).toBe("unchanged");
    const run = await seshi(["capture", "install", "--json", "--command", COMMAND.join(" ")]);
    expect(run.code).toBe(EXIT.failure);
    expect(JSON.parse(run.out).failed).toEqual([
      { agent: "cursor", error: expect.stringContaining("not valid JSON") },
    ]);
    expect(existsSync(statePath())).toBe(false);
  });

  it("uninstalls grok, and counts its hooks, when its config.toml can't be read", async () => {
    mkdirSync(at(".grok"));
    const install = await seshi(["capture", "install", "grok", "--command", COMMAND.join(" ")]);
    expect(install.code, install.err).toBe(0);
    writeFileSync(at(".grok", "config.toml"), "[ui.status_line\n");
    const status = await seshi(["capture", "status", "--json"]);
    const grok = JSON.parse(status.out).agents.find((a: { agent: string }) => a.agent === "grok");
    expect(grok).toMatchObject({ installed: true });
    expect(grok.status.notes.join("\n")).toContain("seshi's status line is not checked");
    const run = await seshi(["capture", "uninstall", "grok"]);
    expect(run.code, run.err).toBe(0);
    expect(existsSync(at(".grok", "hooks", "seshi.json"))).toBe(false);
  });

  it("reports an OpenCode TUI config that is not JSON, in a plan and in install, writing nothing for it", async () => {
    mkdirSync(at("config", "opencode"), { recursive: true });
    mkdirSync(at(".pi", "agent"), { recursive: true });
    writeFileSync(at("config", "opencode", "tui.json"), '{ "plugin": [');
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(plan.agents.find((a) => a.agent === "opencode")?.error).toContain("not valid JSON");
    const preview = await seshi([
      "capture",
      "install",
      "--dry-run",
      "--command",
      COMMAND.join(" "),
    ]);
    expect(preview.code).toBe(EXIT.failure);
    expect(preview.out).toContain("not install opencode");

    const run = await seshi(["capture", "install", "--json", "--command", COMMAND.join(" ")]);
    expect(run.code).toBe(EXIT.failure);
    const report = JSON.parse(run.out);
    expect(report.installed.map((r: { agent: string }) => r.agent)).toEqual(["pi"]);
    expect(report.failed).toEqual([
      { agent: "opencode", error: expect.stringContaining("not valid JSON") },
    ]);
    expect(readdirSync(at("config", "opencode"))).toEqual(["tui.json"]);
  });

  it("names the service entry --service would add, running nothing", async () => {
    mkdirSync(at(".pi", "agent"), { recursive: true });
    const entry = serviceEntry({ home, platform: process.platform });
    const run = await seshi(["capture", "install", "--dry-run", "--service", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).service).toEqual({
      planned: true,
      entry,
      note: expect.stringContaining("service entry"),
    });
    const human = await seshi(["capture", "install", "--dry-run", "--service"]);
    expect(human.out).toContain(`(${entry}); none was added`);
    expect(executed).toEqual([]);
    expect(existsSync(entry)).toBe(false);

    expect(serviceEntry({ home: "/h", platform: "darwin" })).toBe(
      join("/h", "Library", "LaunchAgents", "dev.seshi.uploader.plist"),
    );
    expect(serviceEntry({ home: "/h", platform: "linux" })).toBe(
      join("/h", ".config", "systemd", "user", "seshi-uploader.service"),
    );
    expect(serviceEntry({ home: "/h", platform: "win32" })).toBe("seshi-uploader");
  });

  it("plans only the agents named, and says when it finds none", async () => {
    mkdirSync(at(".pi", "agent"), { recursive: true });
    const plan = await planCaptureInstall(context(), { agents: ["codex"], command: COMMAND });
    expect(plan.agents.map((a) => [a.agent, a.detected])).toEqual([["codex", false]]);
    expect(plan.skipped).toEqual([]);
    const found = await planCaptureInstall(context(), { command: COMMAND });
    expect(found.agents.map((a) => a.agent)).toEqual(["pi"]);
    expect(found.skipped).toEqual([
      "amp",
      "antigravity",
      "claude-code",
      "codex",
      "copilot-cli",
      "cursor",
      "devin",
      "droid",
      "grok",
      "omp",
      "opencode",
    ]);
    await expect(planCaptureInstall(context(), { agents: ["vim"] })).rejects.toThrow(
      "does not capture 'vim'",
    );

    rmSync(at(".pi"), { recursive: true });
    expect((await seshi(["capture", "install", "--dry-run"])).code).toBe(EXIT.notFound);
    expect((await seshi(["capture", "install", "vim", "--dry-run"])).code).toBe(EXIT.usage);
    expect((await seshi(["capture", "uninstall", "--dry-run"])).code).toBe(EXIT.usage);
    expect(readdirSync(home)).toEqual([]);
  });

  it("stops at an unreadable state before an agent's unreadable config, in a dry run and install", async () => {
    mkdirSync(at("config", "opencode"), { recursive: true });
    writeFileSync(at("config", "opencode", "tui.json"), "{broken");
    mkdirSync(dirname(statePath()), { recursive: true });
    writeFileSync(statePath(), "{corrupt");
    const before = tree();
    expect((await seshi(["capture", "install", "--dry-run"])).code).toBe(EXIT.config);
    expect((await seshi(["capture", "install"])).code).toBe(EXIT.config);
    expect(tree()).toEqual(before);
  });

  it("stops at a state whose agents are not a table, in a dry run and install, writing nothing", async () => {
    everyAgent();
    mkdirSync(dirname(statePath()), { recursive: true });
    for (const agents of [[], "bad"]) {
      writeFileSync(
        statePath(),
        JSON.stringify({ schema: "seshi/capture-state/1", agents, sessions: {} }),
      );
      const before = tree();
      const preview = await seshi(["capture", "install", "--dry-run", "--json"]);
      expect(preview.code).toBe(EXIT.config);
      expect(JSON.parse(preview.out).state.error).toContain("cannot be read");
      const run = await seshi(["capture", "install", "--command", COMMAND.join(" ")]);
      expect(run.code).toBe(EXIT.config);
      expect(tree()).toEqual(before);
    }
    expect(executed).toEqual([]);
  });

  const foreignPi = () => {
    mkdirSync(at(".pi", "agent", "extensions"), { recursive: true });
    writeFileSync(at(".pi", "agent", "extensions", "seshi.ts"), "// someone else's extension\n");
  };
  const piNote = () => `${at(".pi", "agent", "extensions", "seshi.ts")} is not seshi's`;

  it("previews a blocked agent as blocked and fails, as install does, writing nothing", async () => {
    foreignPi();
    const before = tree();
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(plan.agents).toEqual([
      expect.objectContaining({ agent: "pi", blocked: true, files: [] }),
    ]);
    expect(plan.agents[0]?.notes).toEqual([expect.stringContaining(piNote())]);
    expect(plan.stateAction).toBe("unchanged");

    const preview = await seshi(["capture", "install", "--dry-run", "--json"]);
    expect(preview.code).toBe(EXIT.failure);
    expect(JSON.parse(preview.out).agents).toEqual([
      expect.objectContaining({ agent: "pi", blocked: true }),
    ]);
    const human = await seshi(["capture", "install", "--dry-run"]);
    expect(human.code).toBe(EXIT.failure);
    expect(human.out).toContain("blocked pi");
    expect(human.out).toContain(piNote());
    expect(human.out).not.toMatch(/^install pi/m);

    const run = await seshi(["capture", "install", "--json", "--command", COMMAND.join(" ")]);
    expect(run.code).toBe(EXIT.failure);
    expect(JSON.parse(run.out)).toMatchObject({
      installed: [],
      failed: [{ agent: "pi", error: expect.stringContaining(piNote()), blocked: true }],
    });
    expect((await seshi(["capture", "install", "pi"])).out).toContain(`blocked pi: ${piNote()}`);
    expect(tree()).toEqual(before);
    expect(existsSync(statePath())).toBe(false);
  });

  it("gives a blocked agent whose hooks ran from elsewhere only the reason it is blocked", async () => {
    foreignPi();
    mkdirSync(dirname(statePath()), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      statePath(),
      JSON.stringify({
        schema: "seshi/capture-state/1",
        agents: { pi: { installed_at: now, hooks_at: now } },
        sessions: {},
      }),
    );
    const plan = await planCaptureInstall(context(), { command: COMMAND });
    expect(plan.agents).toEqual([expect.objectContaining({ agent: "pi", blocked: true })]);
    expect(plan.agents[0]?.notes).toEqual([expect.stringContaining(piNote())]);
  });

  it("installs the others beside a blocked agent, records only them, and fails as its preview does", async () => {
    foreignPi();
    mkdirSync(at(".claude"));
    const preview = await seshi(["capture", "install", "--dry-run", "--json"]);
    expect(preview.code).toBe(EXIT.failure);
    const planned = JSON.parse(preview.out);
    expect(planned.agents.map((a: CaptureAgentPlan) => [a.agent, a.blocked ?? false])).toEqual([
      ["claude-code", false],
      ["pi", true],
    ]);
    expect(planned.state.action).toBe("create");
    const human = await seshi(["capture", "install", "--dry-run"]);
    expect(human.out).toMatch(/^install claude-code$/m);
    expect(human.out).toContain("blocked pi");

    const run = await seshi(["capture", "install", "--json", "--command", COMMAND.join(" ")]);
    expect(run.code).toBe(EXIT.failure);
    const report = JSON.parse(run.out);
    expect(report.installed.map((r: { agent: string }) => r.agent)).toEqual(["claude-code"]);
    expect(report.failed).toEqual([
      { agent: "pi", error: expect.stringContaining(piNote()), blocked: true },
    ]);
    const state = JSON.parse(readFileSync(statePath(), "utf8"));
    expect(Object.keys(state.agents)).toEqual(["claude-code"]);
    expect(readFileSync(at(".pi", "agent", "extensions", "seshi.ts"), "utf8")).toBe(
      "// someone else's extension\n",
    );
  });
});

describe("seshi capture's arguments", () => {
  it("takes --dry-run", () => {
    expect(parseCaptureArgs(["codex", "--dry-run"])).toEqual({
      positionals: ["codex"],
      "dry-run": true,
    });
  });

  it("takes --session with or without an id", () => {
    expect(parseCaptureArgs(["--session"])).toEqual({ positionals: [], session: true });
    expect(parseCaptureArgs(["--session", "s1", "--agent", "codex"])).toEqual({
      positionals: [],
      session: "s1",
      agent: "codex",
    });
    expect(parseCaptureArgs(["--session", "--service"])).toEqual({
      positionals: [],
      session: true,
      service: true,
    });
    expect(parseCaptureArgs(["--agent"])).toBe("--agent needs an agent name");
    expect(parseCaptureArgs(["--bogus"])).toBe("unknown option --bogus");
  });

  it("finds the session from the env, the state, or the folder", () => {
    const now = new Date("2026-11-01T12:00:00Z");
    const state = {
      schema: "seshi/capture-state/1" as const,
      agents: {},
      sessions: {
        "codex:t1": {
          agent: "codex",
          session_id: "t1",
          first_seen: "x",
          cwd: "/w/app",
          last_seen: "2026-11-01T11:00:00Z",
        },
        "claude-code:old": {
          agent: "claude-code",
          session_id: "old",
          first_seen: "x",
          cwd: "/w/app",
          last_seen: "2026-10-01T00:00:00Z",
        },
      },
    };
    expect(
      resolveSession(
        { positionals: [], session: true },
        state,
        { SESHI_SESSION_ID: "s9", SESHI_AGENT: "cursor" },
        "/",
        now,
      ),
    ).toEqual({
      agent: "cursor",
      id: "s9",
    });
    expect(resolveSession({ positionals: [], session: "t1" }, state, {}, "/", now)).toEqual({
      agent: "codex",
      id: "t1",
    });
    // As `sessions ls` prints it: the agent and the id, not an id with a slash in it.
    expect(resolveSession({ positionals: [], session: "codex/t1" }, state, {}, "/", now)).toEqual({
      agent: "codex",
      id: "t1",
    });
    expect(
      resolveSession(
        { positionals: [], session: "codex/t1", agent: "cursor" },
        state,
        {},
        "/",
        now,
      ),
    ).toEqual({ agent: "cursor", id: "codex/t1" });
    // Inside Codex, its own thread is this session, wherever it runs.
    const inCodex = { CODEX_THREAD_ID: "thread-7" };
    expect(resolveSession({ positionals: [], session: true }, state, inCodex, "/", now)).toEqual({
      agent: "codex",
      id: "thread-7",
    });
    expect(
      resolveSession({ positionals: [], session: true, agent: "codex" }, state, inCodex, "/", now),
    ).toEqual({ agent: "codex", id: "thread-7" });
    expect(
      resolveSession(
        { positionals: [], session: true },
        state,
        { ...inCodex, SESHI_SESSION_ID: "s9" },
        "/",
        now,
      ),
    ).toEqual({ agent: "claude-code", id: "s9" });
    // grok gives the commands it runs its session's id.
    expect(
      resolveSession(
        { positionals: [], session: true },
        state,
        { GROK_SESSION_ID: "g-1" },
        "/",
        now,
      ),
    ).toEqual({ agent: "grok", id: "g-1" });
    // Copilot gives the agent's shell commands its session's id.
    const inCopilot = { COPILOT_AGENT_SESSION_ID: "cp-3" };
    expect(resolveSession({ positionals: [], session: true }, state, inCopilot, "/", now)).toEqual({
      agent: "copilot-cli",
      id: "cp-3",
    });
    expect(
      resolveSession(
        { positionals: [], session: true, agent: "codex" },
        state,
        inCopilot,
        "/",
        now,
      ),
    ).not.toEqual({ agent: "copilot-cli", id: "cp-3" });
    // Devin's commands get its run's trace id, which its SessionStart hook recorded for the
    // session; started from Claude Code's shell, they also inherit Claude Code's session.
    const trace = "0af7651916cd43dd8448eb211c80319c";
    const inDevin = {
      DEVIN_TRACEPARENT: `00-${trace}-b7ad6b7169203331-01`,
      SESHI_SESSION_ID: "s9",
      SESHI_AGENT: "claude-code",
    };
    const runs: Record<string, string[]> = { [trace]: ["dawn-lilac.3fa2c1d0"] };
    const traced = (agent: string, id: string) => (agent === "devin" ? (runs[id] ?? []) : []);
    const inDevinAs = (agent?: string) =>
      resolveSession(
        { positionals: [], session: true, ...(agent ? { agent } : {}) },
        state,
        inDevin,
        "/",
        now,
        traced,
      );
    expect(inDevinAs("devin")).toEqual({ agent: "devin", id: "dawn-lilac.3fa2c1d0" });
    expect(inDevinAs("claude-code")).toEqual({ agent: "claude-code", id: "s9" });
    expect(inDevinAs()).toContain("sees sessions of claude-code and devin");
    // A run recorded for two sessions, or none, asks which: another session of the folder is
    // not taken for this one.
    runs[trace] = ["dawn-lilac.3fa2c1d0", "foamy-mice.3fa2c1d0"];
    expect(inDevinAs("devin")).toBe(
      "which session? this Devin run was recorded for dawn-lilac.3fa2c1d0, foamy-mice.3fa2c1d0: pass --session <id> --agent devin",
    );
    runs[trace] = [];
    const devinHere = {
      ...state,
      sessions: {
        ...state.sessions,
        "devin:other.3fa2c1d0": {
          agent: "devin",
          session_id: "other.3fa2c1d0",
          cwd: "/w/app",
          first_seen: "2026-11-01T11:00:00Z",
          last_seen: "2026-11-01T11:58:00Z",
        },
      },
    };
    expect(
      resolveSession(
        { positionals: [], session: true, agent: "devin" },
        devinHere,
        inDevin,
        "/w/app",
        now,
        traced,
      ),
    ).toBe(
      "which session? this Devin run's start was not recorded; Devin sessions here in the past day: other.3fa2c1d0 (last seen 2026-11-01T11:58:00Z): pass --session <id> --agent devin",
    );
    // Copilot started from Claude Code's shell inherits its SESHI_SESSION_ID, which is Claude
    // Code's session, not Copilot's.
    const fromClaude = { ...inCopilot, SESHI_SESSION_ID: "s9", SESHI_AGENT: "claude-code" };
    const asked = (agent: string) =>
      resolveSession({ positionals: [], session: true, agent }, state, fromClaude, "/", now);
    expect(asked("copilot-cli")).toEqual({ agent: "copilot-cli", id: "cp-3" });
    expect(asked("claude-code")).toEqual({ agent: "claude-code", id: "s9" });
    // Asked about "this session" with no agent named, it asks which rather than guess.
    expect(resolveSession({ positionals: [], session: true }, state, fromClaude, "/", now)).toBe(
      "this shell sees sessions of claude-code and copilot-cli (one runs inside the other): pass --agent claude-code or --agent copilot-cli",
    );
    expect(
      resolveSession(
        { positionals: [], session: true },
        state,
        { ...inCodex, SESHI_SESSION_ID: "s9", SESHI_AGENT: "claude-code" },
        "/",
        now,
      ),
    ).toContain("pass --agent");
    expect(resolveSession({ positionals: [], session: "zz" }, state, {}, "/", now)).toEqual({
      agent: "claude-code",
      id: "zz",
    });
    expect(
      resolveSession({ positionals: [], session: true }, state, {}, "/w/app/src", now),
    ).toEqual({ agent: "codex", id: "t1" });
    expect(
      resolveSession({ positionals: [], session: true }, state, {}, "/elsewhere", now),
    ).toContain("which session?");

    // Two sessions in the folder: it names them and picks neither. A subagent (same folder,
    // seen at the same moment as its parent) is never a candidate.
    const busy = {
      ...state,
      sessions: {
        ...state.sessions,
        "codex:t2": {
          ...state.sessions["codex:t1"],
          session_id: "t2",
          last_seen: "2026-11-01T11:59:00Z",
        },
        "claude-code:main": {
          agent: "claude-code",
          session_id: "main",
          first_seen: "x",
          cwd: "/w/app",
          last_seen: "2026-11-01T11:30:00Z",
        },
        "claude-code:agent-a": {
          agent: "claude-code",
          session_id: "agent-a",
          parent_session_id: "main",
          first_seen: "x",
          cwd: "/w/app",
          last_seen: "2026-11-01T11:30:00Z",
        },
      },
    };
    const both = resolveSession({ positionals: [], session: true }, busy, {}, "/w/app", now);
    expect(both).toContain("more than one ran here");
    expect(both).toContain("codex t2");
    expect(both).toContain("codex t1");
    expect(both).not.toContain("agent-a");
    expect(
      resolveSession(
        { positionals: [], session: true, agent: "claude-code" },
        busy,
        {},
        "/w/app",
        now,
      ),
    ).toEqual({ agent: "claude-code", id: "main" });
    expect(
      resolveSession({ positionals: [], session: "x", agent: "vim" }, state, {}, "/", now),
    ).toContain("does not capture 'vim'");
  });
});
