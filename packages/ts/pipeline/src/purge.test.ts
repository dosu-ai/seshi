import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import {
  AccessDenied,
  AzureStore,
  accessDeniedIn,
  archiveId,
  checkStore,
  type DeleteOptions,
  type DeleteVersionOutcome,
  ensureLayout,
  FsStore,
  GcsStore,
  keys,
  type ListOptions,
  type ListResult,
  type ListVersionsOptions,
  type ListVersionsResult,
  type ObjectStat,
  type ObjectVersion,
  PreconditionFailed,
  type PutOptions,
  type PutResult,
  readMetadata,
  S3Store,
  type Store,
  type StoredObject,
  StoreError,
  StoreUnsupported,
} from "@seshi/store";
import { afterEach, describe, expect, it } from "vitest";
import { assertPurgeStoreUrl, PurgeIncompleteError, purgeSession, tombstone } from "./ingest";
import { StoreSeshi } from "./store-seshi";

interface VersionEntry {
  versionId: string;
  deleteMarker: boolean;
  body?: Uint8Array;
  etag?: string;
  modified: string;
}

/** In-memory store with S3-like versioning semantics (versions, delete markers, pagination, and
 * per-operation access toggles). */
class MemoryVersionedStore implements Store {
  readonly url: string;
  private readonly entries = new Map<string, VersionEntry[]>();
  private seq = 0;

  constructor(
    readonly options: {
      url?: string;
      versioned?: boolean;
      canListVersions?: boolean;
      canDeleteVersion?: boolean;
      pageSize?: number;
    } = {},
  ) {
    this.url = options.url ?? "s3://test-bucket";
  }

  private md5(body: Uint8Array): string {
    return createHash("md5").update(body).digest("hex");
  }

  private live(key: string): VersionEntry | undefined {
    const history = this.entries.get(key);
    const top = history?.at(-1);
    return top && !top.deleteMarker ? top : undefined;
  }

  async get(key: string): Promise<StoredObject | null> {
    const top = this.live(key);
    if (!top?.body) return null;
    return { body: new Uint8Array(top.body), etag: top.etag ?? "" };
  }

  async stat(key: string): Promise<ObjectStat | null> {
    const top = this.live(key);
    if (!top?.body) return null;
    return { size: top.body.length, etag: top.etag, modified: top.modified };
  }

  async put(key: string, body: Uint8Array, options: PutOptions = {}): Promise<PutResult> {
    const current = this.live(key);
    if (options.ifNoneMatch === "*" && current) {
      throw new PreconditionFailed(key, "an object already exists");
    }
    if (options.ifMatch !== undefined) {
      if (!current) throw new PreconditionFailed(key, "no object to replace");
      if (current.etag !== options.ifMatch) {
        throw new PreconditionFailed(key, "the object changed since it was read");
      }
    }
    const copy = new Uint8Array(body);
    const etag = this.md5(copy);
    const entry: VersionEntry = {
      versionId: this.options.versioned === false ? "null" : `v${++this.seq}`,
      deleteMarker: false,
      body: copy,
      etag,
      modified: new Date().toISOString(),
    };
    if (this.options.versioned === false) {
      this.entries.set(key, [entry]);
    } else {
      const history = this.entries.get(key) ?? [];
      history.push(entry);
      this.entries.set(key, history);
    }
    return { etag };
  }

  async delete(key: string, options: DeleteOptions = {}): Promise<void> {
    const current = this.live(key);
    if (options.ifMatch !== undefined) {
      if (!current) return;
      if (current.etag !== options.ifMatch) {
        throw new PreconditionFailed(key, "the object changed since it was read");
      }
    }
    if (this.options.versioned === false) {
      this.entries.delete(key);
      return;
    }
    const history = this.entries.get(key) ?? [];
    history.push({
      versionId: `dm${++this.seq}`,
      deleteMarker: true,
      modified: new Date().toISOString(),
    });
    this.entries.set(key, history);
  }

  async list(prefix: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = options.limit ?? 1000;
    const matched = [...this.entries.keys()]
      .filter((k) => k.startsWith(prefix) && this.live(k) !== undefined)
      .filter((k) => (options.startAfter === undefined ? true : k > options.startAfter))
      .sort();
    const keysPage = matched.slice(0, limit);
    const truncated = matched.length > limit;
    if (!options.details) return { keys: keysPage, truncated };
    return {
      keys: keysPage,
      truncated,
      objects: keysPage.map((k) => {
        const top = this.live(k) as VersionEntry;
        return { key: k, etag: top.etag, size: top.body?.length ?? 0, modified: top.modified };
      }),
    };
  }

