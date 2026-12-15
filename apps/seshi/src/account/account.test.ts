import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureRuntime } from "../capture-runtime";
import type { CommandContext } from "../commands/index";
import { run as logout } from "../commands/logout";
import { backendSource } from "../commands/mcp";
import { readBucketKey, readReviewKey, saveBucketKey, saveReviewKey } from "../serverless/keys";
import { openServerlessStore } from "../serverless/open";
import { accountCredential, fallbackWarning, inspectAccount, openAccount } from "./account";
import type { LoginProfile } from "./logins";
import { FallbackSecrets, FileSecrets, MemorySecrets } from "./secrets";

const server = "https://team.example";
const token = `${server} token`;
const bucket = "s3://team";
const provider = "my-provider";
const real = Bun.secrets;
let home: string;
let dir: string;
let credentials: string;
let attempts: string;
let logins: string;
let warnings: string[];
let calls: string[];
let items: Map<string, string>;
let fake: typeof Bun.secrets;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-account-"));
  dir = join(home, "config/seshi");
  credentials = join(dir, "credentials.json");
  attempts = join(dir, "keychain-migration.json");
  logins = join(dir, "logins.json");
  warnings = [];
  calls = [];
  items = new Map();
  fake = {
    async get({ name, service }) {
      calls.push(`get ${name}`);
      return service === "seshi" ? (items.get(name) ?? null) : null;
    },
    async set({ name, value }) {
      calls.push(`set ${name}`);
      items.set(name, value);
    },
    async delete({ name }) {
      calls.push(`delete ${name}`);
      return items.delete(name);
    },
  };
  Object.assign(Bun, { secrets: fake });
});
afterEach(() => {
  Object.assign(Bun, { secrets: real });
  rmSync(home, { recursive: true, force: true });
});

const ctx = (env: Record<string, string> = {}): CommandContext => ({
  argv: [],
  env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), APPDATA: join(home, "config"), ...env },
  stdout: () => {},
  stderr: (line) => warnings.push(line),
  integrations: async () => [],
});

function cliConfig(toml: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), toml);
}

const login: LoginProfile = {
  server,
  mode: "token",
  signed_in_at: "2026-12-01T00:00:00Z",
  stored_in: "keychain",
};
function legacy(...profiles: LoginProfile[]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    logins,
    JSON.stringify({
      schema: "seshi/logins/1",
      machine_id: "keep-me",
      logins: Object.fromEntries(profiles.map((profile) => [profile.server, profile])),
    }),
  );
}

