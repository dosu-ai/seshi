// F6 (Ingest.tla NamedTracesExist, MCOps), fixed: a continuation's hash covers
// where it starts (`source@from_record`) and its own events, not the prefix. A replace that ends
// at the same record as the trace it replaced (the same turns with other text, as a redaction
// leaves them) lets the same continuation, sent again on top of it, have the hash of the trace
// the replace is about to delete: it finds that object, writes it again and names it, and the
// replace's delete removed it. The replace now deletes If-Match the ETag it read just before it
// moved the pointer, so the continuation's write makes that delete fail.
import { getBytes, readMetadata } from "@seshi/store";
import { archive, OWNER, pauseAt, tempStore, traceKey, upload, verdict } from "./harness";

const { store, done } = tempStore();
const S = "s-continue";
const from = { metadata: { continuation: { from_record: 3, prefix_sha256: "0".repeat(64) } } };
await upload(store, S, ["fix the flaky test", "fixed"]);
// 1. A continuation lands on top: the session is h0 + h1.
const first = await upload(store, S, ["now the migration", "done"], from);
const h1 = first.content_hash;
// 2. A replace with a log that ends at the same record moves the pointer to h2, and stops
//    before it deletes h1.
const w = pauseAt(store, "delete", (k) => k === traceKey(S, h1));
const replacing = upload(w.store, S, ["fix the flaky test", "fixed (redacted)"], { replace: true });
await w.reached;
// 3. The same continuation is sent again on top of h2: its hash is h1, the object is there, and
//    it names it.
const again = await upload(store, S, ["now the migration", "done"], from);
// 4. The replace deletes h1.
w.release();
await replacing;

const meta = await readMetadata(store, OWNER, archive(S));
const named = meta?.traces.map((t) => t.content_hash) ?? [];
const there = (await getBytes(store, traceKey(S, h1))) !== null;
done();
verdict(
  again.content_hash === h1 && named.includes(h1) && !there,
  `metadata.json names trace ${h1.slice(0, 12)}… after the replace, and the object is gone`,
  "the named trace object is still there",
);
