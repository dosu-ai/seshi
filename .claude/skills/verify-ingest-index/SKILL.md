---
name: verify-ingest-index
description: Model-check seshi's session ingestion (the publish protocol, its trace objects and the orphan sweep) and search indexing (the indexer tailing change feeds) with TLA+, and replay known races against the real code. Use when a change touches ingest()/setVisibility()/tombstone() in packages/ts/pipeline/src/ingest.ts, publishObject/updateMetadataWithChange in packages/ts/store/src/publish.ts, the sweep in packages/ts/store/src/sweep.ts, or the Indexer (drain/gather/plan/flush, shows) in packages/ts/search/src/indexer.ts, or when you need to know whether a race in these can lose a trace or leave the search index wrong.
---

# verify-ingest-index

Two TLA+ models check the promises that seshi's session ingestion and search indexing make in
`spec/layout.md` ("The publish protocol", "Reading"), in every order of steps the bounds allow.
Replays then drive the real code through each known counterexample. Everything is run from
one script:

```bash
.claude/skills/verify-ingest-index/check            # TLC jobs, then replays (about 1.5 min)
.claude/skills/verify-ingest-index/check models     # TLC only
.claude/skills/verify-ingest-index/check replays    # replays only (bun, a few seconds)
```

It prints one line per job, `ok` or `UNEXPECTED`, and exits 1 on any `UNEXPECTED`. TLC
(tla2tools 1.7.4 on Temurin 25) is installed by `mise` on first use (`brew install mise`), or
set `TLA2TOOLS` and `JAVA`. Replays need `bun install` done.

## What is verified

| Rule | Model | The promise | The harm when broken |
|---|---|---|---|
| `NamedTracesExist` | `Ingest.tla` | Every trace a session's `metadata.json` names is in the bucket. | The session's content is lost: reads, exports and the indexer get a 404 for a trace the pointer says it has. |
| `EveryNamedTraceAnnounced` | `Ingest.tla` | Every trace the pointer names was announced by a `published` change entry ("no change is ever made without its entry"). | The indexer and every feed reader never learn of that content. |
| `IndexHoldsCurrentTraces` | `Index.tla` | Once writers stop and the indexer has read every entry, the index holds the session's current traces, or has removed it once deleted. | Search shows text the session no longer has, including deleted sessions and replaced or redacted text. |
| `IndexHoldsVisibility` | `Index.tla` | Under the same condition, the index holds the session's visibility. | Search applies the wrong visibility: an owner-only session can be found org-wide (X5.10). |

`Ingest.tla` covers one session: writers running `ingest()` (read `before`, `publishObject`,
then `updateMetadataWithChange` with `expected`), failures and crashes at any step, the give-up
cleanup `removeTraceUnlessListed`, a replace deleting what it replaced, and `sweepSession`
racing them, on a clock of 30-minute ticks. `Index.tla` covers one session's feed: writers
calling `ingest()`, `setVisibility()` and `tombstone()` through `updateMetadataWithChange`, and
one `Indexer` pass (list unread entries, read the metadata, read traces, commit the session and
the entries it counts as done).

## Known findings (open at the sync commit)

Each is a TLC counterexample replayed against the real code by `replay/<file>.ts`, which prints
`REPRODUCED` and exits 1 while the bug is there. The check expects them; when one is fixed,
change its lines in `check` (`EXPECT` and `REPLAYS`) to `pass` / `fixed`, and update this list.

- **F1 sweep deletes a refreshed trace** (`MCIngestSweep.cfg`, `replay/ingest-sweep.ts`). An
  upload writes its trace object and dies before the pointer. Over an hour later the sweep
  stats the object (old, unnamed). The retried upload's `publishObject` finds it old and
  rewrites it (`makeYoungEnoughToKeep`), then names it. The sweep's `delete` with `If-Match`
  still holds, because the same bytes give the same ETag (MD5). Result: the pointer names a
  trace that is gone. `sweep.ts` `deleteUnlessYoungNow`, `publish.ts` `makeYoungEnoughToKeep`.
- **F2 a failed upload deletes the object a parallel upload names** (`MCIngestParallel.cfg`,
  `replay/ingest-giveup.ts`). Two uploads of the same content at once (a retry after a client
  timeout). The first writes the object; the second finds it (`exists`). The first's pointer
  write fails, and `removeTraceUnlessListed` deletes the object, since no pointer lists it yet.
  The second then names it. `ingest.ts` `ingest` catch block. A replace's
  `for (const hash of replaced) store.delete(...)` has the same shape (F6).
- **F3 a visibility change is lost in the index** (`MCIndex.cfg` rule
  `IndexHoldsVisibility`, `replay/index-visibility.ts`). Writer 1 sets owner-only. It writes its
  entry and reads `org`, then its If-Match write waits. Writer 2 sets owner-only and lands. The
  indexer reads both entries, finds them shown (`owner`), and marks them seen. Writer 3 sets
  `org` and the indexer indexes `org`. Writer 1 gets a 412, reads `org`, and moves the pointer
  to owner-only reusing the entry it already wrote, so no new entry is written
  (`updateMetadataWithChange` writes at most one entry per call). The index says `org` for good.
