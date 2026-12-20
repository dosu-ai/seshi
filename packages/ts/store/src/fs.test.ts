import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsStore, STALE_LOCK_MS } from "./fs";
import { gunzipJson, gzipJsonDeterministic } from "./json";
import { keys } from "./layout";
import { deleteUnlessWrittenSince, type Published, probe, publishObject } from "./publish";
import {
  type DeleteOptions,
  getBytes,
  PreconditionFailed,
  type PutOptions,
  type Store,
  StoreError,
  updateObject,
} from "./store";

let dir: string;
let store: FsStore;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | null | undefined) => (b ? new TextDecoder().decode(b) : null);
const md5 = (s: string) => createHash("md5").update(s).digest("hex");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-fs-"));
  store = new FsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("FsStore", () => {
  it("round-trips objects with the MD5 of their bytes as the etag", async () => {
    expect(await store.put("a/b/c.txt", enc("hello"))).toEqual({ etag: md5("hello") });
    expect(await store.get("a/b/c.txt")).toEqual({ body: enc("hello"), etag: md5("hello") });
    expect(await store.stat("a/b/c.txt")).toEqual({
      size: 5,
      etag: md5("hello"),
      modified: expect.any(String),
    });
    await store.put("a/b/c.txt", enc("hello!"));
    expect((await store.stat("a/b/c.txt"))?.etag).toBe(md5("hello!"));
    expect(await store.get("a/b/missing")).toBeNull();
    expect(await store.stat("a/b/missing")).toBeNull();
    expect(await getBytes(store, "a/b/c.txt")).toEqual(enc("hello!"));
  });

  it("accepts a file:// URL and refuses keys that escape the root or name its own files", async () => {
    const viaUrl = new FsStore(`file://${dir}`);
    expect(viaUrl.root).toBe(store.root);
    expect(viaUrl.url.startsWith("file://")).toBe(true);
    await expect(store.put("../x", enc("x"))).rejects.toBeInstanceOf(StoreError);
    await expect(store.get("/abs")).rejects.toBeInstanceOf(StoreError);
    await expect(store.put("a.~lock", enc("x"))).rejects.toBeInstanceOf(StoreError);
    await expect(store.put("a.tmp", enc("x"))).rejects.toBeInstanceOf(StoreError);
  });

  it("lists in key order with startAfter and limit, ignoring temp and lock files", async () => {
    for (const k of ["p/3", "p/1", "p/2", "q/1", "p/sub/x"]) await store.put(k, enc(k));
    writeFileSync(join(dir, "p", "4.~lock"), "123");
    writeFileSync(join(dir, "p", "5.abc.tmp"), "x");
    expect((await store.list("p/")).keys).toEqual(["p/1", "p/2", "p/3", "p/sub/x"]);
    expect(await store.list("p/", { startAfter: "p/2", limit: 1 })).toEqual({
      keys: ["p/3"],
      truncated: true,
    });
    expect((await store.list("zzz/")).keys).toEqual([]);
    expect((await store.list("")).keys).toHaveLength(5);
  });

  it("deletes idempotently and leaves no lock behind", async () => {
    await store.put("d", enc("x"));
    await store.delete("d");
    await store.delete("d");
    expect(await store.get("d")).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("conditional writes", () => {
  it("If-None-Match creates once and refuses an existing object", async () => {
    expect(await store.put("k", enc("one"), { ifNoneMatch: "*" })).toEqual({ etag: md5("one") });
    await expect(store.put("k", enc("two"), { ifNoneMatch: "*" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    expect(dec(await getBytes(store, "k"))).toBe("one");
  });

  it("If-Match replaces only the version read, and refuses a missing object", async () => {
    const first = await store.put("k", enc("one"));
    await store.put("k", enc("two"), { ifMatch: first.etag });
    await expect(store.put("k", enc("three"), { ifMatch: first.etag })).rejects.toThrow(
      /changed since it was read/,
    );
    expect(dec(await getBytes(store, "k"))).toBe("two");
    await expect(store.put("gone", enc("x"), { ifMatch: md5("x") })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  it("deletes with If-Match only the version read", async () => {
    const put = await store.put("k", enc("one"));
    await store.put("k", enc("two"));
    await expect(store.delete("k", { ifMatch: put.etag })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    await store.delete("k", { ifMatch: md5("two") });
    expect(await store.get("k")).toBeNull();
    // A missing object is not an error.
    await store.delete("k", { ifMatch: md5("two") });
  });

  it("serializes read-modify-write: concurrent increments all land", async () => {
    await store.put("counter", enc("0"));
    await Promise.all(
      Array.from({ length: 12 }, () =>
        updateObject(store, "counter", (current) => enc(String(Number(dec(current?.body)) + 1)), {
          retries: 50,
          sleep: () => new Promise((r) => setTimeout(r, Math.random() * 3)),
        }),
      ),
    );
    expect(dec(await getBytes(store, "counter"))).toBe("12");
  });

  it("serializes read-modify-write across processes on one machine (X6.1)", async () => {
    // Each child is its own process with its own FsStore: only the lock files keep them apart.
    const here = fileURLToPath(new URL(".", import.meta.url));
    const script = `
      import { FsStore } from ${JSON.stringify(join(here, "fs.ts"))};
      import { updateObject } from ${JSON.stringify(join(here, "store.ts"))};
      const store = new FsStore(process.argv[1]);
      const dec = (b) => (b ? new TextDecoder().decode(b) : "0");
      for (let i = 0; i < 10; i++) {
        await updateObject(store, "counter", (c) => new TextEncoder().encode(String(Number(dec(c?.body)) + 1)),
          { retries: 200, sleep: (ms) => new Promise((r) => setTimeout(r, Math.random() * 4)) });
      }
    `;
    const run = promisify(execFile);
    // The children run TypeScript, so they need Bun whatever runs the tests.
    const bun = process.versions.bun ? process.execPath : "bun";
    await Promise.all(
      Array.from({ length: 4 }, () => run(bun, ["-e", script, dir], { timeout: 30_000 })),
    );
    expect(dec(await getBytes(store, "counter"))).toBe("40");
    expect(await readdir(dir)).toEqual(["counter"]);
  }, 40_000);

  it("never deletes a lock it does not hold", async () => {
    await store.put("k", enc("one"));
    // Another writer's fresh lock: a put waits for it rather than removing it, and gives up
    // with the lock still in place once it has waited long enough.
    const lock = join(dir, "k.~lock");
    writeFileSync(lock, "999 other\n");
    const waiting = store.put("k", enc("two"));
    await new Promise((r) => setTimeout(r, 50));
    expect(dec(await getBytes(store, "k"))).toBe("one");
    rmSync(lock);
    await waiting;
    expect(dec(await getBytes(store, "k"))).toBe("two");
    expect(await readdir(dir)).toEqual(["k"]);
  });

  it("waits for a held lock, and takes over one left by a dead writer", async () => {
    await store.put("k", enc("one"));
    const lock = join(dir, "k.~lock");
    writeFileSync(lock, "999 then\n");
    const old = (Date.now() - STALE_LOCK_MS - 1000) / 1000;
    utimesSync(lock, old, old);
    await store.put("k", enc("two"), { ifMatch: md5("one") });
    expect(dec(await getBytes(store, "k"))).toBe("two");
    expect(await readdir(dir)).toEqual(["k"]);
  });
});

describe("updateObject", () => {
  it("creates with If-None-Match, replaces with If-Match, and skips when step returns null", async () => {
    const created = await updateObject(store, "u", (current) => {
      expect(current).toBeNull();
      return enc("a");
    });
    expect(created).toEqual({ written: true, current: { body: enc("a"), etag: md5("a") } });
    const skipped = await updateObject(store, "u", () => null);
    expect(skipped).toEqual({ written: false, current: { body: enc("a"), etag: md5("a") } });
    await updateObject(store, "u", (current) => enc(`${dec(current?.body)}b`));
    expect(dec(await getBytes(store, "u"))).toBe("ab");
  });

  it("re-reads after a 412 and gives up after its retries", async () => {
    await store.put("busy", enc("start"));
    // A store where another writer always wins: every conditional write fails.
    const contended = Object.create(store) as FsStore;
    let puts = 0;
    contended.put = async (key, _body, options) => {
      puts++;
      if (options?.ifMatch) throw new PreconditionFailed(key, "the object changed");
      return { etag: "" };
    };
    let calls = 0;
    const result = updateObject(
      contended,
      "busy",
      (current) => {
        calls++;
        return enc(`mine ${dec(current?.body)}`);
      },
      { retries: 2, sleep: async () => {} },
    );
    await expect(result).rejects.toBeInstanceOf(PreconditionFailed);
    expect([calls, puts]).toEqual([3, 3]);
  });
});

describe("publishObject", () => {
  const gz = (text: string) => gzipJsonDeterministic({ text });
  const content = async (target: Store, key: string) =>
    gunzipJson<{ text: string }>((await getBytes(target, key)) as Uint8Array).text;
  const outcome = async (p: Promise<Published>) => (await p).outcome;

  it("immutable: the first object wins", async () => {
    expect(await outcome(publishObject(store, "o", gz("same"), "application/gzip"))).toBe(
      "written",
    );
    expect(await outcome(publishObject(store, "o", gz("same"), "application/gzip"))).toBe("exists");
    expect(await outcome(publishObject(store, "o", gz("diff"), "application/gzip"))).toBe("exists");
    expect(await content(store, "o")).toBe("same");
  });

  it("immutable: of writers racing with different bytes, the first wins and none fails", async () => {
    const bodies = Array.from({ length: 6 }, (_, i) => `body-${i}`);
    const outcomes = await Promise.all(
      bodies.map((b) => outcome(publishObject(store, "race", gz(b), "application/gzip"))),
    );
    expect(outcomes.filter((o) => o === "written")).toHaveLength(1);
    expect(await content(store, "race")).toBe(bodies[outcomes.indexOf("written")]);
  });

  it("replace: the same content is kept, different content replaces", async () => {
    const put = (text: string) =>
      outcome(publishObject(store, "p", gz(text), "application/gzip", "replace"));
    expect(await put("same")).toBe("written");
    expect(await put("same")).toBe("exists");
    expect(await put("diff")).toBe("written");
    expect(await content(store, "p")).toBe("diff");
  });

  it("writes an object it finds again, so a delete judged before then fails", async () => {
    const first = await publishObject(store, "t", gz("trace"), "application/gzip");
    const again = await publishObject(store, "t", gz("trace"), "application/gzip");
    expect(again).toMatchObject({ outcome: "exists" });
    expect(again.etag).not.toBe(first.etag);
    // A sweep or a failed publish that judged the object as `first` left it is too late now.
    expect(await deleteUnlessWrittenSince(store, "t", first.etag)).toBe(false);
    expect(await content(store, "t")).toBe("trace");
    expect(await deleteUnlessWrittenSince(store, "t", again.etag)).toBe(true);
    expect(await store.stat("t")).toBeNull();
  });

  it("verifies by the ETag when it is the bytes' MD5, without reading the object back", async () => {
    const plain = new Counted(store);
    await publishObject(plain, "t", gz("trace"), "application/gzip");
    await publishObject(plain, "t", gz("trace"), "application/gzip");
    await publishObject(plain, "r", gz("same"), "application/gzip", "replace");
    await publishObject(plain, "r", gz("same"), "application/gzip", "replace");
    // One read each: the object as it was before the write.
    expect(plain.reads).toBe(4);
  });

  it("verifies by reading back when the ETag looks like an MD5 but is not one (S3 SSE-KMS)", async () => {
    const kms = new Counted(store, { kmsEtags: true });
    expect(await outcome(publishObject(kms, "t", gz("trace"), "application/gzip"))).toBe("written");
    expect(kms.reads).toBe(2);
    expect(await outcome(publishObject(kms, "t", gz("trace"), "application/gzip"))).toBe("exists");
    const put = (text: string) =>
      outcome(publishObject(kms, "r", gz(text), "application/gzip", "replace"));
    expect(await put("same")).toBe("written");
    expect(await put("same")).toBe("exists");
    expect(await put("diff")).toBe("written");
    expect(await content(store, "r")).toBe("diff");
  });

  it("still fails a write whose bytes did not land, whatever the ETag", async () => {
    const kms = new Counted(store, { kmsEtags: true, corrupt: true });
    await expect(publishObject(kms, "t", gz("trace"), "application/gzip")).rejects.toThrow(
      /verification failed after writing t/,
    );
  });

  it("writes only gzip objects", async () => {
    await expect(publishObject(store, "o", enc("plain"), "text/plain")).rejects.toThrow(
      /not a gzip object/,
    );
  });

  it("probe writes and reads back", async () => {
    await probe(store, "acme");
    expect(await store.stat(keys.probe("acme"))).not.toBeNull();
  });
});

/** A store that counts reads and writes. `kmsEtags` reports ETags as S3 does for an object
 * under SSE-KMS or SSE-C: 32 hex digits that are not the MD5 of the body. `corrupt` stores a
 * body with its last byte changed. */
class Counted implements Store {
  readonly url: string;
  reads = 0;
  puts = 0;
  private readonly real = new Map<string, string>();

  constructor(
    private readonly inner: Store,
    private readonly options: { kmsEtags?: boolean; corrupt?: boolean } = {},
  ) {
    this.url = inner.url;
  }

  private fake(etag: string): string {
    if (!this.options.kmsEtags) return etag;
    const kms = createHash("md5").update(`kms:${etag}`).digest("hex");
    this.real.set(kms, etag);
    return kms;
  }

  private unfake(etag: string | undefined): string | undefined {
    return etag === undefined ? undefined : (this.real.get(etag) ?? etag);
  }

  async get(key: string) {
    this.reads++;
    const got = await this.inner.get(key);
    return got && { body: got.body, etag: this.fake(got.etag) };
  }

  async put(key: string, body: Uint8Array, options: PutOptions = {}) {
    this.puts++;
    const stored = this.options.corrupt
      ? body.map((b, i) => (i === body.length - 1 ? b ^ 1 : b))
      : body;
    const ifMatch = this.unfake(options.ifMatch);
    const result = await this.inner.put(key, stored, {
      ...options,
      ...(ifMatch !== undefined ? { ifMatch } : {}),
    });
    return result.etag ? { etag: this.fake(result.etag) } : {};
  }

  async stat(key: string) {
    const stat = await this.inner.stat(key);
    return stat && { ...stat, ...(stat.etag ? { etag: this.fake(stat.etag) } : {}) };
  }

  async delete(key: string, options: DeleteOptions = {}) {
    const ifMatch = this.unfake(options.ifMatch);
    await this.inner.delete(key, ifMatch !== undefined ? { ifMatch } : {});
  }

  list(prefix: string) {
    return this.inner.list(prefix);
  }
}
