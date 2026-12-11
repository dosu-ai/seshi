// F3 (Index.tla IndexHoldsVisibility, MCIndex.cfg): updateMetadataWithChange writes one entry per
// call. A visibility change whose pointer write gets a 412 retries and moves the pointer with the
// entry it wrote before; if the indexer already took that entry as shown (the metadata happened
// to hold the same visibility then, from another change), nothing makes it read the session again.
import { setVisibility } from "@seshi/pipeline";
import { Indexer } from "@seshi/search";
import { readMetadata } from "@seshi/store";
import {
  archive, EVENTS, FORMAT, memoryIndex, metadataKey, OWNER, pauseAt, tempStore, upload, verdict,
} from "./harness";

const { store, done } = tempStore();
const S = "s-vis";
await upload(store, S, ["how do I rotate the keys", "like this"]); // visible to the org
const index = memoryIndex();
const indexer = new Indexer({ store, index, events: [...EVENTS], ownerRefreshMs: 0 });
await indexer.catchUp();
const set = (s: typeof store, visibility: "org" | "owner") =>
  setVisibility({ store: s, owner: OWNER, format: FORMAT, session_id: S, visibility });

// 1. Writer 1 makes it owner-only: it writes its entry and reads the pointer (org), then waits
//    before its If-Match write.
const w1 = pauseAt(store, "put", (k) => k === metadataKey(S));
const one = set(w1.store, "owner");
await w1.reached;

// 2. Writer 2 makes it owner-only too, and lands.
await set(store, "owner");
// 3. The indexer reads both entries; the metadata (owner) shows both: they are done.
await indexer.catchUp();
// 4. Writer 3 makes it visible to the org again; the indexer reads its entry: org.
await set(store, "org");
await indexer.catchUp();
// 5. Writer 1's write gets a 412, reads the pointer again (org), and makes it owner-only with
//    the entry it already wrote. No new entry.
w1.release();
await one;
await indexer.catchUp();

const meta = await readMetadata(store, OWNER, archive(S));
const row = (await index.sessions(await index.generation(), OWNER, [archive(S)])).get(archive(S));
done();
verdict(
  meta?.visibility === "owner" && row?.visibility === "org",
  `metadata.json says owner-only; the search index holds it as visible to the org (${row?.visibility})`,
  `the index holds the session as its metadata does (${row?.visibility})`,
);
