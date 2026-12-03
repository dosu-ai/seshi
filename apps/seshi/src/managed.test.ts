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
  type PathEntry,
  systemEntries,
  systemEntryInstalled,
  uninstallSystemEntry,
  unsafeBinary,
  unsafePath,
  windowsLockdown,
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
      const wants = join(root, "etc/systemd/user/timers.target.wants");
      const exec = async (words: string[]) => {
        executed.push(words);
        // What systemctl --global enable does: link the timer for every user.
        if (words.join(" ") === "systemctl --global enable seshi-managed.timer") {
          mkdirSync(wants, { recursive: true });
          writeFileSync(join(wants, "seshi-managed.timer"), "");
        }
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
      rmSync(wants, { recursive: true });
      expect(await systemEntryInstalled(linux)).toBe(false);
      mkdirSync(wants, { recursive: true });
      writeFileSync(join(wants, "seshi-managed.timer"), "");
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

describe("what only administrators may change", () => {
  it("is a binary every folder above which root owns and no one else writes", () => {
    const tree: Record<string, PathEntry> = {
      "/": { mode: 0o40755, uid: 0 },
      "/usr": { mode: 0o40755, uid: 0 },
      "/usr/local": { mode: 0o40755, uid: 0 },
      "/usr/local/bin": { mode: 0o40775, uid: 501 },
      "/usr/local/bin/seshi": { mode: 0o100755, uid: 501 },
      "/opt": { mode: 0o40755, uid: 0 },
      "/opt/seshi": { mode: 0o40755, uid: 0 },
      "/opt/seshi/bin": { mode: 0o40755, uid: 0 },
      "/opt/seshi/bin/seshi": { mode: 0o100755, uid: 0 },
      "/tmp": { mode: 0o41777, uid: 0 },
      "/tmp/seshi": { mode: 0o100777, uid: 0 },
      "/opt/seshi/bin/private": { mode: 0o100750, uid: 0 },
      "/opt/seshi/bin/linked": { mode: 0o120777, uid: 0, link: "/usr/local/bin/seshi" },
    };
    const stat = (path: string) => tree[path];
    expect(unsafeBinary("/opt/seshi/bin/seshi", "darwin", { lstat: stat })).toBeUndefined();
    expect(unsafeBinary("/usr/local/bin/seshi", "darwin", { lstat: stat })).toMatch(
      /uid 501, not root/,
    );
    expect(unsafeBinary("/tmp/seshi", "linux", { lstat: stat })).toMatch(/group or others/);
    expect(unsafeBinary("/nope/seshi", "linux", { lstat: stat })).toMatch(/does not exist/);
    expect(unsafeBinary("/opt/seshi/bin/private", "linux", { lstat: stat })).toMatch(
      /cannot be run by other users/,
    );
    // A link is checked where it leads.
    expect(unsafeBinary("/opt/seshi/bin/linked", "linux", { lstat: stat })).toMatch(
      /uid 501, not root/,
    );
    const env = { ProgramFiles: "C:\\Program Files" };
    const there = () => ({ mode: 0o100755, uid: 0 });
    const gone = () => undefined;
    expect(
      unsafeBinary("C:\\Program Files\\seshi\\seshi.exe", "win32", { env, lstat: there }),
    ).toBeUndefined();
    expect(
      unsafeBinary("c:/program files/seshi/seshi.exe", "win32", { env, lstat: there }),
    ).toBeUndefined();
    expect(
      unsafeBinary("C:\\Program Files\\seshi\\seshi.exe", "win32", { env, lstat: gone }),
    ).toMatch(/does not exist/);
    expect(
      unsafeBinary("C:\\Program Files\\..\\Users\\alice\\seshi.exe", "win32", {
        env,
        lstat: gone,
      }),
    ).toMatch(/Program Files/);
    expect(unsafeBinary("C:\\Users\\alice\\seshi.exe", "win32", { env })).toMatch(/Program Files/);
    expect(unsafeBinary("C:\\Program Files Evil\\seshi.exe", "win32", { env })).toMatch(
      /Program Files/,
    );
  });

  it("is a config folder root owns and every user can search, checked before install writes", () => {
    const tree: Record<string, PathEntry> = {
      "/": { mode: 0o40755, uid: 0 },
      "/etc": { mode: 0o40755, uid: 0 },
      "/etc/seshi": { mode: 0o40755, uid: 0 },
      "/root": { mode: 0o40700, uid: 0 },
      "/root/seshi": { mode: 0o40755, uid: 0 },
      "/home": { mode: 0o40755, uid: 0 },
      "/home/alice": { mode: 0o40755, uid: 501 },
      "/srv": { mode: 0o40775, uid: 0 },
      "/tmp": { mode: 0o41777, uid: 0 },
      "/tmp/rooted": { mode: 0o40755, uid: 0 },
      "/tmp/alices": { mode: 0o120777, uid: 501, link: "/etc/seshi" },
      // Links: one hop into /root, two hops through /root back to /etc, and a relative one.
      "/etc/linked": { mode: 0o120777, uid: 0, link: "/root/seshi" },
      "/root/seshi/link": { mode: 0o120777, uid: 0, link: "/etc/seshi" },
      "/etc/twice": { mode: 0o120777, uid: 0, link: "/root/seshi/link" },
      "/etc/near": { mode: 0o120777, uid: 0, link: "seshi" },
      "/etc/loop": { mode: 0o120777, uid: 0, link: "/etc/loop" },
      "/opt": { mode: 0o40755, uid: 0 },
      "/opt/private": { mode: 0o40700, uid: 0 },
      "/etc/dotdot": { mode: 0o120777, uid: 0, link: "/opt/private/../../etc/seshi" },
      "/etc/up": { mode: 0o120777, uid: 0, link: "../etc/./seshi" },
    };
    const lstat = (path: string) => tree[path];
    expect(unsafePath("/etc/seshi", { lstat })).toBeUndefined();
    // Folders install will make are skipped; their existing ancestors are checked.
    expect(unsafePath("/etc/seshi/keys/new", { lstat })).toBeUndefined();
    expect(unsafePath("/root/seshi", { lstat })).toMatch(/\/root cannot be searched/);
    expect(unsafePath("/home/alice/seshi", { lstat })).toMatch(
      /\/home\/alice is owned by uid 501, not root/,
    );
    expect(unsafePath("/srv/seshi", { lstat })).toMatch(/\/srv can be written by its group/);
    // A root-owned folder in sticky /tmp is fine; a missing one there could be raced by a link.
    expect(unsafePath("/tmp/rooted", { lstat })).toBeUndefined();
    expect(unsafePath("/tmp/seshi", { lstat })).toMatch(/make \/tmp\/seshi first/);
    // A link someone else owns can be swapped after the check, so it is refused before following.
    expect(unsafePath("/tmp/alices", { lstat })).toMatch(/link owned by uid 501/);
    // Each folder a link leads through is checked, not just where it ends up.
    expect(unsafePath("/etc/linked", { lstat })).toMatch(/\/root cannot be searched/);
    expect(unsafePath("/etc/twice", { lstat })).toMatch(/\/root cannot be searched/);
    expect(unsafePath("/etc/near/keys", { lstat })).toBeUndefined();
    expect(unsafePath("/etc/loop", { lstat })).toMatch(/too many links/);
    // `..` in a link is walked, not normalized away: the kernel still enters /opt/private.
    expect(unsafePath("/etc/dotdot", { lstat })).toMatch(/\/opt\/private cannot be searched/);
    expect(unsafePath("/etc/up", { lstat })).toBeUndefined();
    // So is `..` in the folder named itself.
    expect(unsafePath("/opt/private/../seshi", { lstat })).toMatch(/\/opt\/private cannot/);
    expect(unsafePath("/etc/./seshi/../seshi", { lstat })).toBeUndefined();
    expect(unsafePath("private/../seshi", { lstat })).toMatch(/not an absolute path/);
  });

  it("is, on Windows, a ProgramData folder owned by Administrators that users only read", () => {
    const commands = windowsLockdown("C:\\ProgramData\\seshi");
    expect(commands[0]).toEqual([
      "icacls",
      "C:\\ProgramData\\seshi",
      "/setowner",
      "*S-1-5-32-544",
      "/T",
      "/C",
      "/Q",
    ]);
    expect(commands[1]).toEqual(["icacls", "C:\\ProgramData\\seshi", "/reset", "/Q"]);
    expect(commands[2]).toContain("/inheritance:r");
    expect(commands[2]).toContain("*S-1-5-32-545:(OI)(CI)RX");
    expect(commands[3]).toEqual([
      "icacls",
      "C:\\ProgramData\\seshi\\*",
      "/reset",
      "/T",
      "/C",
      "/Q",
    ]);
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
    managed(`server = "https://seshi.acme.internal"\n[managed]\nagents = ["claude-code"]`);
    // The org key's place is fixed: beside the managed config.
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

  it.skipIf(asRoot)(
    "counts an agent it names that seshi does not capture as a problem",
    async () => {
      managed('server = "https://seshi.acme.internal"\n[managed]\nagents = ["claud-code"]');
      const status = await seshi(["managed", "status", "--json"]);
      expect(status.code).toBe(EXIT.attention);
      expect(JSON.parse(status.out).problems).toContain(
        "[managed] agents names claud-code, which is not an agent seshi captures",
      );
      const reconcile = await seshi(["managed", "reconcile", "--json"]);
      expect(reconcile.code).toBe(EXIT.failure);
      expect(JSON.parse(reconcile.out).failed).toEqual([
        { agent: "claud-code", error: "not an agent seshi captures" },
      ]);
    },
  );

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
