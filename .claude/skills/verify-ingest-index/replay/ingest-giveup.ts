// F2 (Ingest.tla NamedTracesExist, MCIngestParallel.cfg), fixed: two uploads of the same new
// session at once (a retry after a client timeout). The first writes the trace object and its
// pointer write fails; the second finds the object and names it. removeTraceUnlessListed used to
// delete it, since no pointer listed it yet. Now the second upload writes the object again with
// a new ETag, and the give-up deletes only If-Match the ETag its own write left: a 412 keeps it.
import { readMetadata } from "@seshi/store";
import { archive, metadataKey, OWNER, pauseAt, tempStore, traceKey, upload, verdict } from "./harness";

const { store, done } = tempStore();
const S = "s-giveup";
const texts = ["add a cache to the loader", "added"];

// 1. The first upload writes the object and its entry, and reaches its pointer write, which
//    will fail (a dropped connection).
const first = pauseAt(store, "put", (k) => k === metadataKey(S), {
  fail: new Error("socket hang up"),
});
const one = upload(first.store, S, texts).then(
  () => "stored",
  (e: Error) => e.message,
);
await first.reached;

// 2. The retry finds the object there (young: "exists") and stops before its entry.
const second = pauseAt(store, "put", (k) => k.includes("/changes/"));
const two = upload(second.store, S, texts);
await second.reached;

// 3. The first one's pointer write fails: it removes the object, which no pointer lists yet.
first.release();
const outcome = await one;

// 4. The retry goes on and names the object.
second.release();
const result = await two;

const meta = await readMetadata(store, OWNER, archive(S));
const there = (await store.stat(traceKey(S, result.content_hash))) !== null;
done();
verdict(
  outcome === "socket hang up" && meta?.head === result.content_hash && !there,
  `metadata.json names trace ${result.content_hash.slice(0, 12)}… as its head, and the object is gone`,
  "the named trace object is still there",
);
