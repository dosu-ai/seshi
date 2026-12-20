// F5 (Index.tla IndexHoldsCurrentTraces, MCIndexSlow.cfg), fixed: flush() used to count an
// entry as done once it was older than the lag by the clock at commit. A pass that read a
// session's metadata just before a tombstone landed, and committed more than the lag after the
// entry was written, took the tombstone as done against the metadata it read, and the deleted
// session stayed searchable. Now an entry is aged by when its session was read (read_at).
import { tombstone } from "@seshi/pipeline";
import { FEED_LAG_MS, Indexer } from "@seshi/search";
import { readMetadata } from "@seshi/store";
import {
  archive, EVENTS, FORMAT, memoryIndex, metadataKey, OWNER, pauseAt, tempStore, upload, verdict,
} from "./harness";

const { store, done } = tempStore();
const S = "s-slow";
await upload(store, S, ["summarise the incident", "summary"]);
const index = memoryIndex();
await new Indexer({ store, index, events: [...EVENTS], ownerRefreshMs: 0 }).catchUp();

// 1. A delete writes its tombstone entry and stops before its pointer write.
const w = pauseAt(store, "put", (k) => k === metadataKey(S));
const deleting = tombstone({ store: w.store, owner: OWNER, format: FORMAT, session_id: S });
await w.reached;

// 2. A pass lists the entry and reads the metadata (still stored), then is slow.
let clock = new Date();
const reading = pauseAt(store, "get", (k) => k === metadataKey(S), { when: "after" });
const slow = new Indexer({
  store: reading.store, index, events: [...EVENTS], ownerRefreshMs: 0, now: () => clock,
});
const pass = slow.run();
await reading.reached;

// 3. The tombstone lands. The pass commits more than the lag after the entry was written.
w.release();
await deleting;
clock = new Date(Date.now() + FEED_LAG_MS + 60_000);
reading.release();
await pass;
await new Indexer({ store, index, events: [...EVENTS], ownerRefreshMs: 0, now: () => clock }).catchUp();

const meta = await readMetadata(store, OWNER, archive(S));
const row = (await index.sessions(await index.generation(), OWNER, [archive(S)])).get(archive(S));
done();
verdict(
  meta?.status === "redacted" && row !== undefined && row.traces.length > 0,
  "metadata.json says deleted; the index still holds the session and its text",
  "the deleted session is out of the index",
);
