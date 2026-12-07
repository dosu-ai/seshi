---
name: verify-ingest-index
description: Model-check seshi's session ingestion (the publish protocol, its trace objects and the orphan sweep) and search indexing (the indexer tailing change feeds) with TLA+, and replay known races against the real code. Use when a change touches ingest()/setVisibility()/tombstone() in packages/ts/pipeline/src/ingest.ts, publishObject/updateMetadataWithChange in packages/ts/store/src/publish.ts, the sweep in packages/ts/store/src/sweep.ts, or the Indexer (drain/gather/plan/flush, shows) in packages/ts/search/src/indexer.ts, or when you need to know whether a race in these can lose a trace or leave the search index wrong.
---

# verify-ingest-index

Two TLA+ models check the promises that seshi's session ingestion and search indexing make in
`spec/layout.md` ("The publish protocol", "Reading"), in every order of steps the bounds allow.
Replays then drive the real code through each race the models once found, and must find it
fixed. Everything is run from one script:

```bash
.claude/skills/verify-ingest-index/check            # TLC jobs, then replays (about 2 min)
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
then `updateMetadataWithChange`), failures and crashes at any step, the give-up cleanup
`removeTraceUnlessListed`, a replace deleting what it replaced, and `sweepSession` racing them,
on a clock of 30-minute ticks. `Index.tla` covers one session's feed: writers calling
`ingest()`, `setVisibility()` and `tombstone()` through `updateMetadataWithChange`, and the
`Indexer`'s passes (list unread entries, read the metadata, read traces, commit the session and
the entries it counts as done).

| Job | Config | Bounds | States | Time |
|---|---|---|---|---|
| `ingest` | `MCIngest.cfg` | three writers, each a continuation or a replace, the same content at once allowed, any step inside the sweep | 8.9M | ~40 s |
| `index` | `MCIndex.cfg` | three writers, each any of: owner-only, org, a continuation, a replace with the first trace, a replace with new content, a tombstone | 9.0M | ~35 s |
| `index-chain` | `MCIndexChain.cfg` | the same, with two chained continuations and one replace | 8.2M | ~32 s |

## Findings, all fixed

The models found five races at commit `85df9f87`. Each was replayed against the real code by
`replay/<file>.ts`, which prints `REPRODUCED` and exits 1 while the bug is there, and was then
fixed. The replays stay as regression checks: `check` expects each to print `NOT REPRODUCED`.

- **F1 the sweep deleted a trace a retried upload was about to name** (`replay/ingest-sweep.ts`).
  The sweep stats an old unnamed object; a retried upload finds the object and names it; the
  sweep's `If-Match` delete still held, because writing the same bytes again left the ETag (an
  MD5) as it was. Fix: every trace write is stamped with a random gzip header comment
  (`store/src/stamp.ts`), so each write has its own ETag; `publishObject` writes an object it
  finds again, `If-Match` the ETag it read; the sweep deletes with `deleteUnlessWrittenSince`,
  which takes a `412` as "kept". Test: `pipeline/src/trace-deletes.test.ts`.
- **F2 a failed upload deleted the object a parallel upload names** (`replay/ingest-giveup.ts`).
  Two uploads of the same content at once; the first's pointer write fails and
  `removeTraceUnlessListed` deleted the object the second then named. Fix: the give-up deletes
  `If-Match` the ETag its own write left (`deleteUnlessWrittenSince`); the second upload's write
  changed it. Same in `backfill.ts`. Test: `pipeline/src/trace-deletes.test.ts`.
- **F3 a visibility change was lost in the index** (`replay/index-visibility.ts`).
  `updateMetadataWithChange` wrote one entry per call, before its first read; a retry after a
  `412` moved the pointer with that entry, which the indexer may already have taken as shown
  from another writer's change. Fix: each attempt reads the pointer, appends its own entry, then
  writes `If-Match` that read, so every entry is written after a read that does not show its
  change. Tests: `store/src/publish.test.ts`, `search/src/indexer.test.ts`.
- **F4 a replace with the first trace's content kept the dropped continuation searchable**
  (`replay/index-replace.ts`). `shows()` took a replace as shown when `traces[0]` had its hash,
  already true for `h0+h1` before the pointer became `h0`. Fix: a replace shows only when the
  session is that one trace. Test: `search/src/indexer.test.ts` (X4.6).
- **F5 a slow pass kept a deleted session** (`replay/index-slow-pass.ts`). `flush()` aged
  entries by the clock at commit, so a pass that read the metadata just before a tombstone
  landed and committed after the lag took the tombstone as done. Fix: entries are aged by the
  plan's `read_at` (`readAtOf`). Test: `search/src/indexer.test.ts`.

Evidence that the rules can fail: each fix was reverted in a scratch copy of the models, and
the job caught it. A write of an object found there that leaves its ETag as it was, an
unconditional give-up delete, and an unconditional sweep delete each broke `NamedTracesExist`
(`ingest`). Reusing an attempt's entry after a `412` broke `IndexHoldsVisibility` (`index`).
The old `shows()` for a replace broke `IndexHoldsCurrentTraces` (`index`). Aging entries at
commit broke `IndexHoldsCurrentTraces` (`index`) and `IndexHoldsVisibility` (`index-chain`).
Each new unit test also fails with its fix reverted in the code.

## Open gap

A replace's cleanup, `for (const hash of replaced) await store.delete(...)` in `ingest.ts`,
still deletes unconditionally. Replace A moves the pointer from `h0+h1` to `x` and has yet to
delete `h0` and `h1`. Replace B, planned against `x`, sends `h0` (the log as it first was): it
finds `h0`, writes it again, A deletes it, and B's pointer write lands naming `h0`, which is
gone. A writer planned against `h0+h1` is safe: `whole()` and `chunk()` give up once the head
moved. `Ingest.tla`'s ops leave this out (its only replace has new content). Deferring the
delete to the sweep would fix it, but a redaction backfill relies on the replace deleting the
old text promptly, so it needs a decision of its own.

## Bounds and assumptions

- Three writers on one session, each making one call. `Ingest.tla` uses a clock of three 30-minute
  ticks; the sweep's hour is two ticks. TLC checks every interleaving within these bounds.
  Nothing outside them is checked.
- Hashes are abstract, but a continuation's hash is tied to the head it continues (`after` in
  the ops), as `source@from_record` makes it. The same content may be sent by two writers.
- Every write of a trace object leaves an ETag no earlier write had (the stamp), and a store
  honours `If-Match` on DELETE (S3, R2, GCS, the folder store).
- Writers move the pointer within the indexer's lag (`FEED_LAG_MS`) of writing their entry, and
  within the hour of `publishObject`'s write (the clock does not tick while a writer is between
  them). Both are the code's own assumptions. So in `Index.tla` an entry may count as past the lag
  at a pass's metadata read once its writer has stopped, and that read is the only moment its age
  matters (`ReadMeta` chooses which).
- Clocks agree, so every unread entry is inside the listing window (`windowStart`). Two
  machines of one owner with skewed clocks (serverless laptops) are not modeled. Entries
  stamped further back than the lag behind the cursor would never be listed.
- `Index.tla` takes `NamedTracesExist` as given: its deletes never remove an object the pointer
  names or another writer is publishing. Whether that holds is `Ingest.tla`'s question.
- One indexer process per index, so `read_at`/`base` refusals never fire. Paging, budgets,
  `gather.bytes`, several owners, the cross-owner feed and the Lance backend are not modeled.
  Neither are span assembly (`assembly/pending`), stubs, the rest of the redaction backfill
  and `purgeSession`.

## Coverage and sync

Last confirmed to describe the code at commit **`43157439c6d0028c8e8f8b423d79ad55da391824`**.

| Model step | Code |
|---|---|
| `Start`, `Read`, `WriteEntry`, `Cas`, `Fail`, `Crash`, `UnlistRead`/`UnlistDelete`, `DeleteReplaced`/`Cleanup` | `packages/ts/pipeline/src/ingest.ts`: `ingest`, `removeTraceUnlessListed`, `setVisibility`, `tombstone` |
| `Decide` / `DecidePublish` guard | `packages/ts/pipeline/src/pipeline.ts`: `whole` and `chunk` guards |
| `Get`, `Put`, `Verify` (`WriteObject` in `Index.tla`) | `packages/ts/store/src/publish.ts`: `publishObject`, `sameContent`; `packages/ts/store/src/stamp.ts`: `stamped`, `unstamped` |
| one entry per attempt, after its read; re-decide after 412 | `packages/ts/store/src/publish.ts`: `updateMetadataWithChange`, `appendChange` |
| `UnlistDelete`, `SweepDelete` (If-Match the ETag judged) | `packages/ts/store/src/publish.ts`: `deleteUnlessWrittenSince`; `packages/ts/pipeline/src/backfill.ts` give-up |
| `SweepList` … `SweepDelete` | `packages/ts/store/src/sweep.ts`: `sweepSession`, `deleteUnlessYoungNow`, `oldAndUnnamed` |
| `List`, `ReadMeta`, `ReadTraces`, `Commit`, `Shows`, `TracesFrom` | `packages/ts/search/src/indexer.ts`: `drain`, `gather`, `plan`, `flush`, `readAtOf`, `shows`, `tracesFrom`, `currentTraces`, `windowStart`, `FEED_LAG_MS` |
| commit is one transaction, cursor never moves back | `packages/ts/search/src/sqlite.ts`: `commit`, `apply`, `remove`, `advance` |
| `etag` per write, `If-Match` on put and delete | `packages/ts/store/src/fs.ts`, `s3-fetch.ts`, `gcs.ts` |

To see whether a change needs another look:

```bash
git diff --stat 43157439c6d0028c8e8f8b423d79ad55da391824 -- packages/ts/pipeline/src/ingest.ts packages/ts/pipeline/src/backfill.ts packages/ts/pipeline/src/pipeline.ts packages/ts/store/src/publish.ts packages/ts/store/src/stamp.ts packages/ts/store/src/store.ts packages/ts/store/src/sweep.ts packages/ts/store/src/fs.ts packages/ts/search/src/indexer.ts packages/ts/search/src/sqlite.ts spec/layout.md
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
   (replace with h2) writes it again with a new ETag". The models are millions of states,
   so it draws bug paths, not the whole graph.