describe("openAccount: where secrets go", () => {
  it("uses only the private file for new credentials and uploads by default", async () => {
    const account = await openAccount(ctx());
    expect(account.secrets).toBeInstanceOf(FileSecrets);
    expect((account.secrets as FileSecrets).path).toBe(credentials);
    expect((await account.logins.save(login, { token: "new" })).stored_in).toBe("file");
    await saveBucketKey(account.secrets, bucket, { account_key: "new-key" });
    await saveReviewKey(account.secrets, provider, "new-review");
    const reopened = await openAccount(ctx());
    expect((await accountCredential(reopened, server, "upload")).token).toBe("new");
    expect(await readBucketKey(reopened.secrets, bucket)).toEqual({ account_key: "new-key" });
    expect(await readReviewKey(reopened.secrets, provider)).toBe("new-review");
    expect(await readBucketKey(reopened.secrets, "file:///store")).toBeUndefined();
    await reopened.logins.remove(server);
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
    expect(existsSync(attempts)).toBe(false);
    if (process.platform !== "win32") expect(statSync(credentials).mode & 0o777).toBe(0o600);
  });

  it("opts in via config or env, remembering reads and falling back to the file", async () => {
    cliConfig("keychain = true\n");
    const account = await openAccount(ctx());
    expect(account.secrets).toBeInstanceOf(FallbackSecrets);
    expect((await account.logins.save(login, { token: "primary" })).stored_in).toBe("keychain");
    expect(existsSync(credentials)).toBe(false);
    cliConfig("keychain = false\n");
    const optedIn = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    for (let i = 0; i < 3; i++)
      expect(await optedIn.logins.secret(server, "token")).toBe("primary");
    expect(calls.filter((call) => call === `get ${token}`)).toHaveLength(1);
    fake.set = async () => {
      throw new Error("unavailable");
    };
    await saveReviewKey(optedIn.secrets, provider, "fallback");
    expect(fallbackWarning(optedIn)).toContain("credentials.json");
    expect(await readReviewKey(optedIn.secrets, provider)).toBe("fallback");
    expect(existsSync(attempts)).toBe(false);
  });

  it("does not migrate for injected secrets, previews, explicit false or a sandbox", async () => {
    legacy(login);
    items.set(token, "original");
    inspectAccount(ctx());
    const injected = new MemorySecrets();
    expect((await openAccount({ ...ctx(), secrets: injected })).secrets).toBe(injected);
    await openAccount(ctx({ SESHI_SERVER: "http://127.0.0.1:7300", SESHI_TOKEN: "local" }));
    cliConfig("keychain = false\n");
    const file = await openAccount(ctx());
    expect(await readReviewKey(file.secrets, provider)).toBeNull();
    cliConfig("keychain = true\n");
    const off = await openAccount(ctx({ SESHI_KEYCHAIN: "false" }));
    expect(off.secrets).toBeInstanceOf(FileSecrets);
    expect(await readBucketKey(off.secrets, bucket)).toBeUndefined();
    expect(await off.logins.secret(server, "token")).toBeNull();
    expect(await off.logins.remove(server)).toBe(true);
    expect(off.logins.get(server)).toBeUndefined();
    expect(items.get(token)).toBe("original");
    expect(calls).toEqual([]);
    expect(existsSync(attempts)).toBe(false);
  });

  it("retries MCP account opening after a TOML error without restarting", async () => {
    cliConfig("server = [");
    const source = backendSource(ctx(), {});
    await expect(source()).rejects.toThrow(/toml/i);
    cliConfig(`server = "${server}"\n`);
    await (await openAccount(ctx())).logins.save(login, { token: "current" });
    const { backend } = await source();
    expect(backend.mode).toBe("server");
    await backend.close();
  });

  it("never steals the login lock from a live writer waiting on a keychain dialog", async () => {
    const on = ctx({ SESHI_KEYCHAIN: "true" });
    const a = await openAccount(on);
    const b = await openAccount(on);
    await a.logins.save({ ...login, mode: "oidc" }, { session: "first" });
    const writing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const set = fake.set;
    fake.set = async (args) => {
      writing.resolve();
      await resume.promise;
      return set(args);
    };
    const renewal = a.logins.update(server, {}, { session: "renewed" });
    await writing.promise;
    // Advance the lock's age, not the test clock, past the ten-second stale threshold.
    const old = new Date(Date.now() - 10_200);
    utimesSync(`${logins}.~lock`, old, old);
    const removal = b.logins.remove(server);
    await Bun.sleep(60);
    const stillSignedIn = b.logins.get(server);
    resume.resolve();
    await renewal;
    expect(await removal).toBe(true);
    expect(stillSignedIn).toBeDefined();
    expect(b.logins.get(server)).toBeUndefined();
    expect(await b.logins.secret(server, "session")).toBeNull();
    expect(items.size).toBe(0);
  });

  it("says whether the configured username came from SESHI_USER or the file", async () => {
    cliConfig('user = "alice"\n');
    expect((await openAccount(ctx())).user).toEqual({ user: "alice", from: "config" });
    expect((await openAccount(ctx({ SESHI_USER: "bob@acme.com" }))).user).toEqual({
      user: "bob@acme.com",
      from: "SESHI_USER",
    });
  });

  it("preserves real & managed config when --server targets another server under loopback env", async () => {
    const managedFile = join(home, "managed.toml");
    writeFileSync(managedFile, 'server = "https://team.example"\n');
    cliConfig('keychain = false\nuser = "alice"\n');
    const loopbackEnv = {
      SESHI_SERVER: "http://127.0.0.1:7300",
      SESHI_TOKEN: "seshi_local_tok",
      SESHI_MANAGED_CONFIG: managedFile,
    };
    const sandboxAcc = await openAccount(ctx(loopbackEnv));
    expect(sandboxAcc.cli.server).toBe("http://127.0.0.1:7300");
    expect(sandboxAcc.managed).toBeUndefined();
    const remoteAcc = await openAccount({
      ...ctx(loopbackEnv),
      argv: ["recent", "--server", server],
    });
    expect(remoteAcc.managed?.server).toBe(server);
    expect(remoteAcc.user).toEqual({ user: "alice", from: "config" });
    expect(remoteAcc.secrets).toBeInstanceOf(FileSecrets);
  });
});

