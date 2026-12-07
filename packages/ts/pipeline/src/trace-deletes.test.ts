/** The deletes that judge a trace object (the orphan sweep, a publish that gave up) against a
 * publish of the same content that will name it (spec/layout.md, "The publish protocol"): the
 * publish writes the object again with bytes of its own, and each delete is made `If-Match` the
 * object it judged, so it fails once that publish has. */

import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { archiveId, FsStore, keys, readMetadata, type Store, sweepTraces } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingest } from "./ingest";
import { StoreSeshi } from "./store-seshi";

const formats = new FormatRegistry(BUILTIN_FORMATS);
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const ts = "2026-11-01T10:00:00Z";
const PAD = ` ${"context ".repeat(260)}`;
const LOG =
  line({ role: "meta", source: "trajectory", cwd: "/work/widget" }) +
  line({ role: "user", content: `please refactor the parser${PAD}`, timestamp: ts }) +
  line({ role: "assistant", content: "done", timestamp: "2026-11-01T10:00:05Z" });

let dir: string;
let store: FsStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-trace-deletes-"));
  store = new FsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const archive = archiveId("alice", "trajectory", "s1");
/** Upload the log; the stored trace's hash. */
async function upload(over: Store): Promise<string> {
  const result = await new StoreSeshi({ store: over, owner: "alice", formats }).ingest({
    format: "trajectory",
    session_id: "s1",
    transcript: LOG,
  });
  if (result.status !== "stored") throw new Error(`not stored: ${result.status}`);
  return result.content_hash;
}
const traceKeys = async () => (await store.list(`${keys.session("alice", archive)}/trace.`)).keys;

function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** `store`, holding the first `method` call on a key that `match` accepts until `release`:
 * `reached` opens when it starts. With `fail`, it throws once released, without running. */
function holding(method: "put" | "delete", match: (key: string) => boolean, fail?: Error) {
  const reached = latch();
  const released = latch();
  let armed = true;
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      const real = Reflect.get(target, prop, receiver);
      if (prop !== method) return typeof real === "function" ? real.bind(target) : real;
      return async (key: string, ...rest: unknown[]) => {
        if (armed && match(key)) {
          armed = false;
          reached.open();
          await released.opened;
          if (fail) throw fail;
        }
        return real.call(target, key, ...rest);
      };
    },
  }) as Store;
  return { store: wrapped, reached: reached.opened, release: released.open };
}

