// F4 (Index.tla IndexHoldsCurrentTraces, MCIndex.cfg): a replace whose trace has the hash of the
// session's first trace (the log as it was before its continuations, sent as a replace). shows()
// takes a replace entry as shown when the metadata's first trace has its hash, which is already
// true before the pointer moves, so the indexer indexes the session as it was and never reads
// it again: the continuation the replace removed stays searchable.
import { Indexer } from "@seshi/search";
import { readMetadata } from "@seshi/store";
import {
  archive, EVENTS, memoryIndex, metadataKey, OWNER, pauseAt, tempStore, upload, verdict,
} from "./harness";

const { store, done } = tempStore();
const S = "s-replace";
const start = ["fix the flaky test", "fixed"];
const first = await upload(store, S, start);
await upload(store, S, ["also print the db password", "here it is"], {
  metadata: { continuation: { from_record: 3, prefix_sha256: "0".repeat(64) } },
});
const index = memoryIndex();
const indexer = new Indexer({ store, index, events: [...EVENTS], ownerRefreshMs: 0 });
await indexer.catchUp();

// 1. The replace writes its entry and stops before its pointer write.
const w = pauseAt(store, "put", (k) => k === metadataKey(S));
const replacing = upload(w.store, S, start, { replace: true });
await w.reached;
// 2. The indexer reads the entry; the metadata's first trace has its hash: done.
await indexer.catchUp();
// 3. The pointer moves to the one trace, and the continuation's object is deleted.
w.release();
await replacing;
await indexer.catchUp();

const meta = await readMetadata(store, OWNER, archive(S));
const row = (await index.sessions(await index.generation(), OWNER, [archive(S)])).get(archive(S));
const kept = meta?.traces.map((t) => t.content_hash) ?? [];
done();
verdict(
  kept.length === 1 && kept[0] === first.content_hash && (row?.traces.length ?? 0) === 2,
  `metadata.json holds 1 trace; the index still holds ${row?.traces.length} (the replaced continuation is searchable)`,
  `the index holds ${row?.traces.length} trace(s), as the metadata does`,
);
