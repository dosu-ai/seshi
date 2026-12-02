/** Fleet rollout: the system entry `seshi managed install` adds, and `seshi managed reconcile`
 * and `status` as a user sees them. */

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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySecrets } from "./account/secrets";
import { EXIT } from "./cli/exit";
import { INTEGRATIONS } from "./integrations";
import { main } from "./main";
import {
  installSystemEntry,
  managedLaunchdPlist,
  managedSystemdService,
  managedSystemdTimer,
  managedWindowsScript,
  systemEntries,
  systemEntryInstalled,
  uninstallSystemEntry,
} from "./managed/system";

const asRoot = process.platform !== "win32" && process.getuid?.() === 0;

describe("the system entry", () => {
  it("runs seshi managed reconcile as each user, at login and hourly", () => {
    const plist = managedLaunchdPlist("/usr/local/bin/seshi");
    expect(plist).toContain("<string>dev.seshi.managed</string>");
    expect(plist).toContain(
      "<string>/usr/local/bin/seshi</string>\n    <string>managed</string>\n    <string>reconcile</string>\n    <string>--quiet</string>",
    );
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>3600</integer>");
    expect(managedSystemdService("/opt/my seshi/seshi")).toContain(
      'ExecStart="/opt/my seshi/seshi" managed reconcile --quiet',
    );
    expect(managedSystemdTimer()).toContain("OnUnitActiveSec=3600s");
    const ps = managedWindowsScript("C:\\Program Files\\seshi\\seshi.exe");
    expect(ps).toContain(
      "-Execute 'C:\\Program Files\\seshi\\seshi.exe' -Argument 'managed reconcile --quiet'",
    );
    expect(ps).toContain("-GroupId 'S-1-5-32-545' -RunLevel Limited");
    expect(managedWindowsScript("C:\\it's\\seshi.exe")).toContain("'C:\\it''s\\seshi.exe'");
  });

  it("is added and removed with the OS's service manager", async () => {
    const root = mkdtempSync(join(tmpdir(), "seshi-system-"));
    try {
      const executed: string[][] = [];
      const exec = async (words: string[]) => {
        executed.push(words);
        return { code: 0, output: "" };
      };
      const linux = { platform: "linux" as const, bin: "/usr/local/bin/seshi", exec, root };
      expect(await systemEntryInstalled(linux)).toBe(false);
      const added = await installSystemEntry(linux);
      expect(added.problems).toEqual([]);
      expect(added.entries).toEqual(systemEntries(linux));
      expect(readFileSync(added.entries[0] as string, "utf8")).toContain("managed reconcile");
      expect(await systemEntryInstalled(linux)).toBe(true);
      expect(executed).toEqual([["systemctl", "--global", "enable", "seshi-managed.timer"]]);
      const removed = await uninstallSystemEntry(linux);
      expect(removed.changed).toBe(true);
      expect(await systemEntryInstalled(linux)).toBe(false);

      executed.length = 0;
      const mac = { ...linux, platform: "darwin" as const };
      await installSystemEntry(mac, { consoleUid: 501 });
      const [plist] = systemEntries(mac);
      expect(executed).toEqual([
        ["launchctl", "bootout", "gui/501", plist],
        ["launchctl", "bootstrap", "gui/501", plist],
      ]);
      await uninstallSystemEntry(mac, { consoleUid: null });
      expect(await systemEntryInstalled(mac)).toBe(false);

      executed.length = 0;
      const win = { ...linux, platform: "win32" as const, bin: "C:\\seshi\\seshi.exe" };
      await installSystemEntry(win);
      expect(executed[0]?.slice(0, 4)).toEqual([
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("seshi managed, as a user", () => {
  let home: string;
  const at = (...parts: string[]) => join(home, ...parts);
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
    SESHI_MANAGED_CONFIG: at("managed.toml"),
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
      exec: async () => ({ code: 1, output: "not here" }),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const managed = (text: string) => {
    writeFileSync(at("managed.toml"), text);
    chmodSync(at("managed.toml"), 0o644);
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-managed-"));
    mkdirSync(at(".claude"), { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("says when there is no managed config", async () => {
    const status = await seshi(["managed", "status", "--json"]);
    expect(status.code).toBe(EXIT.attention);
    expect(JSON.parse(status.out).problems[0]).toMatch(/no managed config/);
  });

  it.skipIf(asRoot)(
    "wires up the agents it names that are found here, once, and reports the sign-in",
    async () => {
      managed(
        'server = "https://seshi.acme.internal"\n[managed]\nagents = ["claude-code", "codex"]',
      );
      const before = JSON.parse((await seshi(["managed", "status", "--json"])).out);
      expect(before.compliant).toBe(false);
      expect(before.user.agents).toEqual([
        { agent: "claude-code", detected: true, current: false },
        { agent: "codex", detected: false, current: false },
      ]);
      expect(before.user.sign_in).toBe("needs_sign_in");

      const dry = await seshi(["managed", "reconcile", "--dry-run", "--json"]);
      expect(JSON.parse(dry.out).install.map((a: { agent: string }) => a.agent)).toEqual([
        "claude-code",
      ]);
      expect(existsSync(at(".claude", "settings.json"))).toBe(false);
    },
  );

  it.skipIf(asRoot)("installs, then has nothing left to do", async () => {
    managed(
      `server = "https://seshi.acme.internal"\n[managed]\nagents = ["claude-code"]\norg_key_file = ${JSON.stringify(at("org-key"))}`,
    );
    writeFileSync(at("org-key"), "seshi_org_key\n");
    chmodSync(at("org-key"), 0o600);
    const first = await seshi(["managed", "reconcile", "--json"]);
    expect(first.code).toBe(EXIT.ok);
    expect(JSON.parse(first.out)).toMatchObject({
      ok: true,
      installed: ["claude-code"],
      sign_in: "org_key",
    });
    expect(readFileSync(at(".claude", "settings.json"), "utf8")).toContain("seshi");
    const second = await seshi(["managed", "reconcile", "--json"]);
    expect(JSON.parse(second.out).installed).toEqual([]);
    const quiet = await seshi(["managed", "reconcile", "--quiet"]);
    expect(quiet.out).toBe("");
    const status = await seshi(["managed", "status", "--json"]);
    // Everything but the system entry, which only an administrator adds.
    expect(JSON.parse(status.out).problems).toEqual([
      "the system entry that runs seshi managed reconcile at login is not installed",
    ]);
  });

  it("refuses a managed config others could write", async () => {
    managed('server = "https://seshi.acme.internal"');
    chmodSync(at("managed.toml"), 0o666);
    const status = await seshi(["managed", "status"]);
    expect(status.code).toBe(EXIT.config);
    expect(status.out).toMatch(/can be written by its group or others/);
  });

  it("checks a managed config before installing it, and needs the binary's path", async () => {
    writeFileSync(at("bad.toml"), "[managed]\nservice = 1");
    const bad = await seshi(["managed", "install", "--config", at("bad.toml"), "--dry-run"]);
    expect(bad.code).toBe(EXIT.config);
    writeFileSync(at("good.toml"), 'server = "https://s.example"');
    const noBin = await seshi(["managed", "install", "--config", at("good.toml"), "--dry-run"]);
    expect(noBin.err).toMatch(/--bin/);
    const relative = await seshi([
      "managed",
      "install",
      "--config",
      at("good.toml"),
      "--bin",
      "seshi",
      "--dry-run",
    ]);
    expect(relative.code).toBe(EXIT.usage);
    const dry = await seshi([
      "managed",
      "install",
      "--config",
      at("good.toml"),
      "--bin",
      "/usr/local/bin/seshi",
      "--dry-run",
      "--json",
    ]);
    expect(dry.code).toBe(EXIT.ok);
    expect(JSON.parse(dry.out).config.to).toBe(at("managed.toml"));
  });
});
