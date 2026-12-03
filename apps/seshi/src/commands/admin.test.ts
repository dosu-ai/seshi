import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@seshi/api";
import { loadConfig, serverConfigSchema } from "@seshi/config";
import { buildInstance } from "@seshi/instance";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFormats } from "../integrations";
import { main } from "../main";
import { nextLines } from "./admin";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-admin-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function seshi(argv: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: { SESHI_STORE__URL: `file://${join(dir, "bucket")}`, ...env },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const tokensIn = (text: string) =>
  [...text.matchAll(/seshi_[0-9a-f]{20}_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);

describe("seshi admin init (X5.12)", () => {
  it("prints the first admin token and the org key once, and stores only their hashes", async () => {
    const first = await seshi(["admin", "init", "--owner", "ops@acme.com"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("admin token for ops@acme.com");
    expect(first.out).toContain("org key");
    const [admin, orgKey] = tokensIn(first.out);
    expect(admin).toBeDefined();
    expect(orgKey).toBeDefined();
    const stored = readdirSync(join(dir, "bucket", "tokens")).map((f) =>
      readFileSync(join(dir, "bucket", "tokens", f), "utf8"),
    );
    expect(stored).toHaveLength(2);
    for (const record of stored) {
      expect(record).not.toContain(admin);
      expect(record).not.toContain(orgKey);
    }
    // The server takes both.
    const config = loadConfig(serverConfigSchema, {
      env: { SESHI_STORE__URL: `file://${join(dir, "bucket")}` },
    }).config;
    const app = createApp(await buildInstance(config, { formats: buildFormats(), env: {} }));
    const me = (token: string, user?: string) =>
      app.fetch(
        new Request("http://seshi.test/v1/me", {
          headers: { authorization: `Bearer ${token}`, ...(user ? { "x-seshi-user": user } : {}) },
        }),
      );
    expect(await (await me(admin as string)).json()).toMatchObject({
      owner: "ops@acme.com",
      role: "admin",
    });
    expect(await (await me(orgKey as string, "bob")).json()).toMatchObject({ owner: "bob" });
  });

  it("writes the tokens to --secrets-to instead of printing them, and keeps the admin token on a rotation", async () => {
    const file = join(dir, "secrets.json");
    const url = `file://${file}`;
    const first = await seshi(["admin", "init", "--json", "--secrets-to", url]);
    expect(first.code).toBe(0);
    expect(tokensIn(first.out)).toHaveLength(0);
    const document = JSON.parse(first.out);
    expect(document.secrets_written).toBe(url);
    expect(document.admin.token).toBeUndefined();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(tokensIn(saved.admin_token)).toHaveLength(1);
    expect(saved.admin_id).toBe(document.admin.id);
    const rotated = await seshi(["admin", "init", "--rotate-org-key", "--secrets-to", url]);
    expect(rotated.code).toBe(0);
    expect(tokensIn(rotated.out)).toHaveLength(0);
    expect(rotated.out).toContain(`written to ${url}`);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.admin_token).toBe(saved.admin_token);
    expect(after.org_key).not.toBe(saved.org_key);
  });

  it("checks --secrets-to before making any token", async () => {
    const bad = await seshi([
      "admin",
      "init",
      "--secrets-to",
      `file://${join(dir, "no", "s.json")}`,
    ]);
    expect(bad.code).not.toBe(0);
    expect(existsSync(join(dir, "bucket", "tokens"))).toBe(false);
    expect((await seshi(["admin", "init", "--secrets-to", "vault://x"])).err).toContain(
      "not a target",
    );
  });

  it("prints the tokens as one JSON document with --json (F8.1)", async () => {
    const first = await seshi(["admin", "init", "--json", "--owner", "ops"]);
    expect(first.code).toBe(0);
    const document = JSON.parse(first.out);
    expect(document).toMatchObject({
      admin: { owner: "ops", id: expect.any(String) },
      org_key: { id: expect.any(String) },
      revoked: [],
    });
    expect(tokensIn(document.admin.token)).toHaveLength(1);
    expect(tokensIn(document.org_key.token)).toHaveLength(1);
    const again = await seshi(["admin", "init", "--json"]);
    expect(again.code).toBe(6);
    expect(JSON.parse(again.err)).toMatchObject({ error: { code: "conflict" } });
    const rotated = JSON.parse((await seshi(["admin", "init", "--json", "--rotate-org-key"])).out);
    expect(rotated.revoked).toEqual([document.org_key.id]);
    expect(rotated.admin).toBeUndefined();
  });

  it("refuses to run twice, makes another admin with --force, and rotates the org key", async () => {
    expect((await seshi(["admin", "init"])).code).toBe(0);
    const again = await seshi(["admin", "init"]);
    expect(again.code).toBe(6);
    expect(again.err).toContain("already set up");
    const forced = await seshi(["admin", "init", "--force"]);
    expect(forced.code).toBe(0);
    expect(tokensIn(forced.out)).toHaveLength(1);
    const rotated = await seshi(["admin", "init", "--rotate-org-key"]);
    expect(rotated.code).toBe(0);
    expect(rotated.out).toContain("revoked the old org key");
    expect(rotated.out).toContain("org key");
  });

  it("makes no org key when it is turned off", async () => {
    const result = await seshi(["admin", "init"], { SESHI_AUTH__ORG_KEY__ENABLED: "false" });
    expect(result.code).toBe(0);
    expect(tokensIn(result.out)).toHaveLength(1);
    expect(result.out).not.toContain("org key");
  });

  it("says how to start with no server config, and writes a starter one with --store", async () => {
    const none = await seshi(["admin", "init"], { SESHI_STORE__URL: "" });
    expect(none.code).toBe(3);
    expect(none.err).toContain("no server config found");
    expect(none.err).toContain("seshi admin init --store");

    const file = join(dir, "seshi.toml");
    const url = `file://${join(dir, "bucket")}`;
    const first = await seshi(["admin", "init", "--store", url, "--config", file], {
      SESHI_STORE__URL: "",
    });
    expect(first.code).toBe(0);
    expect(readFileSync(file, "utf8")).toContain(`[store]\nurl = "${url}"`);
    expect(first.out).toContain(`wrote a starter server config: ${file}`);
    expect(first.out).toContain(`1. Start the server: seshi serve --config ${file}`);
    expect(first.out).toContain("seshi login --server https://<your server> --token -");
    expect(first.out).toContain("seshi login --server https://<your server> --key -");
    expect(first.out).toContain("visible to the whole org by default");
    expect(tokensIn(first.out)).toHaveLength(2);

    const again = await seshi(["admin", "init", "--store", url, "--config", file], {
      SESHI_STORE__URL: "",
    });
    expect(again.code).toBe(2);
    expect(again.err).toContain("already exists");

    const bad = join(dir, "bad.toml");
    const refused = await seshi(["admin", "init", "--store", "nope://x", "--config", bad], {
      SESHI_STORE__URL: "",
    });
    expect(refused.code).not.toBe(0);
    expect(existsSync(bad)).toBe(false);

    // A second server config for a bucket that already has an admin is kept.
    const second = join(dir, "second.toml");
    const exists = await seshi(["admin", "init", "--store", url, "--config", second], {
      SESHI_STORE__URL: "",
    });
    expect(exists.code).not.toBe(0);
    expect(existsSync(second)).toBe(true);

    const both = await seshi(["admin", "init", "--store", url, "--config", join(dir, "c.toml")], {
      SESHI_STORE__URL: "file:///elsewhere",
    });
    expect(both.code).toBe(2);
    expect(both.err).toContain("leave out SESHI_STORE__URL");

    const nowhere = await seshi(
      ["admin", "init", "--store", url, "--config", join(dir, "no", "such", "seshi.toml")],
      { SESHI_STORE__URL: "" },
    );
    expect(nowhere.code).toBe(3);
    expect(nowhere.err).toContain("could not write");
  });

  it("leaves out starting the server on a rerun", () => {
    expect(nextLines("s.toml", true, true).join("\n")).toContain("1. Start the server");
    const rerun = nextLines("s.toml", false, true, false).join("\n");
    expect(rerun).not.toContain("Start the server");
    expect(rerun).toContain("1. On each member's machine");
  });

  it("explains its usage and stops on a bad config", async () => {
    expect((await seshi(["admin"])).code).toBe(2);
    expect((await seshi(["admin", "nope"])).err).toContain("unknown admin command");
    expect((await seshi(["admin", "init", "--bogus"])).code).toBe(2);
    expect((await seshi(["admin", "init", "--owner", "svc:x"])).err).toContain("--owner");
    const bad = await seshi(["admin", "init"], { SESHI_STORE__URLL: "x" });
    expect(bad.code).toBe(3);
    expect(bad.err).toContain("SESHI_STORE__URLL: not a setting");
  });

  it("refuses another deployment's bucket (X1.4)", async () => {
    expect((await seshi(["admin", "init"], { SESHI_STORE__DEPLOYMENT_ID: "prod" })).code).toBe(0);
    const other = await seshi(["admin", "init", "--force"], {
      SESHI_STORE__DEPLOYMENT_ID: "staging",
    });
    expect(other.code).toBe(3);
    expect(other.err).toContain("cannot use");
  });
});