// Windows can refuse opening a directory for fsync. There, a copy is still usable
// but the OS must keep the original and the user must see a cleanup warning.
function canSyncDirectory(): boolean {
  try {
    const fd = fs.openSync(tmpdir(), "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
const cleanup = canSyncDirectory();
function expectCleanup(count: number) {
  expect(warnings).toEqual(
    cleanup ? [] : Array(count).fill(expect.stringContaining("old entries may remain")),
  );
}
function deletion(name: string) {
  return cleanup ? [`delete ${name}`] : [];
}

describe("one-time keychain migration", () => {
  it("commits each login and all its secrets before cleanup; skips proxy and file profiles", async () => {
    const org = "https://org.example";
    const oidc = "https://oidc.example";
    const proxy = { ...login, server: "https://proxy.example", mode: "proxy" as const };
    const file = { ...login, server: "https://file.example", stored_in: "file" };
    legacy(
      login,
      { ...login, server: org, mode: "org_key" },
      {
        ...login,
        server: oidc,
        mode: "oidc",
        owner: "alice",
        device: { id: "d", expires_at: "2099-01-01T00:00:00Z" },
      },
      proxy,
      file,
    );
    const original = {
      [token]: "pasted",
      [`${org} org_key`]: "organization",
      [`${oidc} session`]: "jwt",
      [`${oidc} refresh`]: "refresh-credential",
      [`${oidc} device`]: "upload-credential",
    };
    items = new Map(Object.entries(original));
    const deleted: string[] = [];
    fake.delete = async ({ name }) => {
      const url = name.split(" ")[0] as string;
      const stored = JSON.parse(readFileSync(credentials, "utf8")).secrets;
      const profiles = JSON.parse(readFileSync(logins, "utf8")).logins;
      if (
        profiles[url].stored_in === "file" &&
        Object.entries(original).every(
          ([key, value]) => !key.startsWith(url) || stored[key] === value,
        )
      )
        deleted.push(name);
      return items.delete(name);
    };
    const account = await openAccount(ctx());
    expect(deleted.sort()).toEqual(cleanup ? Object.keys(original).sort() : []);
    expect(items.size).toBe(cleanup ? 0 : Object.keys(original).length);
    expect(calls.sort()).toEqual(
      Object.keys(original)
        .map((name) => `get ${name}`)
        .sort(),
    );
    expect(await account.logins.machineId()).toBe("keep-me");
    expect(account.logins.get(oidc)).toMatchObject({ owner: "alice", stored_in: "file" });
    expect(account.logins.get(proxy.server)).toEqual(proxy);
    expect(account.logins.get(file.server)).toEqual(file);
    expect(readFileSync(logins, "utf8")).not.toContain("upload-credential");
    expect(readFileSync(attempts, "utf8")).not.toContain("refresh-credential");
    if (process.platform !== "win32") expect(statSync(credentials).mode & 0o777).toBe(0o600);
    calls.length = 0;
    const reopened = await openAccount(ctx());
    expect((await accountCredential(reopened, oidc, "upload")).token).toBe("upload-credential");
    expect(calls).toEqual([]);
    expectCleanup(3);
  });

  it("keeps existing file values, including an unrelated secret and a split login", async () => {
    legacy({ ...login, mode: "oidc" });
    const file = new FileSecrets(credentials);
    await file.set(`${server} session`, "new");
    await file.set("other", "keep");
    items.set(`${server} session`, "old");
    items.set(`${server} device`, "device");
    const account = await openAccount(ctx());
    expect(await account.logins.secret(server, "session")).toBe("new");
    expect(await account.logins.secret(server, "device")).toBe("device");
    expect(await file.get("other")).toBe("keep");
    expect(items.get(`${server} session`)).toBe("old");
    expectCleanup(1);
    await logout({ ...ctx(), argv: ["--all"] });
    expect(warnings.at(-1)).toContain("may remain in the OS keychain");
  });

  it("recovers the keychain half when one fallback write marked the whole login as file", async () => {
    const old = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    const set = fake.set;
    fake.set = async (options) => {
      if (options.name.endsWith(" session")) throw new Error("too large");
      return set(options);
    };
    const saved = await old.logins.save(
      { ...login, mode: "oidc", device: { id: "d", expires_at: "2099-01-01T00:00:00Z" } },
      { session: "large", device: "uploader" },
    );
    expect(saved.stored_in).toBe("file");
    expect(items.get(`${server} device`)).toBe("uploader");
    expect(saved.keychain_parts).toEqual(["device"]);
    // Reproduce the old on-disk format, which had no per-secret placement.
    const { keychain_parts: _parts, generation: _generation, ...prior } = saved;
    legacy(prior);
    calls.length = 0;
    const account = await openAccount(ctx());
    expect((await accountCredential(account, server, "upload")).token).toBe("uploader");
    expect(await account.logins.secret(server, "session")).toBe("large");
    expect(calls).toEqual([
      `get ${server} refresh`,
      `get ${server} device`,
      ...deletion(`${server} device`),
    ]);
    rmSync(attempts);
    calls.length = 0;
    await openAccount(ctx());
    expect(calls).toEqual([]);
    expectCleanup(1);
  });

  it("does not probe for a bucket key when the store config supplies credentials", async () => {
    const config = join(home, "bucket.toml");
    writeFileSync(
      config,
      `[store]\nurl = "${bucket}"\nregion = "us-east-1"\n[store.credentials]\naccess_key_id = "id"\nsecret_access_key = "private"\n`,
    );
    cliConfig(`[serverless]\nconfig = ${JSON.stringify(config)}\nowner = "tester"\n`);
    const account = await openAccount(ctx());
    const { storage } = await openServerlessStore(account);
    expect(storage.url).toBe(bucket);
    expect(calls).toEqual([]);
    expect(existsSync(attempts)).toBe(false);
  });

  it("moves actual bucket and review keys on demand once, even across concurrent readers", async () => {
    const key = { access_key_id: "id", secret_access_key: "private" };
    items.set(`bucket ${bucket}`, JSON.stringify(key));
    items.set(`review ${provider}`, "model-key");
    const readers = await Promise.all([openAccount(ctx()), openAccount(ctx())]);
    expect(calls).toEqual([]);
    await Promise.all(
      readers.map(async ({ secrets }) => {
        expect(await readBucketKey(secrets, bucket)).toEqual(key);
        expect(await readReviewKey(secrets, provider)).toBe("model-key");
      }),
    );
    const reopened = await openAccount(ctx());
    expect(await readReviewKey(reopened.secrets, provider)).toBe("model-key");
    expect(calls).toEqual([
      `get bucket ${bucket}`,
      ...deletion(`bucket ${bucket}`),
      `get review ${provider}`,
      ...deletion(`review ${provider}`),
    ]);
    expect(items.size).toBe(cleanup ? 0 : 2);
    expectCleanup(2);
  });

  it("does not delete a replacement review key written during migration", async () => {
    const migrating = await openAccount(ctx());
    const optedIn = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    const name = `review ${provider}`;
    items.set(name, "old");
    const get = fake.get;
    let replacement: Promise<void> | undefined;
    fake.get = async (options) => {
      const value = await get(options);
      replacement = saveReviewKey(optedIn.secrets, provider, "replacement");
      return value;
    };
    await readReviewKey(migrating.secrets, provider);
    await replacement;
    expect([...items.values()]).toEqual(["replacement"]);
    fake.get = get;
    const reopened = await openAccount(ctx());
    expect(await readReviewKey(reopened.secrets, provider)).toBe("replacement");
    expect(items.size).toBe(cleanup ? 0 : 1);
    expectCleanup(2);
  });

  it.skipIf(!cleanup)(
    "a delete that finishes after the deadline cannot remove a replacement review key",
    async () => {
      const name = `review ${provider}`;
      items.set(name, "previous");
      const late = Promise.withResolvers<void>();
      const remove = fake.delete;
      let pending: Promise<boolean> | undefined;
      fake.delete = (args) => {
        pending = late.promise.then(() => remove(args));
        return pending;
      };
      const account = await openAccount(ctx());
      expect(await readReviewKey(account.secrets, provider)).toBe("previous");
      expect(pending).toBeDefined();
      expect(warnings[0]).toContain("old entries may remain");
      fake.delete = remove;
      const on = ctx({ SESHI_KEYCHAIN: "true" });
      await saveReviewKey((await openAccount(on)).secrets, provider, "replacement");
      late.resolve();
      await pending;
      expect(await new FileSecrets(credentials).get(name)).toBeNull();
      expect(await readReviewKey((await openAccount(on)).secrets, provider)).toBe("replacement");
      expect(await readReviewKey((await openAccount(ctx())).secrets, provider)).toBe("replacement");
    },
  );

  it.skipIf(!cleanup)(
    "leaves a new login intact when an earlier keychain delete finishes after timeout",
    async () => {
      legacy(login);
      items.set(token, "previous");
      const late = Promise.withResolvers<void>();
      const remove = fake.delete;
      let pending: Promise<boolean> | undefined;
      fake.delete = (args) => {
        pending = late.promise.then(() => remove(args));
        return pending;
      };
      const migrated = await openAccount(ctx());
      expect(pending).toBeDefined();
      expect(migrated.logins.get(server)?.keychain_cleanup).toBe(true);
      fake.delete = remove;
      const on = ctx({ SESHI_KEYCHAIN: "true" });
      await (await openAccount(on)).logins.save(login, { token: "replacement" });
      late.resolve();
      await pending;
      expect(await new FileSecrets(credentials).get(token)).toBeNull();
      expect((await accountCredential(await openAccount(on), server, "read")).token).toBe(
        "replacement",
      );
      expect((await accountCredential(await openAccount(ctx()), server, "read")).token).toBe(
        "replacement",
      );
    },
  );

  it("uses Bob's file login after Alice's migration was denied, even after opt-in", async () => {
    legacy({ ...login, owner: "alice" });
    items.set(token, "alice-token");
    const get = fake.get;
    fake.get = async () => {
      throw new Error("denied");
    };
    const account = await openAccount(ctx());
    await account.logins.save({ ...login, owner: "bob" }, { token: "bob-token" });
    fake.get = get;
    const optedIn = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    expect((await accountCredential(optedIn, server, "read")).token).toBe("bob-token");
    rmSync(credentials);
    await expect(accountCredential(optedIn, server, "upload")).rejects.toThrow(/gone/);
    expect(calls).toEqual([]);
  });

  it("migrates rotated opt-in credentials on return to the default, retaining the file device", async () => {
    legacy({
      ...login,
      mode: "oidc",
      session: { issued_at: login.signed_in_at, expires_at: "2099-01-01" },
      device: { id: "d", expires_at: "2099-01-01" },
    });
    items.set(`${server} session`, "first");
    items.set(`${server} refresh`, "old-refresh");
    items.set(`${server} device`, "upload");
    await openAccount(ctx());
    const on = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    await on.logins.update(server, {}, { session: "renewed", refresh: "rotated" });
    expect(await new FileSecrets(credentials).get(`${server} session`)).toBeNull();
    const reopened = await openAccount(ctx());
    expect((await accountCredential(reopened, server, "read")).token).toBe("renewed");
    expect(await reopened.logins.secret(server, "refresh")).toBe("rotated");
    expect((await accountCredential(reopened, server, "upload")).token).toBe("upload");
    expect(items.size).toBe(cleanup ? 0 : 3);
    expectCleanup(2);
  });

  it("keeps all OS parts when a known rotated refresh token is unavailable", async () => {
    const on = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    await on.logins.save({ ...login, mode: "oidc" }, { session: "first", refresh: "old" });
    const renewed = await on.logins.update(server, {}, { session: "renewed", refresh: "rotated" });
    items.delete(`${server} refresh`);
    const reopened = await openAccount(ctx());
    expect(reopened.logins.get(server)).toEqual(renewed);
    expect(items.get(`${server} session`)).toBe("renewed");
    expect(existsSync(credentials)).toBe(false);
    expect(warnings[0]).toContain("Originals left in place");
  });

  it.each(["off", "denied"])(
    "warns at logout with keychain credentials left behind: %s",
    async (state) => {
      legacy(login);
      items.set(token, "private");
      if (state === "off") cliConfig("keychain = false");
      else {
        fake.get = async () => {
          calls.push("get");
          throw new Error("denied");
        };
        await openAccount(ctx());
        calls.length = warnings.length = 0;
      }
      const output: string[] = [];
      expect(
        await logout({ ...ctx(), argv: ["--all", "--json"], stdout: (line) => output.push(line) }),
      ).toBe(0);
      expect(JSON.parse(output.join("")).servers).toEqual([{ server, signed_out: true }]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/keychain.*remove.*seshi/i);
      expect(warnings[0]).not.toContain("private");
      expect(items.get(token)).toBe("private");
      expect(calls).toEqual([]);
    },
  );

  it("remembers a missing optional key and warns only once for a refused key", async () => {
    fake.get = async ({ name }) => {
      calls.push(name);
      if (name.startsWith("review ")) throw new Error("do-not-print");
      return null;
    };
    for (let i = 0; i < 2; i++) {
      const { secrets } = await openAccount(ctx());
      expect(await readBucketKey(secrets, bucket)).toBeUndefined();
      expect(await readReviewKey(secrets, provider)).toBeNull();
    }
    expect(calls).toEqual([`bucket ${bucket}`, `review ${provider}`]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("seshi review key set");
    expect(warnings[0]).not.toContain("do-not-print");
  });

  it("leaves a denied login intact, warns once and permits an intentional retry", async () => {
    legacy({ ...login, mode: "oidc" });
    items.set(`${server} session`, "readable");
    const get = fake.get;
    fake.get = async (options) => {
      if (options.name.endsWith(" refresh")) throw new Error("secret-error");
      return get(options);
    };
    await Promise.all([openAccount(ctx()), openAccount(ctx())]);
    const reopened = await openAccount(ctx());
    expect(calls).toEqual([`get ${server} session`]);
    expect(items.get(`${server} session`)).toBe("readable");
    expect(existsSync(credentials)).toBe(false);
    expect(reopened.logins.get(server)?.stored_in).toBe("keychain");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("seshi login");
    expect(warnings[0]).not.toContain("secret-error");
    fake.get = get;
    rmSync(attempts);
    expect((await openAccount(ctx())).logins.get(server)?.stored_in).toBe("file");
  });

  it("gives a fresh keychain sign-in its own attempt after a missed migration", async () => {
    legacy(login);
    await openAccount(ctx());
    expect(warnings).toHaveLength(1);
    const optedIn = await openAccount(ctx({ SESHI_KEYCHAIN: "true" }));
    await optedIn.logins.save(
      { ...login, signed_in_at: "2026-12-02T00:00:00Z" },
      { token: "fresh" },
    );
    calls.length = 0;
    const account = await openAccount(ctx());
    expect(await account.logins.secret(server, "token")).toBe("fresh");
    expect(calls).toEqual([`get ${token}`, ...deletion(token)]);
    expect(warnings).toHaveLength(cleanup ? 1 : 2);
  });

  it("does not mark a missing token as migrated or keep asking for it", async () => {
    legacy(login);
    for (let i = 0; i < 2; i++)
      expect((await openAccount(ctx())).logins.get(server)).toEqual(login);
    expect(calls).toEqual([`get ${token}`]);
    expect(warnings).toHaveLength(1);
  });

  it("leaves all entries alone if a recorded upload device is missing", async () => {
    const oidc = {
      ...login,
      mode: "oidc" as const,
      device: { id: "d", expires_at: "2099-01-01T00:00:00Z" },
    };
    legacy(oidc);
    items.set(`${server} session`, "session");
    items.set(`${server} refresh`, "refresh");
    await openAccount(ctx());
    expect((await openAccount(ctx())).logins.get(server)).toEqual(oidc);
    expect(existsSync(credentials)).toBe(false);
    expect(calls).toEqual([
      `get ${server} session`,
      `get ${server} refresh`,
      `get ${server} device`,
    ]);
    expect(warnings).toHaveLength(1);
  });

  it("never asks the OS if the attempt cannot be recorded", async () => {
    legacy(login);
    mkdirSync(attempts);
    const account = await openAccount(ctx());
    expect(account.logins.get(server)).toEqual(login);
    expect(await readReviewKey(account.secrets, provider)).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("keychain-migration.json");
    expect(calls).toEqual([]);
  });

  it("logs one safe recovery hint if the detached uploader encounters a denial first", async () => {
    legacy(login);
    fake.get = async () => {
      throw new Error("private details");
    };
    const log: string[] = [];
    const uploader = await captureRuntime(ctx(), { log: (line) => log.push(line) });
    await uploader.close();
    await openAccount(ctx());
    expect(log).toEqual(warnings);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("seshi login");
    expect(log[0]).not.toContain("private details");
  });

  it("skips keychain access if it cannot read the profile file", async () => {
    mkdirSync(logins, { recursive: true });
    await openAccount(ctx());
    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("read or lock");
  });

  it("does not overwrite a damaged secrets object or discard the original", async () => {
    legacy(login);
    const damaged = JSON.stringify({ secrets: [] });
    writeFileSync(credentials, damaged);
    items.set(token, "original");
    expect((await openAccount(ctx())).logins.get(server)).toEqual(login);
    expect(readFileSync(credentials, "utf8")).toBe(damaged);
    expect(items.get(token)).toBe("original");
    expect(warnings).toHaveLength(1);
  });

  it("does not echo credentials from a JSON parse error", async () => {
    legacy(login);
    writeFileSync(credentials, '{"secrets":{"name":sensitiveToken}}');
    const account = await openAccount(ctx());
    await expect(account.logins.secret(server, "token")).rejects.toThrow("invalid JSON");
    expect(warnings.join(" ")).not.toContain("sensitiveToken");
    expect(calls).toEqual([]);
  });

  it("does not delete the keychain source when the file cannot be committed", async () => {
    legacy(login);
    fake.get = async () => {
      mkdirSync(credentials);
      return "not-persisted";
    };
    expect((await openAccount(ctx())).logins.get(server)).toEqual(login);
    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("does not delete after copying if the profile commit fails", async () => {
    legacy(login);
    fake.get = async () => {
      rmSync(logins);
      mkdirSync(logins);
      return "copied";
    };
    const account = await openAccount(ctx());
    expect(await account.logins.secret(server, "token")).toBe("copied");
    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Originals left in place");
  });

  it.each(["credentials", "logins", ...(cleanup ? ["directory", "slots"] : [])])(
    "keeps the OS copy if %s fsync fails",
    async (failure) => {
      legacy(login);
      items.set(token, "copy-me");
      const synced: string[] = [];
      const sync = fs.fsyncSync;
      const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const { ino } = fs.fstatSync(fd);
        const paths = {
          credentials,
          logins,
          directory: dir,
          slots: join(dir, "keychain-slots.json"),
        };
        const label = Object.entries(paths).find(
          ([, path]) => existsSync(path) && statSync(path).ino === ino,
        )?.[0];
        if (label) synced.push(label);
        if (label === failure) throw new Error("sync failed");
        sync(fd);
      });
      try {
        await openAccount(ctx());
      } finally {
        spy.mockRestore();
      }
      expect(synced).toContain(failure);
      expect(items.get(token)).toBe("copy-me");
      expect(calls).toEqual([`get ${token}`]);
      expect(warnings).toHaveLength(1);
    },
  );

  it("survives cleanup failure without asking again", async () => {
    legacy(login);
    items.set(token, "copied");
    fake.delete = async () => {
      throw new Error("locked");
    };
    await openAccount(ctx());
    const account = await openAccount(ctx());
    expect(account.logins.get(server)?.stored_in).toBe("file");
    expect(await account.logins.secret(server, "token")).toBe("copied");
    expect(calls).toEqual([`get ${token}`]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("old entries may remain");
    expect(await logout({ ...ctx(), argv: ["--all"] })).toBe(0);
    expect(warnings[1]).toContain("may remain in the OS keychain");
    expect(calls).toEqual([`get ${token}`]);
  });

  it("bounds a hung read, ignores late resolution and leaves other keys for next time", async () => {
    const other = "https://other.example";
    legacy(login, { ...login, server: other });
    const get = fake.get;
    let resolve!: (value: string) => void;
    fake.get = ({ name }) => {
      calls.push(name);
      return new Promise<string>((done) => {
        resolve = done;
      });
    };
    const start = Date.now();
    await openAccount(ctx());
    expect(Date.now() - start).toBeLessThan(5000);
    expect(calls).toEqual([token]);
    resolve("late");
    fake.get = get;
    items.set(`${other} token`, "available");
    const account = await openAccount(ctx());
    expect(account.logins.get(server)).toEqual(login);
    expect(await account.logins.secret(server, "token")).toBeNull();
    expect(await account.logins.secret(other, "token")).toBe("available");
    expect(calls).toEqual([token, `get ${other} token`, ...deletion(`${other} token`)]);
    expect(warnings).toHaveLength(cleanup ? 1 : 2);
  });

  it("serializes CLI, uploader and another file writer without losing updates", async () => {
    legacy(login);
    items.set(token, "once");
    const get = fake.get;
    fake.get = async (options) => {
      await Bun.sleep(40);
      return get(options);
    };
    const [uploader, cli] = await Promise.all([
      captureRuntime(ctx()),
      openAccount(ctx()),
      new FileSecrets(credentials).set("other", "keep"),
    ]);
    try {
      expect((await accountCredential(cli, server, "read")).token).toBe("once");
      expect((await accountCredential(uploader.account, server, "upload")).token).toBe("once");
    } finally {
      await uploader.close();
    }
    expect(await cli.secrets.get("other")).toBe("keep");
    expect(calls).toEqual([`get ${token}`, ...deletion(token)]);
    expectCleanup(1);
  });
});