- **F4 a replace with the first trace's content keeps the dropped continuation searchable**
  (`MCIndex.cfg` rule `IndexHoldsCurrentTraces`, `replay/index-replace.ts`). The session is
  `h0+h1`. A replace sends `h0` again (the log as it was before its continuation). `shows()`
  takes a replace entry as shown when `traces[0]` has its hash, which is already true before
  the pointer moves. So the indexer indexes `h0+h1`, marks the entry seen, and never reads the
  session again after the pointer becomes `h0`.
- **F5 a slow pass keeps a deleted session** (`MCIndexSlow.cfg`, `replay/index-slow-pass.ts`).
  `flush()` counts an entry as done once `now - at >= FEED_LAG_MS` by the clock at commit, not
  at `plan()`'s metadata read. A pass that reads the metadata just before a tombstone lands,
  and commits more than 5 minutes after the entry was written, takes the tombstone as done
  against `stored` metadata. The deleted session stays searchable. This needs a pass that is
  minutes slow between reading a session and committing, such as a large `gather.records` build.
- **F6 a replace deletes the trace a continuation sent again names** (`MCIngestContinue.cfg`,
  `replay/ingest-continue.ts`). A continuation's hash covers `source@from_record` and its own
  events, not the prefix (`contentHash` in `packages/ts/model/src/parse.ts`). The session is
  `h0+h1`. A replace with a log that ends at the same record as `h0` (the same turns with other
  text, as a redaction leaves them) moves the pointer to `h2`, then deletes `h0` and `h1`. Before
  it deletes `h1`, the same continuation is sent again on top of `h2`: its hash is `h1`, it finds
  the object and names it, and the replace then deletes it (`ingest.ts`,
  `for (const hash of replaced) store.delete(...)`). The replay drives `ingest()` directly; through
  the upload pipeline it needs a chunk whose offset is where the replaced log ends.

## Bounds and assumptions

- Three writers on one session, each making one call. `Ingest.tla` uses a clock of three 30-minute
  ticks; the sweep's hour is two ticks and the refresh age one. TLC checks every interleaving
  within these bounds. Nothing outside them is checked.
- Hashes are abstract. A continuation's hash is tied to where it starts, not to the prefix
  (`source@from_record` and its own events), so it may continue any head in `afters` in the ops:
  `h0`, or a replace `h2` that ends at the same record. The same content may be sent by two
  writers, and a replace's object may be overwritten with other bytes under its hash (labels the
  hash leaves out). An object holds one of two byte strings (`obytes`), and a write of the same
  bytes keeps its ETag. So `Verify` fails when the object is gone (another writer or the sweep
  deleted it) or holds another writer's bytes. The sweep's `If-Match` delete fails only on other
  bytes; an object already gone is nothing to delete.
- Writers move the pointer within the indexer's lag (`FEED_LAG_MS`) of writing their entry (the
  `Age` action waits for the writer to stop), and within 30 minutes of `publishObject` returning
  (the clock does not tick while a writer is between them). Both are the code's own assumptions.
- Clocks agree, so every unread entry is inside the listing window (`windowStart`). Two
  machines of one owner with skewed clocks (serverless laptops) are not modeled. Entries
  stamped further back than the lag behind the cursor would never be listed.
- `Index.tla` takes `NamedTracesExist` as given: its deletes never remove an object the pointer
  names or another writer is publishing. Whether that holds is `Ingest.tla`'s question.
- One indexer process per index, so `read_at`/`base` refusals never fire. Paging, budgets,
  `gather.bytes`, several owners, the cross-owner feed and the Lance backend are not modeled.
  Neither are span assembly (`assembly/pending`), stubs, redaction backfill and
  `purgeSession`.
- The `*Rest.cfg` configs leave out exactly what the findings need. Ingest leaves out two
  writers with the same content at once, writer steps between the sweep's stat and delete, and a
  continuation on top of a replace that ends where `h0` did (`RestOps`).
  Index leaves out writers sending the same content, a replace with content the session already
  holds, three visibility changes, and slow passes. Those must pass, and they are the
  regression check while the findings are open.

## Coverage and sync

Last confirmed to describe the code at commit **`9bf1bdff1dba4c46e285ce1713749c5ed5b49c2e`**.

