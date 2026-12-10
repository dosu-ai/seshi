import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../commands/index";
import { openAccount } from "./account";
import { FallbackSecrets, FileSecrets } from "./secrets";

describe("openAccount: where secrets go", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-account-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const ctx = (env: Record<string, string> = {}): CommandContext => ({
    argv: [],
    // The CLI config folder under home/config whatever the platform (%APPDATA% on Windows).
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      APPDATA: join(home, "config"),
      ...env,
    },
    stdout: () => {},
    stderr: () => {},
    integrations: async () => [],
  });

  function cliConfig(toml: string) {
    mkdirSync(join(home, "config/seshi"), { recursive: true });
    writeFileSync(join(home, "config/seshi/config.toml"), toml);
  }

  it("uses the keychain with the file as fallback by default (nothing is asked yet)", () => {
    expect(openAccount(ctx()).secrets).toBeInstanceOf(FallbackSecrets);
  });

  it("keeps credentials in credentials.json only with keychain = false", () => {
    cliConfig("keychain = false\n");
    const secrets = openAccount(ctx()).secrets;
    expect(secrets).toBeInstanceOf(FileSecrets);
    expect((secrets as FileSecrets).path).toBe(join(home, "config/seshi/credentials.json"));
  });

  it("takes SESHI_KEYCHAIN=false from the environment, over the file", () => {
    cliConfig("keychain = true\n");
    expect(openAccount(ctx({ SESHI_KEYCHAIN: "false" })).secrets).toBeInstanceOf(FileSecrets);
  });

  it("says whether the configured username came from SESHI_USER or the file", () => {
    cliConfig('user = "alice"\n');
    expect(openAccount(ctx()).user).toEqual({ user: "alice", from: "config" });
    expect(openAccount(ctx({ SESHI_USER: "bob@acme.com" })).user).toEqual({
      user: "bob@acme.com",
      from: "SESHI_USER",
    });
  });

  it("warns when keychain = false hides a login whose secrets are in the keychain", () => {
    mkdirSync(join(home, "config/seshi"), { recursive: true });
    writeFileSync(
      join(home, "config/seshi/logins.json"),
      JSON.stringify({
        schema: "seshi/logins/1",
        logins: {
          "https://a.example": { server: "https://a.example", mode: "key", stored_in: "keychain" },
          "https://b.example": { server: "https://b.example", mode: "key", stored_in: "file" },
        },
      }),
    );
    const warnings: string[] = [];
    const quiet: string[] = [];
    openAccount({ ...ctx(), stderr: (line: string) => quiet.push(line) });
    expect(quiet).toEqual([]);
    openAccount({
      ...ctx({ SESHI_KEYCHAIN: "false" }),
      stderr: (line: string) => warnings.push(line),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("https://a.example keeps its secrets in the OS keychain");
  });

  it("preserves real & managed config when --server targets another server under loopback env", () => {
    const managedFile = join(home, "managed.toml");
    writeFileSync(managedFile, 'server = "https://team.example"\n');
    cliConfig('keychain = false\nuser = "alice"\n');

    const loopbackEnv = {
      SESHI_SERVER: "http://127.0.0.1:7300",
      SESHI_TOKEN: "seshi_local_tok",
      SESHI_MANAGED_CONFIG: managedFile,
    };

    const sandboxAcc = openAccount(ctx(loopbackEnv));
    expect(sandboxAcc.cli.server).toBe("http://127.0.0.1:7300");
    expect(sandboxAcc.managed).toBeUndefined();

    const remoteAcc = openAccount({
      ...ctx(loopbackEnv),
      argv: ["recent", "--server", "https://team.example"],
    });
    expect(remoteAcc.managed?.server).toBe("https://team.example");
    expect(remoteAcc.user).toEqual({ user: "alice", from: "config" });
    expect(remoteAcc.secrets).toBeInstanceOf(FileSecrets);
  });
});