  async listVersions(
    prefix: string,
    options: ListVersionsOptions = {},
  ): Promise<ListVersionsResult> {
    if (this.options.canListVersions === false) {
      throw new AccessDenied("list_versions", prefix);
    }
    const all: ObjectVersion[] = [];
    for (const key of [...this.entries.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const history = this.entries.get(key) ?? [];
      for (let i = history.length - 1; i >= 0; i--) {
        const entry = history[i] as VersionEntry;
        all.push({
          key,
          versionId: entry.versionId,
          isLatest: i === history.length - 1,
          deleteMarker: entry.deleteMarker,
        });
      }
    }
    let start = 0;
    if (options.keyMarker !== undefined) {
      const idx = all.findIndex(
        (v) =>
          v.key === options.keyMarker &&
          (options.versionIdMarker === undefined || v.versionId === options.versionIdMarker),
      );
      start = idx >= 0 ? idx + 1 : all.length;
    }
    const limit = Math.min(options.limit ?? 1000, this.options.pageSize ?? 1000);
    const slice = all.slice(start, start + limit);
    const truncated = start + limit < all.length;
    const last = slice.at(-1);
    return {
      versions: slice,
      truncated,
      ...(truncated && last
        ? { nextKeyMarker: last.key, nextVersionIdMarker: last.versionId }
        : {}),
    };
  }

  async deleteVersion(key: string, versionId: string): Promise<DeleteVersionOutcome> {
    if (this.options.canDeleteVersion === false) {
      throw new AccessDenied("delete_version", key);
    }
    const history = this.entries.get(key);
    if (!history) return "not_found";
    const next = history.filter((e) => e.versionId !== versionId);
    if (next.length === history.length) return "not_found";
    if (next.length === 0) this.entries.delete(key);
    else this.entries.set(key, next);
    return "deleted";
  }

  rawVersions(prefix: string): ObjectVersion[] {
    const out: ObjectVersion[] = [];
    for (const key of [...this.entries.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const history = this.entries.get(key) ?? [];
      for (let i = history.length - 1; i >= 0; i--) {
        const entry = history[i] as VersionEntry;
        out.push({
          key,
          versionId: entry.versionId,
          isLatest: i === history.length - 1,
          deleteMarker: entry.deleteMarker,
        });
      }
    }
    return out;
  }
}

const formats = new FormatRegistry([...BUILTIN_FORMATS]);
const ts = "2026-09-01T00:00:00Z";
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const TRANSCRIPT =
  line({ role: "meta", source: "trajectory" }) +
  line({ role: "user", content: `help me debug ${"x".repeat(600)}`, timestamp: ts }) +
  line({ role: "assistant", content: "sure, let us check the logs", timestamp: ts });

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function seedSession(store: Store, owner: string, sessionId: string) {
  await ensureLayout(store, { createdBy: "test", mode: "serverless" });
  const db = new StoreSeshi({ store, owner, formats });
  await db.ingest({ format: "trajectory", session_id: sessionId, transcript: TRANSCRIPT });
  return archiveId(owner, "trajectory", sessionId);
}

describe("purgeSession", () => {
  it("erases all trace, span and noncurrent metadata versions after a regular tombstone", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const sessionPrefix = `${keys.session("alice", archive)}/`;

    // Regular rm (tombstone) adds delete markers and leaves noncurrent versions behind.
    const rmResult = await tombstone({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    });
    expect(rmResult).toEqual({ removed: 1 });
    const afterRm = store.rawVersions(sessionPrefix);
    expect(afterRm.filter((v) => v.key.includes("/trace."))).toHaveLength(2); // version + delete marker
    expect(afterRm.filter((v) => v.key.endsWith("/metadata.json"))).toHaveLength(2);

    // Purge upgrades the redaction to a minimal tombstone and removes every trace version, delete
    // marker, old metadata version (including the non-minimal redaction), and the delete marker
    // tombstone left on assembly/pending/<archive>, keeping only the single live minimal redacted
    // metadata.json tombstone.
    const purgeResult = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    expect(purgeResult).toEqual({ removed: 0, versions_removed: 5 });
    expect(store.rawVersions(keys.pending(archive))).toHaveLength(0);

    const afterPurge = store.rawVersions(sessionPrefix);
    expect(afterPurge).toHaveLength(1);
    expect(afterPurge[0]).toMatchObject({
      key: keys.metadata("alice", archive),
      isLatest: true,
      deleteMarker: false,
    });
    expect((await readMetadata(store, "alice", archive))?.status).toBe("redacted");

    const report = await checkStore(store);
    expect(report.counts.errors).toBe(0);
  });

  it("tombstones and purges a live session in one call, including paginated version listings", async () => {
    const store = new MemoryVersionedStore({ versioned: true, pageSize: 1 });
    const archive = await seedSession(store, "alice", "s1");
    const sessionPrefix = `${keys.session("alice", archive)}/`;

    const result = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    expect(result).toEqual({ removed: 1, versions_removed: 2 });
    expect(store.rawVersions(sessionPrefix)).toHaveLength(1);
    expect(store.rawVersions(keys.pending(archive))).toHaveLength(0);
    expect((await readMetadata(store, "alice", archive))?.status).toBe("redacted");
  });

  it("fails with AccessDenied before modifying metadata when the key cannot list versions", async () => {
    const store = new MemoryVersionedStore({ versioned: true, canListVersions: false });
    const archive = await seedSession(store, "alice", "s1");

    const err = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessDenied);
    expect((err as AccessDenied).operation).toBe("list_versions");
    // Session must remain untouched.
    expect((await readMetadata(store, "alice", archive))?.status).toBe("stored");
  });

  it("fails with PurgeIncompleteError naming delete_version and partial results when the key cannot delete versions", async () => {
    const store = new MemoryVersionedStore({ versioned: true, canDeleteVersion: false });
    await seedSession(store, "alice", "s1");

    const err = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect((err as PurgeIncompleteError).reason).toBe("access_denied");
    expect((err as PurgeIncompleteError).partial.tombstoned).toBe(true);
    expect((err as PurgeIncompleteError).partial.versions_remaining).toBeGreaterThan(0);
    expect(accessDeniedIn(err)?.operation).toBe("delete_version");
  });

  it("behaves like rm on an unversioned s3:// bucket", async () => {
    const unversionedS3 = new MemoryVersionedStore({ versioned: false });
    const a1 = await seedSession(unversionedS3, "alice", "s1");
    expect(
      await purgeSession({
        store: unversionedS3,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).toEqual({ removed: 1, versions_removed: 1 });
    expect((await readMetadata(unversionedS3, "alice", a1))?.status).toBe("redacted");
  });

  it("refuses file:// stores with StoreUnsupported before any store I/O and explains plain rm removes the session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-purge-fs-"));
    tempDirs.push(dir);
    const fsStore = new FsStore(dir);
    const archive = await seedSession(fsStore, "alice", "s1");
    let ioCalls = 0;
    const spyStore: Store = {
      url: fsStore.url,
      get: async (k) => {
        ioCalls++;
        return fsStore.get(k);
      },
      put: async (k, b, o) => {
        ioCalls++;
        return fsStore.put(k, b, o);
      },
      stat: async (k) => {
        ioCalls++;
        return fsStore.stat(k);
      },
      delete: async (k, o) => {
        ioCalls++;
        return fsStore.delete(k, o);
      },
      list: async (p, o) => {
        ioCalls++;
        return fsStore.list(p, o);
      },
    };
    const err = await purgeSession({
      store: spyStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnsupported);
    expect((err as Error).message).toMatch(/local/i);
    expect((err as Error).message).toMatch(/no old versions/i);
    expect((err as Error).message).toMatch(/\brm\b/i);
    expect(ioCalls).toBe(0);
    expect((await readMetadata(fsStore, "alice", archive))?.status).toBe("stored");
  });

  it("refuses r2:// stores by scheme with StoreUnsupported before any I/O, even with a custom endpoint", async () => {
    let fetchCalls = 0;
    const r2 = S3Store.fromUrl("r2://my-bucket/seshi", {
      endpoint: "http://127.0.0.1:9000",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch: async () => {
        fetchCalls++;
        return new Response(null, { status: 200 });
      },
    });
    const err = await purgeSession({
      store: r2,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnsupported);
    expect(fetchCalls).toBe(0);
  });

  it("throws StoreUnsupported for a non-file store without version methods", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-purge-custom-"));
    tempDirs.push(dir);
    const inner = new FsStore(dir);
    const custom: Store = {
      url: "custom://bucket",
      get: (k) => inner.get(k),
      put: (k, b, o) => inner.put(k, b, o),
      stat: (k) => inner.stat(k),
      delete: (k, o) => inner.delete(k, o),
      list: (p, o) => inner.list(p, o),
    };
    const archive = await seedSession(custom, "alice", "s1");
    await expect(
      purgeSession({ store: custom, owner: "alice", format: "trajectory", session_id: "s1" }),
    ).rejects.toBeInstanceOf(StoreUnsupported);
    // Session must remain untouched.
    expect((await readMetadata(custom, "alice", archive))?.status).toBe("stored");
  });

  it("returns null for a session that does not exist", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    expect(
      await purgeSession({
        store,
        owner: "alice",
        format: "trajectory",
        session_id: "missing",
      }),
    ).toBeNull();
  });

