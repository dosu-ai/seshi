import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import {
  AccessDenied,
  archiveId,
  checkStore,
  type DeleteOptions,
  ensureLayout,
  FsStore,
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
  type Store,
  type StoredObject,
  StoreUnsupported,
} from "@seshi/store";
import { afterEach, describe, expect, it } from "vitest";
import { purgeSession, tombstone } from "./ingest";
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

  async deleteVersion(key: string, versionId: string): Promise<void> {
    if (this.options.canDeleteVersion === false) {
      throw new AccessDenied("delete_version", key);
    }
    const history = this.entries.get(key);
    if (!history) return;
    const next = history.filter((e) => e.versionId !== versionId);
    if (next.length === 0) this.entries.delete(key);
    else this.entries.set(key, next);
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

    // Purge removes every trace version, delete marker, old metadata version, and the delete
    // marker tombstone left on assembly/pending/<archive>, keeping only the single live redacted
    // metadata.json tombstone.
    const purgeResult = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    });
    expect(purgeResult).toEqual({ removed: 0, versions_removed: 4 });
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
    });
    expect(result).toEqual({ removed: 1, versions_removed: 4 });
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

  it("fails with AccessDenied naming delete_version when the key cannot delete versions", async () => {
    const store = new MemoryVersionedStore({ versioned: true, canDeleteVersion: false });
    await seedSession(store, "alice", "s1");

    const err = await purgeSession({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessDenied);
    expect((err as AccessDenied).operation).toBe("delete_version");
  });

  it("behaves like rm on an unversioned S3 bucket and on a file:// store", async () => {
    const unversionedS3 = new MemoryVersionedStore({ versioned: false });
    const a1 = await seedSession(unversionedS3, "alice", "s1");
    expect(
      await purgeSession({
        store: unversionedS3,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).toEqual({ removed: 1, versions_removed: 0 });
    expect((await readMetadata(unversionedS3, "alice", a1))?.status).toBe("redacted");

    const dir = mkdtempSync(join(tmpdir(), "seshi-purge-fs-"));
    tempDirs.push(dir);
    const fsStore = new FsStore(dir);
    const a2 = await seedSession(fsStore, "alice", "s1");
    expect(
      await purgeSession({
        store: fsStore,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
      }),
    ).toEqual({ removed: 1, versions_removed: 0 });
    expect((await readMetadata(fsStore, "alice", a2))?.status).toBe("redacted");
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
});