5. Tell a real bug from a modeling error. Replay the path against the real code: copy the
   closest `replay/*.ts` and put the real calls in the path's order, using `pauseAt` from
   `replay/harness.ts` to hold one store call. If the real code does not do what the path
   says, the model is wrong. Fix the model, not the property.
6. Never weaken a rule, a bound or an assumption to make a run pass. A new break is a finding:
   report it with its path in the code's words, and leave product code alone unless asked.

What the outcomes mean:

- `UNEXPECTED ingest`/`index`/`index-chain` with a rule name: the change broke a promise. That
  is a new bug, or the model no longer matches the code; step 5 tells which.
- `UNEXPECTED F<n> (code)` reading `reproduced`: the change brought back fixed finding F<n> in
  the real code. If the model jobs still pass, the model no longer describes the code: fix it.
- `error`: TLC failed to parse or run. Its first error lines are printed above the table.

The skill was also rehearsed end to end on a scratch break in the real code: `shows()` in
`indexer.ts` returning `true` for a tombstone. Steps 1 to 5 above went as written. The diff
touched `shows`, so `Shows` was changed to match. `check` then read `UNEXPECTED index-rest
IndexHoldsCurrentTraces` (the job now called `index`) and left every other line `ok`.
`/statechart` gave an 11-step path: the indexer reads the metadata just before a delete moves
the pointer, then marks the tombstone done. A copy of `replay/index-slow-pass.ts` without its
clock advance reproduced that path on the broken code and did not reproduce it on the reverted
code.
