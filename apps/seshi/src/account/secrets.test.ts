import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FallbackSecrets,
  FileSecrets,
  fileStamp,
  MemorySecrets,
  rememberedSecrets,
  type SecretBackend,
  writePrivateFile,
} from "./secrets";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-secrets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A keychain that is not there, as on a Linux machine without a secret service. */
function brokenKeychain(): SecretBackend {
  const fail = () => Promise.reject(new Error("no secret service"));
  return { kind: "keychain", get: fail, set: fail, delete: fail };
}

describe("the credentials file (F8.2 fallback)", () => {
  it("keeps secrets in a file only its owner can read, and removes it when empty", async () => {
    const path = join(dir, "seshi", "credentials.json");
    const file = new FileSecrets(path);
    expect(await file.get("a")).toBeNull();
    await file.set("a", "one");
    await file.set("b", "two");
    expect(await file.get("a")).toBe("one");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ schema: "seshi/secrets/1" });
    expect(await file.delete("a")).toBe(true);
    expect(await file.delete("a")).toBe(false);
    expect(await file.delete("b")).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("writes atomically and leaves no temporary file", () => {
    const path = join(dir, "x", "f.json");
    writePrivateFile(path, "one");
    writePrivateFile(path, "two");
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(existsSync(join(dir, "x"))).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(dir, "x")).mode & 0o777).toBe(0o700);
  });
});

describe("the keychain with a file fallback", () => {
  it("uses the keychain when it works, and keeps no copy in the file", async () => {
    const keychain = new MemorySecrets();
    const file = new FileSecrets(join(dir, "credentials.json"));
    await file.set("k", "stale");
    const secrets = new FallbackSecrets(keychain, file);
    await secrets.set("k", "v");
    expect(keychain.values.get("k")).toBe("v");
    expect(await file.get("k")).toBeNull();
    expect(secrets.kind).toBe("memory");
    expect(secrets.placed.get("k")).toBe("memory");
    expect(await secrets.get("k")).toBe("v");
    expect(await secrets.delete("k")).toBe(true);
    expect(await secrets.get("k")).toBeNull();
  });

  it("falls back to the file when there is no keychain, and says why", async () => {
    const file = new FileSecrets(join(dir, "credentials.json"));
    const secrets = new FallbackSecrets(brokenKeychain(), file);
    await secrets.set("k", "v");
    expect(secrets.fellBack).toBe("no secret service");
    expect(secrets.kind).toBe("file");
    expect(await file.get("k")).toBe("v");
    expect(await secrets.get("k")).toBe("v");
    expect(await secrets.delete("k")).toBe(true);
    expect(await secrets.get("k")).toBeNull();
  });

  it("finds a secret in the file when the keychain lacks it", async () => {
    const file = new FileSecrets(join(dir, "credentials.json"));
    await file.set("k", "from-file");
    expect(await new FallbackSecrets(new MemorySecrets(), file).get("k")).toBe("from-file");
  });
});

/** A keychain that counts its reads: on macOS each one can be a password dialog. */
function countingKeychain(): MemorySecrets & { reads: number } {
  const keychain = Object.assign(new MemorySecrets(), { reads: 0 });
  const get = keychain.get.bind(keychain);
  keychain.get = (name: string) => {
    keychain.reads++;
    return get(name);
  };
  return keychain;
}

describe("remembered keychain reads", () => {
  it("asks the keychain once for a secret read again and again, as the uploader does", async () => {
    const keychain = countingKeychain();
    await keychain.set("device", "tok");
    const secrets = rememberedSecrets(keychain);
    for (let i = 0; i < 20; i++) expect(await secrets.get("device")).toBe("tok");
    expect(await secrets.get("missing")).toBeNull();
    expect(await secrets.get("missing")).toBeNull();
    expect(keychain.reads).toBe(2);
    expect(secrets.kind).toBe("memory");
  });

  it("answers with what this process wrote or deleted, without reading it back", async () => {
    const keychain = countingKeychain();
    const secrets = rememberedSecrets(keychain);
    await secrets.set("session", "one");
    expect(await secrets.get("session")).toBe("one");
    expect(await secrets.delete("session")).toBe(true);
    expect(await secrets.get("session")).toBeNull();
    expect(keychain.reads).toBe(0);
  });

  it("reads again when the logins file changes, or after a while", async () => {
    const keychain = countingKeychain();
    await keychain.set("device", "old");
    const logins = join(dir, "logins.json");
    let at = 0;
    const secrets = rememberedSecrets(keychain, {
      stamp: () => fileStamp(logins),
      ttlMs: 1000,
      now: () => at,
    });
    expect(await secrets.get("device")).toBe("old");
    // Another process signs in again: a new token, and the logins file rewritten.
    await keychain.set("device", "new");
    writePrivateFile(logins, "{}\n");
    expect(await secrets.get("device")).toBe("new");
    await keychain.set("device", "newer");
    expect(await secrets.get("device")).toBe("new");
    at = 1000;
    expect(await secrets.get("device")).toBe("newer");
    expect(keychain.reads).toBe(3);
  });

  it("shares one keychain read between concurrent reads of a secret", async () => {
    const keychain = countingKeychain();
    await keychain.set("device", "tok");
    const secrets = rememberedSecrets(keychain);
    const values = await Promise.all([1, 2, 3].map(() => secrets.get("device")));
    expect(values).toEqual(["tok", "tok", "tok"]);
    expect(keychain.reads).toBe(1);
  });

  it("does not remember a read that a sign-in elsewhere or a write here overtook", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keychain = countingKeychain();
    await keychain.set("device", "old");
    const get = keychain.get;
    keychain.get = async (name: string) => {
      const value = await get(name);
      await gate;
      return value;
    };
    const logins = join(dir, "logins.json");
    const secrets = rememberedSecrets(keychain, { stamp: () => fileStamp(logins) });
    const slow = secrets.get("device");
    await keychain.set("device", "new");
    writePrivateFile(logins, "{}\n");
    // The new profile must not share an in-flight read for the old one.
    keychain.get = get;
    const fresh = secrets.get("device");
    release();
    expect(await slow).toBe("old");
    expect(await fresh).toBe("new");
    expect(await secrets.get("device")).toBe("new");

    // A write by this process while a read waits wins over that read.
    const own = rememberedSecrets(keychain);
    let open: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    keychain.get = async (name: string) => {
      const value = await get(name);
      await held;
      return value;
    };
    const pending = own.get("device");
    await own.set("device", "mine");
    open();
    expect(await pending).toBe("new");
    expect(await own.get("device")).toBe("mine");
  });

  it("does not remember a failed read, so a locked keychain is asked again", async () => {
    let locked = true;
    const keychain: SecretBackend = {
      kind: "keychain",
      get: async () => {
        if (locked) throw new Error("locked");
        return "tok";
      },
      set: async () => {},
      delete: async () => false,
    };
    const secrets = new FallbackSecrets(
      rememberedSecrets(keychain),
      new FileSecrets(join(dir, "credentials.json")),
    );
    expect(await secrets.get("device")).toBeNull();
    locked = false;
    expect(await secrets.get("device")).toBe("tok");
  });
});