| Model step | Code |
|---|---|
| `Start`, `ExpectedEntry`, `Read`, `Cas`, `Fail`, `UnlistRead`/`UnlistDelete`, `DeleteReplaced`/`Cleanup` | `packages/ts/pipeline/src/ingest.ts`: `ingest`, `removeTraceUnlessListed`, `setVisibility`, `tombstone` |
| `Decide` / `DecidePublish` guard | `packages/ts/pipeline/src/pipeline.ts`: `whole` and `chunk` guards |
| `Stat`, `RefreshGet`, `RefreshPut`, `Put`, `Overwrite`, `Verify` | `packages/ts/store/src/publish.ts`: `publishObject`, `youngEnough`, `makeYoungEnoughToKeep` |
| entry first, at most one entry per call, re-decide after 412 | `packages/ts/store/src/publish.ts`: `updateMetadataWithChange`, `movePointerUnlessEntryFirst`, `appendChange`; `packages/ts/store/src/store.ts`: `updateObject` |
| `SweepList` … `SweepDelete` | `packages/ts/store/src/sweep.ts`: `sweepSession`, `deleteUnlessYoungNow`, `oldAndUnnamed` |
| `List`, `ReadMeta`, `ReadTraces`, `Commit`, `Shows`, `TracesFrom`, `Age` | `packages/ts/search/src/indexer.ts`: `drain`, `gather`, `plan` (its one retry after a missing trace), `flush`, `shows`, `tracesFrom`, `currentTraces`, `windowStart`, `FEED_LAG_MS` |
| commit is one transaction, cursor never moves back | `packages/ts/search/src/sqlite.ts`: `commit`, `apply`, `remove`, `advance` |
| ETag = MD5 of the bytes (`obytes`, `wbytes`, `sbytes`) | `packages/ts/store/src/fs.ts` (`delete` with `ifMatch`: a missing key is a no-op); S3/R2/MinIO single-part PUT |

To see whether a change needs another look:

```bash
git diff --stat 9bf1bdff1dba4c46e285ce1713749c5ed5b49c2e -- packages/ts/pipeline/src/ingest.ts packages/ts/pipeline/src/pipeline.ts packages/ts/store/src/publish.ts packages/ts/store/src/store.ts packages/ts/store/src/sweep.ts packages/ts/store/src/fs.ts packages/ts/search/src/indexer.ts packages/ts/search/src/sqlite.ts spec/layout.md
```

If the diff touches a function in the table, read the change against the model step it maps to.
Move the commit above forward only after you have confirmed that the models describe the code
at the new commit, either unchanged or updated as below.

## Using it on a change

1. Check whether the change touches covered code (the diff above). If not, the models say
   nothing new; stop.
2. If the change alters a step the models describe (an order, a condition, what is read or
   deleted, when an entry is written), make the same change in the model action named in the
   table, in `models/Ingest.tla` or `models/Index.tla`. Keep each action one indivisible step
   of the code: one store call, or one SQLite transaction.
3. Run `check`. Every line should be `ok`.
4. Read every result with the pstack `/statechart` skill. Run it on the spec, the config and the
   view: `models/MCIngest.tla` with `models/ingest.view.js`, or `models/MCIndex.tla` with
   `models/index.view.js`. Copy `models/` to a scratch folder first so its output stays out of
   the checkout. For a broken rule it gives the shortest path in plain words, such as "w2
   (replace with h2) rewrites it (same bytes, same ETag)". The models are millions of states,
   so it draws bug paths, not the whole graph.
5. Tell a real bug from a modeling error. Replay the path against the real code: copy the
   closest `replay/*.ts` and put the real calls in the path's order, using `pauseAt` from
   `replay/harness.ts` to hold one store call. If the real code does not do what the path
   says, the model is wrong. Fix the model, not the property.
6. Never weaken a rule, a bound or an assumption to make a run pass. A new break is a finding:
   report it with its path in the code's words, and leave product code alone unless asked.

What the outcomes mean:

- `UNEXPECTED ... -rest` with a rule name: the change broke a promise in an order the findings
  do not need. That is a new bug, or the model no longer matches the code.
- `UNEXPECTED F<n>` reading `pass`, with its replay `fixed`: the change fixed finding F<n>.
  Flip its lines in `check` and update the list above.
- `UNEXPECTED F<n>` reading `pass` while its replay is still `reproduced`: the model no longer
  describes the code. Fix the model.
- `error`: TLC failed to parse or run. Its first error lines are printed above the table.

Evidence that the rules can fail: each was broken on purpose in a scratch copy at the sync
commit, and `check`'s rest configs caught it. Writing the entry after the pointer broke
`EveryNamedTraceAnnounced`. Reusing an existing object without refreshing it broke
`NamedTracesExist`. Counting every listed entry as done broke `IndexHoldsCurrentTraces`.
Taking every visibility entry as shown broke `IndexHoldsVisibility`.

The skill was also rehearsed end to end on a scratch break in the real code: `shows()` in
`indexer.ts` returning `true` for a tombstone. Steps 1 to 5 above went as written. The diff
touched `shows`, so `Shows` was changed to match. `check` then read `UNEXPECTED index-rest
IndexHoldsCurrentTraces` and left every other line `ok`. `/statechart` gave an 11-step path:
the indexer reads the metadata just before a delete moves the pointer, then marks the tombstone
done. A copy of `replay/index-slow-pass.ts` without its clock advance reproduced that path on
the broken code and did not reproduce it on the reverted code.
