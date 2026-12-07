import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChangeEntry, METADATA_SCHEMA, type SessionMetadata } from "@seshi/model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChanges } from "./changes";
import { FsStore } from "./fs";
import { archiveId, keys } from "./layout";
import { appendChange, readMetadata, updateMetadata, updateMetadataWithChange } from "./publish";
import type { PutOptions } from "./store";

let dir: string;
let store: FsStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-publish-"));
  store = new FsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const archive = archiveId("alice", "trajectory", "s1");
const at = "2026-11-14T09:00:00.000Z";
const session: SessionMetadata = {
  schema: METADATA_SCHEMA,
  owner: "alice",
  archive_id: archive,
  session_id: "s1",
  format: "trajectory",
  status: "stored",
  traces: [],
  writer: { kind: "local", principal: "alice", source_id: "upload" },
  owner_basis: "verified",
  visibility: "org",
  created_at: at,
  updated_at: at,
};
const change = (visibility: "org" | "owner"): Omit<ChangeEntry, "schema"> => ({
  kind: "visibility_changed",
  at,
  owner: "alice",
  archive_id: archive,
  session_id: "s1",
  format: "trajectory",
  content_hash: null,
  writer: session.writer,
  visibility,
});

/** A step that makes the session private, with its entry, unless it is already. */
const makePrivate = (current: SessionMetadata | null) =>
  current === null || current.visibility === "owner"
    ? { next: null, change: null }
    : { next: { ...current, visibility: "owner" as const }, change: change("owner") };

describe("updateMetadataWithChange (decision 7 of 18)", () => {
  it("writes the entry before the pointer, and none when nothing changes", async () => {
    await updateMetadata(store, "alice", archive, () => session);
    const order: string[] = [];
    const watched = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return (key: string, body: Uint8Array, options?: PutOptions) => {
            order.push(key.includes("/changes/") ? "change" : "metadata");
            return target.put(key, body, options);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const done = await updateMetadataWithChange(watched, "alice", archive, makePrivate);
    expect(order).toEqual(["change", "metadata"]);
    expect(done.change).toMatch(/-visibility\.json$/);
    expect((await readMetadata(store, "alice", archive))?.visibility).toBe("owner");
    const again = await updateMetadataWithChange(watched, "alice", archive, makePrivate);
    expect(again.change).toBeNull();
    expect((await readChanges(store, "alice")).entries).toHaveLength(1);
  });

  it("writes each attempt's entry after the read its pointer write depends on", async () => {
    await updateMetadata(store, "alice", archive, () => session);
    const order: string[] = [];
    let raced = false;
    const racing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async (key: string) => {
            if (key === keys.metadata("alice", archive)) order.push("read");
            const read = await target.get(key);
            if (!raced && key === keys.metadata("alice", archive)) {
              raced = true;
              // Another writer lands between this read and the conditional write.
              await updateMetadata(target, "alice", archive, (m) =>
                m ? { ...m, project: "github.com/acme/widget" } : null,
              );
            }
            return read;
          };
        }
        if (prop === "put") {
          return (key: string, body: Uint8Array, options?: PutOptions) => {
            order.push(key.includes("/changes/") ? "change" : "metadata");
            return target.put(key, body, options);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const done = await updateMetadataWithChange(racing, "alice", archive, makePrivate, {
      sleep: async () => {},
    });
    // The first attempt's write got a 412: its entry names a change that did not land then,
    // and the second attempt writes its own after its own read.
    expect(order).toEqual(["read", "change", "metadata", "read", "change", "metadata"]);
    expect(done.attempts).toHaveLength(2);
    expect((await readChanges(store, "alice")).entries).toHaveLength(2);
    expect(await readMetadata(store, "alice", archive)).toMatchObject({
      visibility: "owner",
      project: "github.com/acme/widget",
    });
  });
});

describe("reading metadata", () => {
  it("reads one written before 0.16 with `format`, and a `null` one as no session", async () => {
    const { format, ...old } = session;
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    await store.put(keys.metadata("alice", archive), encode({ ...old, agent: format }));
    const read = await readMetadata(store, "alice", archive);
    expect(read).toMatchObject({ format: "trajectory" });
    expect(read).not.toHaveProperty("agent");
    await store.put(keys.metadata("alice", archive), encode(null));
    expect(await readMetadata(store, "alice", archive)).toBeNull();
  });

  it("reads changes from a boundary timestamp inclusively, excluding earlier milliseconds", async () => {
    const entry = (stamp: string, sessionId: string): Omit<ChangeEntry, "schema"> => ({
      kind: "tombstone",
      at: stamp,
      owner: "alice",
      archive_id: archiveId("alice", "trajectory", sessionId),
      session_id: sessionId,
      format: "trajectory",
      content_hash: null,
      writer: session.writer,
    });
    const boundary = "2026-11-14T09:00:00.000Z";
    await appendChange(store, entry("2026-11-14T08:59:59.999Z", "before"));
    await appendChange(store, entry(boundary, "at"));
    await appendChange(store, entry("2026-11-14T09:00:00.001Z", "after"));
    const page = await readChanges(store, "alice", { since: boundary });
    expect(page.entries.map((e) => e.entry.session_id)).toEqual(["at", "after"]);
  });
});