describe("deletes that judged a trace object, against a publish that will name it", () => {
  it("the sweep does not delete an old unnamed object that a publish wrote again since", async () => {
    // An upload writes its trace object and dies before its pointer write.
    const dying = holding(
      "put",
      (k) => k.endsWith("/metadata.json"),
      new Error("the process died"),
    );
    const dead = upload(dying.store).catch((err: Error) => err.message);
    await dying.reached;
    const [key] = await traceKeys();
    // Two hours on, the sweep finds the object old and unnamed, and is about to delete it.
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(dir, key as string), old, old);
    const sweeping = holding("delete", (k) => k === key);
    const swept = sweepTraces(sweeping.store, {
      sessions: [{ owner: "alice", archive_id: archive }],
    });
    await sweeping.reached;
    // The upload is sent again: it finds the object, writes it again, and names it.
    const retried = await upload(store);
    sweeping.release();
    expect(await swept).toMatchObject({ deleted: 0, young: 1, errors: 0 });
    const head = (await readMetadata(store, "alice", archive))?.head;
    expect(head).toBe(retried);
    expect(await store.stat(keys.trace("alice", archive, head as string))).not.toBeNull();
    // The first upload's own clean-up, once it fails, leaves it too.
    dying.release();
    expect(await dead).toBe("the process died");
    expect(await store.stat(keys.trace("alice", archive, head as string))).not.toBeNull();
  });

  it("a publish that gave up does not delete the object a parallel publish of it will name", async () => {
    // The first upload writes the object; its pointer write will fail (a dropped connection).
    const first = holding("put", (k) => k.endsWith("/metadata.json"), new Error("socket hang up"));
    const one = upload(first.store).catch((err: Error) => err.message);
    await first.reached;
    // Its retry finds the object there, writes it again, and stops before its change entry.
    const second = holding("put", (k) => k.includes("/changes/"));
    const two = upload(second.store);
    await second.reached;
    // The first one gives up: no pointer lists the object yet, but it is no longer as it left it.
    first.release();
    expect(await one).toBe("socket hang up");
    expect(await traceKeys()).toHaveLength(1);
    second.release();
    const stored = await two;
    expect((await readMetadata(store, "alice", archive))?.head).toBe(stored);
    expect(await store.stat(keys.trace("alice", archive, stored))).not.toBeNull();
  });

  it("a publish that gave up still deletes the object it wrote when no one wrote it since", async () => {
    const failing = holding(
      "put",
      (k) => k.endsWith("/metadata.json"),
      new Error("socket hang up"),
    );
    const one = upload(failing.store).catch((err: Error) => err.message);
    await failing.reached;
    failing.release();
    expect(await one).toBe("socket hang up");
    expect(await traceKeys()).toEqual([]);
  });

  it("a replace that gave up does not delete the object another replace of the same hash made", async () => {
    // The same turns at other times: one hash (it leaves times out), other bytes.
    const turns = (at: string) =>
      [
        { role: "meta", source: "trajectory" },
        { role: "user", content: `please refactor the lexer${PAD}`, timestamp: at },
        { role: "assistant", content: "done", timestamp: at },
      ] as never;
    const replace = (over: Store, at: string) =>
      ingest({
        store: over,
        owner: "alice",
        records: turns(at),
        metadata: { session_id: "s1", format: "trajectory" },
        replace: true,
      });
    await upload(store);
    // The first replace makes the object and stops before its pointer write.
    const first = holding("put", (k) => k.endsWith("/metadata.json"));
    const one = replace(first.store, "2026-11-01T11:00:00Z");
    await first.reached;
    // The second writes its own bytes over it; its pointer write fails, and it gives up.
    const second = holding("put", (k) => k.endsWith("/metadata.json"), new Error("socket hang up"));
    const two = replace(second.store, "2026-11-01T12:00:00Z").catch((err: Error) => err.message);
    await second.reached;
    second.release();
    expect(await two).toBe("socket hang up");
    first.release();
    const named = (await one).content_hash;
    expect((await readMetadata(store, "alice", archive))?.head).toBe(named);
    expect(await store.stat(keys.trace("alice", archive, named))).not.toBeNull();
  });

  describe("a replace's delete of the traces it replaced", () => {
    const send = (over: Store, texts: string[], extra: Record<string, unknown> = {}) =>
      ingest({
        store: over,
        owner: "alice",
        records: [
          { role: "meta", source: "trajectory" },
          ...texts.map((content, i) => ({
            role: i % 2 === 0 ? "user" : "assistant",
            content,
            timestamp: ts,
          })),
        ] as never,
        metadata: { session_id: "s1", format: "trajectory" },
        ...extra,
      });
    // A continuation's hash covers where it starts and its own turns, not the prefix.
    const continuation = (over: Store) =>
      send(over, ["now the migration", "done"], {
        metadata: {
          session_id: "s1",
          format: "trajectory",
          continuation: { from_record: 3, prefix_sha256: "0".repeat(64) },
        },
      });
    // A replace with a log that ends at the same record: the continuation still fits on top.
    const redacted = (over: Store) =>
      send(over, ["fix the flaky test", "fixed (redacted)"], { replace: true });

    it("keeps a replaced trace that the same continuation, sent again on top, names (F6)", async () => {
      await send(store, ["fix the flaky test", "fixed"]);
      const h1 = (await continuation(store)).content_hash;
      // The replace moves the pointer and stops before it deletes h1.
      const held = holding("delete", (k) => k === keys.trace("alice", archive, h1));
      const replacing = redacted(held.store);
      await held.reached;
      // The continuation sent again has the hash h1: it writes the object again and names it.
      expect((await continuation(store)).content_hash).toBe(h1);
      held.release();
      await replacing;
      const named = (await readMetadata(store, "alice", archive))?.traces.map(
        (t) => t.content_hash,
      );
      expect(named).toContain(h1);
      expect(await store.stat(keys.trace("alice", archive, h1))).not.toBeNull();
    });

    it("still deletes the traces it replaced when no one wrote them since", async () => {
      const h0 = (await send(store, ["fix the flaky test", "fixed"])).content_hash;
      const h1 = (await continuation(store)).content_hash;
      const h2 = (await redacted(store)).content_hash;
      expect(await store.stat(keys.trace("alice", archive, h0))).toBeNull();
      expect(await store.stat(keys.trace("alice", archive, h1))).toBeNull();
      expect(
        (await readMetadata(store, "alice", archive))?.traces.map((t) => t.content_hash),
      ).toEqual([h2]);
    });
  });
});
