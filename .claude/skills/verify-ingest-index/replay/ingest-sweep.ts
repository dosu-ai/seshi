// F1 (Ingest.tla NamedTracesExist, MCIngestSweep.cfg): the orphan sweep deletes a trace object
// that a retried upload has just refreshed and is about to name, because writing the same bytes
// again leaves the object's ETag (its MD5) as it was, so the sweep's If-Match delete still holds.
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { keys, readMetadata, sweepTraces } from "@seshi/store";
import {
  archive, metadataKey, OWNER, pauseAt, tempStore, traceKey, upload, verdict,
} from "./harness";

const { store, dir, done } = tempStore();
const S = "s-sweep";
const texts = ["please refactor the parser", "done"];

// 1. An upload writes its trace object, then its process dies before the pointer (it never
//    returns from the metadata write).
const dead = pauseAt(store, "put", (k) => k === metadataKey(S));
void upload(dead.store, S, texts);
await dead.reached;
const [key] = (await store.list(`${keys.session(OWNER, archive(S))}/trace.`)).keys;
if (!key) throw new Error("no trace object was written");
const hash = /trace\.([0-9a-f]{64})\.json\.gz$/.exec(key)?.[1] as string;

// 2. Two hours pass: the object is past the sweep's hour and unnamed.
const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
utimesSync(join(dir, key), old, old);

// 3. The sweep stats it (old, unnamed) and stops just before its If-Match delete.
const sweeping = pauseAt(store, "delete", (k) => k === key);
const swept = sweepTraces(sweeping.store, { sessions: [{ owner: OWNER, archive_id: archive(S) }] });
await sweeping.reached;

// 4. The uploader retries: publishObject finds the object old and rewrites it (refresh), then
//    the pointer names it.
const retried = await upload(store, S, texts);

// 5. The sweep's delete goes on.
sweeping.release();
await swept;

const meta = await readMetadata(store, OWNER, archive(S));
const there = (await store.stat(traceKey(S, hash))) !== null;
done();
verdict(
  retried.status === "stored" && meta?.head === hash && !there,
  `metadata.json names trace ${hash.slice(0, 12)}… as its head, and the object is gone`,
  "the named trace object is still there",
);