  it("refuses gs:// and az:// stores with StoreUnsupported before any I/O, explaining soft delete/retention", async () => {
    let fetchCalls = 0;
    const gcs: Store = GcsStore.fromUrl("gs://my-bucket/seshi", {
      credentials: { token: async () => "fake" },
      fetch: async () => {
        fetchCalls++;
        return new Response(null, { status: 500 });
      },
    });
    const az: Store = AzureStore.fromUrl("az://my-container/seshi", {
      account: "acct",
      credentials: {
        accountKey: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
      },
      fetch: async () => {
        fetchCalls++;
        return new Response(null, { status: 500 });
      },
    });
    expect(gcs.listVersions).toBeUndefined();
    expect(gcs.deleteVersion).toBeUndefined();
    expect(az.listVersions).toBeUndefined();
    expect(az.deleteVersion).toBeUndefined();

    for (const store of [gcs, az]) {
      const err = await purgeSession({
        store,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StoreUnsupported);
      expect((err as Error).message).toMatch(/S3/i);
      expect((err as Error).message).toMatch(/soft delete|retention/i);
      expect((err as Error).message).toMatch(/console|tools/i);
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects dot segments and empty segments in the configured S3 prefix before any store I/O", async () => {
    const badUrls = [
      "s3://acme/a/../b",
      "s3://acme/a/./b",
      "s3://acme/..",
      "s3://acme/.",
      "s3://acme/a//b",
    ];
    for (const url of badUrls) {
      let fetchCalls = 0;
      const s3 = S3Store.fromUrl(url, {
        endpoint: "http://127.0.0.1:9000",
        credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
        fetch: async () => {
          fetchCalls++;
          return new Response(null, { status: 200 });
        },
      });
      await expect(
        purgeSession({ store: s3, owner: "alice", format: "trajectory", session_id: "s1" }),
        url,
      ).rejects.toBeInstanceOf(StoreError);
      expect(fetchCalls, url).toBe(0);
    }

    // The configured URL is checked before the store trims it: "s3://acme//" would otherwise
    // pass, then resolve to the bucket root.
    for (const url of ["s3://acme//", "s3://acme///", "s3://acme/a//"]) {
      expect(() => assertPurgeStoreUrl(url), url).toThrow(StoreError);
    }
    expect(() => assertPurgeStoreUrl("s3://acme/")).not.toThrow();
    expect(() => assertPurgeStoreUrl("s3://acme/a/")).not.toThrow();

    // Also validates metadata key with verifyVersionKey before the very first GET.
    let getCalls = 0;
    const store = new MemoryVersionedStore({ versioned: true });
    const guarded: Store = {
      url: "s3://acme/good",
      get: async (k) => {
        getCalls++;
        return store.get(k);
      },
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: (p, o) => store.listVersions(p, o),
      deleteVersion: (k, v) => store.deleteVersion(k, v),
      verifyVersionKey: (k) => {
        if (k.endsWith("/metadata.json")) {
          throw new StoreError("refusing metadata key");
        }
      },
    };
    await expect(
      purgeSession({ store: guarded, owner: "alice", format: "trajectory", session_id: "s1" }),
    ).rejects.toBeInstanceOf(StoreError);
    expect(getCalls).toBe(0);
  });

  it("aborts before deleting anything if a listed key has a dot segment or is outside the session prefix", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const sibling = await seedSession(store, "alice", "s2");
    const sessionPrefix = `${keys.session("alice", archive)}/`;
    await store.put(`${sessionPrefix}../${sibling}/trace.evil.json.gz`, new Uint8Array([1, 2, 3]));
    const beforeTotal = store.rawVersions("owners/alice/sessions/").length;

    await expect(
      purgeSession({ store, owner: "alice", format: "trajectory", session_id: "s1" }),
    ).rejects.toBeInstanceOf(StoreError);
    // Neither s1 nor sibling s2 was modified or deleted.
    expect((await readMetadata(store, "alice", archive))?.status).toBe("stored");
    expect((await readMetadata(store, "alice", sibling))?.status).toBe("stored");
    expect(store.rawVersions("owners/alice/sessions/")).toHaveLength(beforeTotal);

    // Out-of-prefix key returned by a buggy listing also aborts before any delete.
    const store2 = new MemoryVersionedStore({ versioned: true });
    const archive2 = await seedSession(store2, "alice", "s1");
    const badPrefixStore: Store = {
      url: store2.url,
      get: (k) => store2.get(k),
      put: (k, b, o) => store2.put(k, b, o),
      stat: (k) => store2.stat(k),
      delete: (k, o) => store2.delete(k, o),
      list: (p, o) => store2.list(p, o),
      listVersions: async (prefix, opts) => {
        const res = await store2.listVersions(prefix, opts);
        return {
          ...res,
          versions: [
            ...res.versions,
            {
              key: `${keys.session("alice", archive2)}2/trace.other.json.gz`,
              versionId: "v99",
              isLatest: true,
              deleteMarker: false,
            },
          ],
        };
      },
      deleteVersion: (k, v) => store2.deleteVersion(k, v),
    };
    await expect(
      purgeSession({
        store: badPrefixStore,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).rejects.toBeInstanceOf(StoreError);
    expect((await readMetadata(store2, "alice", archive2))?.status).toBe("stored");
  });

  it("writes a minimal tombstone without personal fields, including when upgrading a regular redaction", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    const db = new StoreSeshi({
      store,
      owner: "alice",
      formats,
      writer: {
        kind: "person",
        principal: "alice",
        credential_id: "tok_secret",
        source_id: "upload",
      },
      claims: { email: "alice@acme.com", name: "Alice Secret", git_email: "alice@git.acme.com" },
    });
    await db.ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: TRANSCRIPT,
      project: "secret-project",
      branch: "secret-branch",
      repo: "github.com/acme/secret-repo",
      labels: { customer: "bigcorp-secret" },
    });
    const archive = archiveId("alice", "trajectory", "s1");

    // First do a regular tombstone (which preserves extra metadata), then upgrade via --purge.
    await tombstone({ store, owner: "alice", format: "trajectory", session_id: "s1" });
    const afterRm = await readMetadata(store, "alice", archive);
    expect(afterRm?.claims?.email).toBe("alice@acme.com");
    expect(afterRm?.labels?.customer).toBe("bigcorp-secret");

    await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    const metaKey = keys.metadata("alice", archive);
    const versions = store.rawVersions(`${keys.session("alice", archive)}/`);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.key).toBe(metaKey);

    const live = await readMetadata(store, "alice", archive);
    expect(live).not.toBeNull();
    expect(live?.status).toBe("redacted");
    expect(live?.traces).toEqual([]);
    const rawText = JSON.stringify(live);
    expect(rawText).not.toContain("alice@acme.com");
    expect(rawText).not.toContain("Alice Secret");
    expect(rawText).not.toContain("bigcorp-secret");
    expect(rawText).not.toContain("secret-project");
    expect(rawText).not.toContain("secret-branch");
    expect(rawText).not.toContain("secret-repo");
    expect(rawText).not.toContain("tok_secret");
    expect(live?.owner).toBe("alice");
    expect(live?.session_id).not.toBe("s1");
    expect(live?.session_id).toContain(archive);
    expect(live?.writer).toEqual({ kind: "admin", principal: "redacted", source_id: "purge" });
    expect(live?.claims).toBeUndefined();
    expect(live?.labels).toBeUndefined();
    expect(live?.project).toBeUndefined();
    expect(live?.branch).toBeUndefined();
    expect(live?.repo).toBeUndefined();
    expect(live?.provenance).toBeUndefined();

    // store check stays clean and future ingests are still blocked.
    const report = await checkStore(store);
    expect(report.counts.errors).toBe(0);
    await expect(
      db.ingest({ format: "trajectory", session_id: "s1", transcript: TRANSCRIPT }),
    ).rejects.toMatchObject({ code: "redacted" });
  });

  it("writes a tombstone first even when live metadata is missing but historical versions exist", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    // Delete live metadata.json (creating a delete marker while historical versions remain).
    await store.delete(keys.metadata("alice", archive));
    expect(await readMetadata(store, "alice", archive)).toBeNull();

    const result = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    expect(result).not.toBeNull();
    const live = await readMetadata(store, "alice", archive);
    expect(live?.status).toBe("redacted");
    const versions = store.rawVersions(`${keys.session("alice", archive)}/`);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      key: keys.metadata("alice", archive),
      isLatest: true,
      deleteMarker: false,
    });
    const report = await checkStore(store);
    expect(report.counts.errors).toBe(0);
  });

  it("sweeps a concurrent upload that lands between pass 1 and pass 2, and reports incomplete if uploads keep arriving", async () => {
    // Case 1: one concurrent upload lands after pass 1; pass 2 sweeps it and pass 3 confirms clean.
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const sessionPrefix = `${keys.session("alice", archive)}/`;
    let sessionListCalls = 0;
    const racingStore: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (prefix, opts) => {
        if (prefix === sessionPrefix) {
          sessionListCalls++;
          // Pre-flight is call 1, pass 1 is call 2, pass 2 is call 3.
          if (sessionListCalls === 3) {
            const lateKey = keys.trace("alice", archive, "a".repeat(64));
            await store.put(lateKey, new Uint8Array([9, 9, 9]));
            await store.delete(lateKey);
          }
        }
        return store.listVersions(prefix, opts);
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    const clean = await purgeSession({
      store: racingStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    expect(clean).not.toBeNull();
    expect(store.rawVersions(sessionPrefix)).toHaveLength(1);

    // Case 2: concurrent uploads keep landing on every pass -> throws PurgeIncompleteError.
    const store2 = new MemoryVersionedStore({ versioned: true });
    const archive2 = await seedSession(store2, "alice", "s1");
    const prefix2 = `${keys.session("alice", archive2)}/`;
    let listCount2 = 0;
    const nonstopStore: Store = {
      url: store2.url,
      get: (k) => store2.get(k),
      put: (k, b, o) => store2.put(k, b, o),
      stat: (k) => store2.stat(k),
      delete: (k, o) => store2.delete(k, o),
      list: (p, o) => store2.list(p, o),
      listVersions: async (prefix, opts) => {
        if (prefix === prefix2) {
          listCount2++;
          if (listCount2 >= 3) {
            const hash = String(listCount2).padStart(64, "b");
            await store2.put(keys.trace("alice", archive2, hash), new Uint8Array([1]));
          }
        }
        return store2.listVersions(prefix, opts);
      },
      deleteVersion: (k, v) => store2.deleteVersion(k, v),
    };
    const err = await purgeSession({
      store: nonstopStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      maxPasses: 3,
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect((err as PurgeIncompleteError).reason).toBe("concurrent_writes");
    expect((err as PurgeIncompleteError).partial.tombstoned).toBe(true);
    expect((err as PurgeIncompleteError).partial.versions_remaining).toBeGreaterThan(0);
    expect((err as Error).message).toMatch(/--purge.*again|run.*again/i);
  });

  it("fails on truncated ListObjectVersions with missing or repeated markers", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await seedSession(store, "alice", "s1");

    const missingMarker: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (prefix) => ({
        versions: (await store.listVersions(prefix)).versions.slice(0, 1),
        truncated: true,
      }),
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    await expect(
      purgeSession({
        store: missingMarker,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).rejects.toBeInstanceOf(StoreError);

    const repeatedMarker: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (prefix) => {
        const first = (await store.listVersions(prefix)).versions[0];
        return {
          versions: first ? [first] : [],
          truncated: true,
          nextKeyMarker: first?.key ?? `${prefix}metadata.json`,
          nextVersionIdMarker: first?.versionId ?? "v1",
        };
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    await expect(
      purgeSession({
        store: repeatedMarker,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).rejects.toBeInstanceOf(StoreError);
  });

  it("does not count a 404 deleteVersion as success unless a re-list confirms the version is gone", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await seedSession(store, "alice", "s1");

    // Store answers "not_found" on deleteVersion WITHOUT actually removing the version.
    const lying404Store: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: (p, o) => store.listVersions(p, o),
      deleteVersion: async () => "not_found",
    };
    const err = await purgeSession({
      store: lying404Store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect((err as PurgeIncompleteError).reason).toBe("unconfirmed_delete");
    expect((err as PurgeIncompleteError).partial.versions_remaining).toBeGreaterThan(0);

    // Store answers "not_found" when the version IS actually gone -> re-list confirms gone -> succeeds!
    const store2 = new MemoryVersionedStore({ versioned: true });
    await seedSession(store2, "alice", "s1");
    const genuine404Store: Store = {
      url: store2.url,
      get: (k) => store2.get(k),
      put: (k, b, o) => store2.put(k, b, o),
      stat: (k) => store2.stat(k),
      delete: (k, o) => store2.delete(k, o),
      list: (p, o) => store2.list(p, o),
      listVersions: (p, o) => store2.listVersions(p, o),
      deleteVersion: async (k, v) => {
        await store2.deleteVersion(k, v);
        return "not_found";
      },
    };
    const ok = await purgeSession({
      store: genuine404Store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    });
    expect(ok).toEqual({ removed: 0, versions_removed: 0 });
  });

  it("never runs unvalidated ordinary deletes during versioned purge, even if a late dot-segment span key appears", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const sibling = await seedSession(store, "alice", "s2");
    const badSpanKey = `${keys.spans("alice", archive)}../../${sibling}/metadata.json`;
    const ordinaryDeletes: string[] = [];
    let listCalls = 0;

    const guarded: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: async (k, b, o) => {
        const res = await store.put(k, b, o);
        // Inject a late dot-segment span key right after the tombstone lands.
        if (k === keys.metadata("alice", archive)) {
          await store.put(badSpanKey, new Uint8Array([7, 7, 7]));
        }
        return res;
      },
      stat: (k) => store.stat(k),
      delete: async (k, o) => {
        ordinaryDeletes.push(k);
        return store.delete(k, o);
      },
      list: (p, o) => store.list(p, o),
      listVersions: async (p, o) => {
        listCalls++;
        return store.listVersions(p, o);
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };

    const err = await purgeSession({
      store: guarded,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect(ordinaryDeletes).toEqual([]);
    expect(listCalls).toBeGreaterThanOrEqual(2);
    // Sibling session is untouched.
    expect((await readMetadata(store, "alice", sibling))?.status).toBe("stored");
  });

  it("fails on truncated ListObjectVersions missing nextVersionIdMarker", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await seedSession(store, "alice", "s1");
    const missingVersionIdMarker: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (prefix) => {
        const first = (await store.listVersions(prefix)).versions[0];
        return {
          versions: first ? [first] : [],
          truncated: true,
          nextKeyMarker: first?.key ?? `${prefix}metadata.json`,
        };
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    await expect(
      purgeSession({
        store: missingVersionIdMarker,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).rejects.toBeInstanceOf(StoreError);
  });

  it("verifies the live tombstone exists and is minimal redacted before returning success", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const metaKey = keys.metadata("alice", archive);

    // Simulate the live tombstone disappearing before final verification.
    let vanished = false;
    const vanishingStore: Store = {
      url: store.url,
      get: async (k) => {
        if (vanished && k === metaKey) return null;
        return store.get(k);
      },
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (p, o) => {
        const res = await store.listVersions(p, o);
        if (res.versions.length === 1 && res.versions[0]?.key === metaKey) vanished = true;
        return res;
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    const err = await purgeSession({
      store: vanishingStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect((err as PurgeIncompleteError).partial.tombstoned).toBe(false);
  });

  it("rewrites a tombstone that has an extra nested field such as writer.email", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    const archive = archiveId("alice", "trajectory", "s-nested");
    const metaKey = keys.metadata("alice", archive);
    const badTombstone = {
      schema: "seshi/metadata/1",
      owner: "alice",
      archive_id: archive,
      session_id: `redacted-${archive}`,
      format: "trajectory",
      status: "redacted",
      traces: [],
      writer: {
        kind: "admin",
        principal: "redacted",
        source_id: "purge",
        email: "alice@acme.com",
      },
      owner_basis: "verified",
      visibility: "owner",
      created_at: "2026-09-01T00:00:00.000Z",
      updated_at: "2026-09-01T00:00:00.000Z",
    };
    await store.put(metaKey, new TextEncoder().encode(JSON.stringify(badTombstone)), {
      contentType: "application/json",
    });

    const res = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s-nested",
      passDelayMs: 0,
    });
    expect(res).toEqual({ removed: 0, versions_removed: 1 });
    const live = await readMetadata(store, "alice", archive);
    expect(live).not.toBeNull();
    expect(JSON.stringify(live)).not.toContain("alice@acme.com");
    expect(live?.writer).toEqual({ kind: "admin", principal: "redacted", source_id: "purge" });
    expect(Object.keys(live?.writer ?? {})).toEqual(["kind", "principal", "source_id"]);
    expect(store.rawVersions(`${keys.session("alice", archive)}/`)).toHaveLength(1);
  });

  it("requires exactly one IsLatest=true version of metadata.json at verification", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s-dup-latest");
    const metaKey = keys.metadata("alice", archive);
    const sessionPrefix = `${keys.session("alice", archive)}/`;

    // Duplicate IsLatest=true metadata versions must fail verification rather than returning success.
    const dupLatestStore: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (p, o) => {
        const res = await store.listVersions(p, o);
        if (p === sessionPrefix && res.versions.length === 1 && res.versions[0]?.key === metaKey) {
          return {
            ...res,
            versions: [
              res.versions[0],
              {
                key: metaKey,
                versionId: "v-duplicate-latest",
                isLatest: true,
                deleteMarker: false,
              },
            ],
          };
        }
        return res;
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };
    const err = await purgeSession({
      store: dupLatestStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s-dup-latest",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    expect((err as Error).message).toMatch(/exactly 1 latest/i);

    // Zero IsLatest=true metadata versions at verification must also fail even if GET still returns
    // the minimal tombstone.
    const store2 = new MemoryVersionedStore({ versioned: true });
    const archive2 = await seedSession(store2, "alice", "s-zero-latest");
    const metaKey2 = keys.metadata("alice", archive2);
    const sessionPrefix2 = `${keys.session("alice", archive2)}/`;
    const zeroLatestStore: Store = {
      url: store2.url,
      get: (k) => store2.get(k),
      put: (k, b, o) => store2.put(k, b, o),
      stat: (k) => store2.stat(k),
      delete: (k, o) => store2.delete(k, o),
      list: (p, o) => store2.list(p, o),
      listVersions: async (p, o) => {
        const res = await store2.listVersions(p, o);
        if (
          p === sessionPrefix2 &&
          res.versions.length === 1 &&
          res.versions[0]?.key === metaKey2
        ) {
          return { ...res, versions: [] };
        }
        return res;
      },
      deleteVersion: (k, v) => store2.deleteVersion(k, v),
    };
    const err2 = await purgeSession({
      store: zeroLatestStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s-zero-latest",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(PurgeIncompleteError);
    expect((err2 as Error).message).toMatch(/exactly 1 latest/i);
  });

  it("purges a versioned S3 session that has spans and a review note without metadata, leaving a redacted tombstone", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    const archive = archiveId("alice", "trajectory", "s-no-meta");
    const spanKey = keys.span("alice", archive, "cafebabe", "01020304");
    const reviewKey = keys.review("alice", archive, 1);
    await store.put(spanKey, new TextEncoder().encode('{"span":1}'));
    await store.put(reviewKey, new TextEncoder().encode('{"decision":"redact"}'));

    const res = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s-no-meta",
      passDelayMs: 0,
    });
    expect(res).toEqual({ removed: 2, versions_removed: 2 });
    const versions = store.rawVersions(`${keys.session("alice", archive)}/`);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      key: keys.metadata("alice", archive),
      isLatest: true,
      deleteMarker: false,
    });
    const live = await readMetadata(store, "alice", archive);
    expect(live?.status).toBe("redacted");
    expect(live?.owner).toBe("alice");
    expect(live?.session_id).toBe(`redacted-${archive}`);
    expect(live?.writer).toEqual({ kind: "admin", principal: "redacted", source_id: "purge" });
    const report = await checkStore(store);
    expect(report.counts.errors).toBe(0);
  });

  it("reports versions_remaining as null (unknown) when post-tombstone listing fails", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const sessionPrefix = `${keys.session("alice", archive)}/`;
    // Add an extra version so there are multiple versions remaining after tombstone.
    await store.put(keys.review("alice", archive, 1), new TextEncoder().encode('{"note":"hi"}'));
    let sessionListCalls = 0;

    const flakyListStore: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: async (prefix, opts) => {
        if (prefix === sessionPrefix) {
          sessionListCalls++;
          // Pre-flight succeeds (call 1); first post-tombstone listing fails (call 2).
          if (sessionListCalls === 2) {
            throw new StoreError("transient S3 listing failure");
          }
        }
        return store.listVersions(prefix, opts);
      },
      deleteVersion: (k, v) => store.deleteVersion(k, v),
    };

    const err = await purgeSession({
      store: flakyListStore,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PurgeIncompleteError);
    const partial = (err as PurgeIncompleteError).partial;
    expect(partial.tombstoned).toBe(true);
    expect(partial.versions_remaining).toBeNull();
    expect((err as Error).message).toMatch(/unknown/i);
    expect((err as Error).message).not.toMatch(/0 version\(s\) remain/i);
  });

  it("reports partial results instead of swallowing a denied pending-marker version deletion", async () => {
    const store = new MemoryVersionedStore({ versioned: true });
    const archive = await seedSession(store, "alice", "s1");
    const pendingKey = keys.pending(archive);
    await store.put(pendingKey, new TextEncoder().encode("{}"));

    const denyPendingDelete: Store = {
      url: store.url,
      get: (k) => store.get(k),
      put: (k, b, o) => store.put(k, b, o),
      stat: (k) => store.stat(k),
      delete: (k, o) => store.delete(k, o),
      list: (p, o) => store.list(p, o),
      listVersions: (p, o) => store.listVersions(p, o),
      deleteVersion: async (k, v) => {
        if (k === pendingKey) throw new AccessDenied("delete_version", k, undefined, "aws-s3");
        await store.deleteVersion(k, v);
        return "deleted";
      },
    };
    const err = await purgeSession({
      store: denyPendingDelete,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      passDelayMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeIncompleteError);
    const partial = (err as PurgeIncompleteError).partial;
    expect((err as PurgeIncompleteError).reason).toBe("access_denied");
    expect(partial.tombstoned).toBe(true);
    expect(partial.versions_removed).toBeGreaterThan(0);
    expect(partial.versions_remaining).toBeGreaterThan(0);
    expect(partial.remaining_keys).toContain(pendingKey);
  });
});
