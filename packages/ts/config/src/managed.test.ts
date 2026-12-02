import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCliConfig } from "./configs";
import { ConfigError } from "./load";
import {
  fullyQualified,
  managedLayer,
  nodeManagedFs,
  readManagedConfig,
  untrustedFile,
} from "./managed";
import { managedConfigPath } from "./paths";

const MANAGED = "/etc/seshi/managed.toml";
const USER = "/home/a/.config/seshi/config.toml";

function setup(files: Record<string, string>, owner: { uid?: number; mode?: number } = {}) {
  return {
    fs: {
      readFile: (path: string) => {
        const text = files[path];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
      mode: (path: string) => (path in files ? 0o100600 : undefined),
    },
    managedFs: {
      readFile: (path: string) => files[path] ?? "",
      stat: (path: string) =>
        path in files ? { mode: owner.mode ?? 0o100644, uid: owner.uid ?? 0 } : undefined,
    },
  };
}

function load(files: Record<string, string>, env: Record<string, string> = {}) {
  const { fs, managedFs } = setup(files);
  return loadCliConfig({
    file: USER in files ? USER : undefined,
    managed: MANAGED,
    managedFs,
    fs,
    env,
    platform: "linux",
  });
}

describe("managedConfigPath", () => {
  it("is a folder only an administrator writes, per platform", () => {
    expect(managedConfigPath({ env: {}, platform: "darwin" })).toBe(
      "/Library/Application Support/seshi/managed.toml",
    );
    expect(managedConfigPath({ env: {}, platform: "linux" })).toBe("/etc/seshi/managed.toml");
    expect(managedConfigPath({ env: { ProgramData: "D:\\PD" }, platform: "win32" })).toBe(
      "D:\\PD\\seshi\\managed.toml",
    );
    expect(managedConfigPath({ env: {}, platform: "win32" })).toBe(
      "C:\\ProgramData\\seshi\\managed.toml",
    );
  });
});

describe("the managed CLI config", () => {
  it("is not there: the user's config alone", () => {
    const loaded = load({ [USER]: 'server = "https://mine.example"' });
    expect(loaded.config.server).toBe("https://mine.example");
    expect(loaded.managed).toBeUndefined();
  });

  it("names the server for every user, over their own file, with a warning", () => {
    const loaded = load({
      [MANAGED]: 'server = "https://seshi.acme.internal"',
      [USER]: 'server = "https://mine.example"',
    });
    expect(loaded.config.server).toBe("https://seshi.acme.internal");
    expect(loaded.warnings.join("\n")).toContain(
      `${USER}: server is not used: ${MANAGED} decides it`,
    );
    expect(loaded.origins.get(["server"])).toEqual({ source: "file", path: MANAGED });
    expect(loaded.managed?.file).toBe(MANAGED);
  });

  it("leaves out the user's serverless bucket when it names a server", () => {
    const loaded = load({
      [MANAGED]: 'server = "https://seshi.acme.internal"',
      [USER]: '[serverless]\nurl = "s3://mine/x"',
    });
    expect(loaded.config.serverless).toBeUndefined();
    expect(loaded.warnings.join("\n")).toContain("serverless is not used");
  });

  it("leaves out the user's server when it names a bucket, by either name", () => {
    for (const table of ["serverless", "local"]) {
      const loaded = load({
        [MANAGED]: `[${table}]\n${table === "local" ? 'config = "/etc/seshi/bucket.toml"' : 'url = "s3://acme/seshi"'}`,
        [USER]: 'server = "https://mine.example"\n[serverless]\nurl = "s3://mine/x"',
      });
      expect(loaded.config.server).toBeUndefined();
      expect(loaded.config[table === "local" ? "serverless" : "local"]).toBeUndefined();
    }
  });

  it("takes none of the user's own [serverless] beside its own: not even a bucket url", () => {
    const loaded = load({
      [MANAGED]: '[serverless]\nconfig = "/etc/seshi/bucket.toml"',
      [USER]: '[serverless]\nurl = "s3://mine/x"\nowner = "me"',
    });
    expect(loaded.config.serverless).toEqual({ config: "/etc/seshi/bucket.toml" });
    expect(loaded.warnings.join("\n")).toContain("serverless is not used");
    const same = load({
      [MANAGED]: 'server = "https://s.example"',
      [USER]: 'server = "https://s.example"',
    });
    expect(same.warnings).toEqual([]);
  });

  it("is not there only when the file is missing", () => {
    expect(
      nodeManagedFs.stat(join(tmpdir(), "seshi-no-such-folder", "managed.toml")),
    ).toBeUndefined();
    expect(nodeManagedFs.stat(join(import.meta.filename, "managed.toml"))).toBeUndefined();
  });

  it("sets defaults the user may change: capture.enabled, labels, theme", () => {
    const managed = '[capture]\nenabled = true\n[labels]\nteam = "platform"\ncost = "rnd"';
    const mine = load({
      [MANAGED]: managed,
      [USER]: '[capture]\nenabled = false\n[labels]\nteam = "infra"',
    });
    expect(mine.config.capture.enabled).toBe(false);
    expect(mine.config.labels.team).toBe("infra");
    expect(mine.config.labels.cost).toBe("rnd");
    expect(mine.warnings).toEqual([]);
  });

  it("enforces capture.remotes, and adds the user's exclude entries to its own", () => {
    const loaded = load({
      [MANAGED]:
        '[capture]\nremotes = ["github.com/acme"]\nexclude = ["acme/legal"]\n[[capture.paths]]\npath = "~/personal"\ncapture = false',
      [USER]:
        '[capture]\nremotes = ["github.com/*"]\nexclude = ["~/clients"]\n[[capture.paths]]\npath = "~/oss"\ncapture = false',
    });
    expect(loaded.config.capture.remotes).toEqual(["github.com/acme"]);
    expect(loaded.config.capture.exclude).toEqual(["~/clients", "acme/legal"]);
    expect(loaded.config.capture.paths.map((p) => p.path)).toEqual(["~/oss", "~/personal"]);
    expect(loaded.origins.get(["capture", "exclude", 1])).toEqual({
      source: "file",
      path: MANAGED,
    });
  });

  it("still yields to env, for one run", () => {
    const loaded = load(
      { [MANAGED]: 'server = "https://seshi.acme.internal"' },
      { SESHI_SERVER: "https://other.example" },
    );
    expect(loaded.config.server).toBe("https://other.example");
  });

  it("reads [managed], which a user's config may not hold", () => {
    const loaded = load({
      [MANAGED]:
        'server = "https://s.example"\n[managed]\nagents = ["claude-code"]\nservice = true\norg_key_file = "/etc/seshi/org-key"',
    });
    expect(loaded.managed?.settings).toEqual({
      agents: ["claude-code"],
      service: true,
      org_key_file: "/etc/seshi/org-key",
    });
    expect(() => load({ [USER]: "[managed]\nservice = true" })).toThrow(/managed: unknown key/);
  });

  it("needs the org key file by an absolute path", () => {
    expect(() =>
      managedLayer("/etc/seshi/managed.toml", '[managed]\norg_key_file = "private/../org-key"'),
    ).toThrow(/absolute path/);
  });

  it("takes as absolute only what names one file on the platform reading it", () => {
    expect(fullyQualified("/etc/seshi/org-key", "linux")).toBe(true);
    expect(fullyQualified("C:\\keys\\org-key", "linux")).toBe(false);
    expect(fullyQualified("private/../org-key", "darwin")).toBe(false);
    expect(fullyQualified("C:\\ProgramData\\seshi\\org-key", "win32")).toBe(true);
    expect(fullyQualified("c:/ProgramData/seshi/org-key", "win32")).toBe(true);
    expect(fullyQualified("\\\\fs\\it\\org-key", "win32")).toBe(true);
    expect(fullyQualified("\\keys\\org-key", "win32")).toBe(false);
    expect(fullyQualified("C:keys\\org-key", "win32")).toBe(false);
    expect(fullyQualified("/etc/seshi/org-key", "win32")).toBe(false);
  });

  it("refuses a bad [managed] or a bad setting, naming the file", () => {
    expect(() => load({ [MANAGED]: "[managed]\nservice = 1" })).toThrow(
      /managed.service.*managed\.toml/,
    );
    expect(() => load({ [MANAGED]: 'server = "ftp://x"' })).toThrow(ConfigError);
    expect(() => load({ [MANAGED]: "nope = 1" })).toThrow(
      /nope: unknown key \(in \/etc\/seshi\/managed\.toml\)/,
    );
  });

  it("is not used when another user could have written it", () => {
    const { managedFs } = setup({ [MANAGED]: 'server = "https://s.example"' }, { mode: 0o100666 });
    expect(() =>
      readManagedConfig(MANAGED, { fs: managedFs, platform: "linux", uid: 501 }),
    ).toThrow(/group or others/);
    expect(untrustedFile(MANAGED, { mode: 0o100644, uid: 502 }, "linux", 501)).toMatch(/uid 502/);
    expect(untrustedFile(MANAGED, { mode: 0o100644, uid: 501 }, "linux", 501)).toBeUndefined();
    expect(untrustedFile(MANAGED, { mode: 0o100644, uid: 0 }, "darwin", 501)).toBeUndefined();
    expect(untrustedFile(MANAGED, { mode: 0o100666, uid: 7 }, "win32", 501)).toBeUndefined();
  });

  it("splits into what goes under, over and beside the user's config", () => {
    const layer = managedLayer(
      MANAGED,
      'server = "https://s.example"\ntheme = "dark"\n[capture]\nremotes = ["github.com/acme"]\nexclude = ["a/b"]',
    );
    expect(layer.override.tree).toEqual({
      server: "https://s.example",
      capture: { remotes: ["github.com/acme"] },
    });
    expect(layer.override.drop).toEqual(["server", "serverless", "local"]);
    expect(layer.base.tree).toEqual({ theme: "dark", capture: {} });
    expect(layer.additions).toEqual([
      { origin: MANAGED, list: ["capture", "exclude"], items: ["a/b"] },
    ]);
  });
});
