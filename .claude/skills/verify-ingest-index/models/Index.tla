---------------------------- MODULE Index ----------------------------
(* The search indexer tailing one session's change feed while writers change
   the session (spec/layout.md "Reading": "An index ... tail every owner's
   changes/ and, for each session an entry names, index what its metadata.json
   says now").

   Writers follow updateMetadataWithChange (packages/ts/store/src/publish.ts):
   the change entry is appended before the pointer moves, at most one entry per
   call, and the pointer is written with If-Match, re-deciding from a fresh read
   after a 412 (updateObject in packages/ts/store/src/store.ts).  Their steps are
   ingest's publish path, setVisibility and tombstone
   (packages/ts/pipeline/src/ingest.ts).

   The indexer is one pass of Indexer.drain/gather/plan/flush
   (packages/ts/search/src/indexer.ts) over one session: list the entries it
   has not seen, read the metadata, read the traces it names, then commit the
   session, the entries that count as done, and the cursor in one transaction.

   Time is abstract.  The lag window (FEED_LAG_MS) appears only as "aged": an
   entry may count as done without its change showing once its writer has
   stopped, which is the code's assumption that a writer moves the pointer
   within the lag of writing the entry.  Clocks are taken to agree, so every
   entry not yet seen is inside the listing window (windowStart).

   Trace objects: a replace and a tombstone delete theirs after the pointer
   moves, as the code does.  A publish that gives up does not delete the object
   it wrote here, and a replace or tombstone leaves alone an object another
   writer is still publishing or the pointer names again: whether a named trace can go missing is
   Ingest.tla's question (NamedTracesExist), so this model takes it as given. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Writers, Ops, Hashes, NULL,
  SlowPass  \* TRUE: a pass may commit more than the lag after it read a session

ASSUME NULL \notin Hashes

Vis == {"org", "owner"}

(* --- The session's metadata.json, as the parts the index reads ------------ *)
(* traces: the content hashes from the last trace without `continuation` to the
   head (currentTraces); a replace leaves one.  ver: the ETag. *)
Meta == [status : {"stored", "redacted"}, traces : Seq(Hashes), vis : Vis, ver : Nat]

Gone(m) == m.status = "redacted" \/ Len(m.traces) = 0

InSeq(h, s) == \E i \in 1..Len(s) : s[i] = h

IsPrefix(p, s) == Len(p) <= Len(s) /\ SubSeq(s, 1, Len(p)) = p

Drop(p, s) == SubSeq(s, Len(p) + 1, Len(s))

Filter(s, keep) == SelectSeq(s, LAMBDA h : h \in keep)

SetOf(s) == {s[i] : i \in 1..Len(s)}

LastOf(s) == IF Len(s) = 0 THEN NULL ELSE s[Len(s)]

(* indexer.ts tracesFrom: from a replacing entry's trace to the head, or the
   session as it is now when a later replace dropped that trace. *)
TracesFrom(m, h) ==
  IF InSeq(h, m.traces)
  THEN LET at == CHOOSE i \in 1..Len(m.traces) : m.traces[i] = h
       IN SubSeq(m.traces, at, Len(m.traces))
  ELSE m.traces

VARIABLES
  meta,      \* owners/<o>/sessions/<a>/metadata.json
  objects,   \* trace.<hash>.json.gz objects present
  entries,   \* owners/<o>/changes/*: one record per entry
  wpc,       \* each writer's place in its call
  wop,       \* what each writer was asked to do
  wbefore,   \* ingest's `before`: the metadata read before publishing
  wread,     \* the metadata the writer's If-Match write is against
  wnext,     \* the pointer the writer will write
  wentry,    \* updateMetadataWithChange's `change !== null`: its entry is written
  wwrote,    \* publishObject's outcome was "written": the writer made the object
  wsaw,      \* tombstone's tracesEveryAttemptRead
  aged,      \* entries past the lag window (FEED_LAG_MS)
  seen,      \* the index's `seen` keys
  ipc,       \* the indexer's place in its pass
  ilisted,   \* entries the pass listed and read
  irepl,     \* batch.replaced: the replacing entry's hash, or NULL
  imeta,     \* the metadata the plan read (stampedMetadata)
  ibase,     \* the plan's base (held traces it extends) when it extends
  itoread,   \* the traces the plan reads
  inew,      \* what the commit will write for the session
  iattempt,  \* plan's `attempt`: 1 once it read the metadata again for a missing trace
  icache,    \* the traces the pass has read (plan's `cache`)
  index      \* the session's row in the index

vars == <<meta, objects, entries, wpc, wop, wbefore, wread, wnext, wentry, wwrote, wsaw,
          aged, seen, ipc, ilisted, irepl, imeta, ibase, itoread, inew, iattempt, icache, index>>

WriterVars == <<meta, objects, entries, wpc, wop, wbefore, wread, wnext, wentry, wwrote, wsaw>>
IndexVars == <<seen, ipc, ilisted, irepl, imeta, ibase, itoread, inew, iattempt, icache, index>>

Row == [removed : BOOLEAN, traces : Seq(Hashes), vis : Vis]

Init0 == [status |-> "stored", traces |-> <<"h0">>, vis |-> "org", ver |-> 0]

Init ==
  /\ meta = Init0
  /\ objects = {"h0"}
  /\ entries = {}
  /\ wpc = [w \in Writers |-> "start"]
  /\ wop \in [Writers -> Ops]
  /\ wbefore = [w \in Writers |-> NULL]
  /\ wread = [w \in Writers |-> NULL]
  /\ wnext = [w \in Writers |-> NULL]
  /\ wentry = [w \in Writers |-> FALSE]
  /\ wwrote = [w \in Writers |-> FALSE]
  /\ wsaw = [w \in Writers |-> {}]
  /\ aged = {}
  /\ seen = {}
  /\ ipc = "idle"
  /\ ilisted = {}
  /\ irepl = NULL
  /\ imeta = NULL
  /\ ibase = <<>>
  /\ iattempt = 0
  /\ icache = {}
  /\ itoread = <<>>
  /\ inew = NULL
  /\ index = [removed |-> FALSE, traces |-> <<"h0">>, vis |-> "org"]

(* --- What a writer's step decides from the pointer it read --------------- *)
(* Each returns [throw, next, change] as the ChangeUpdate step does: throw for
   IngestRejected/StalePlan, next = NULL to leave the pointer, change = NULL for
   no entry. *)
NoChange == [throw |-> FALSE, next |-> NULL, change |-> NULL]
Throw == [throw |-> TRUE, next |-> NULL, change |-> NULL]

Entry(w, kind, h, v, repl) ==
  [w |-> w, kind |-> kind, hash |-> h, vis |-> v, replace |-> repl]

(* ingest.ts setVisibility *)
DecideVis(w, cur) ==
  IF cur.status = "redacted" THEN Throw
  ELSE IF cur.vis = wop[w].vis THEN NoChange
  ELSE [throw |-> FALSE,
        next |-> [cur EXCEPT !.vis = wop[w].vis],
        change |-> Entry(w, "visibility_changed", NULL, wop[w].vis, FALSE)]

(* ingest.ts ingest (nextPointer/step), with pipeline.ts whole()'s guard:
   the head must be the one the envelope was planned against. *)
DecidePublish(w, cur) ==
  LET h == wop[w].hash
      repl == wop[w].kind = "replace"
      head == IF Len(cur.traces) = 0 THEN NULL ELSE cur.traces[Len(cur.traces)]
      bhead == IF Len(wbefore[w].traces) = 0 THEN NULL
               ELSE wbefore[w].traces[Len(wbefore[w].traces)]
      listed == InSeq(h, cur.traces)
      traces == IF repl THEN <<h>> ELSE IF listed THEN cur.traces ELSE Append(cur.traces, h)
  IN IF cur.status = "redacted" \/ head # bhead THEN Throw
     ELSE IF traces = cur.traces THEN NoChange  \* a duplicate: changed() is false
     ELSE [throw |-> FALSE,
           next |-> [cur EXCEPT !.traces = traces],
           change |-> Entry(w, "published", h, NULL, repl)]

(* ingest.ts tombstone: no guard; a redacted session is tombstoned again. *)
DecideTombstone(w, cur) ==
  [throw |-> FALSE,
   next |-> [cur EXCEPT !.status = "redacted", !.traces = <<>>],
   change |-> Entry(w, "tombstone", NULL, NULL, FALSE)]

Decide(w, cur) ==
  CASE wop[w].kind = "vis" -> DecideVis(w, cur)
    [] wop[w].kind \in {"publish", "replace"} -> DecidePublish(w, cur)
    [] wop[w].kind = "tombstone" -> DecideTombstone(w, cur)

Append1(e) ==
  entries' = entries \union {[w |-> e.w, kind |-> e.kind, hash |-> e.hash, vis |-> e.vis,
                              replace |-> e.replace, id |-> Cardinality(entries)]}

Stopped == {"done", "crashed", "gaveup"}

(* --- Writers -------------------------------------------------------------- *)

(* ingest: `before = readMetadata(...)`; a redacted session is refused before
   anything is written.  A continuation's hash covers where it starts
   (`source@from_record`), so content `hash` exists only on top of the head
   `after`; read against another head, the upload is another envelope with
   another hash, which this model leaves out (the writer stops).  Visibility and tombstone go straight to the update. *)
Start(w) ==
  /\ wpc[w] = "start"
  /\ IF wop[w].kind \in {"publish", "replace"}
     THEN IF meta.status = "redacted"
             \/ (wop[w].kind = "publish" /\ LastOf(meta.traces) # wop[w].after)
          THEN wpc' = [wpc EXCEPT ![w] = "gaveup"] /\ UNCHANGED wbefore
          ELSE wbefore' = [wbefore EXCEPT ![w] = meta] /\ wpc' = [wpc EXCEPT ![w] = "object"]
     ELSE wpc' = [wpc EXCEPT ![w] = "read"] /\ UNCHANGED wbefore
  /\ UNCHANGED <<meta, objects, entries, wop, wread, wnext, wentry, wwrote, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* publishObject: the trace object is written (or found) before the pointer. *)
WriteObject(w) ==
  /\ wpc[w] = "object"
  /\ objects' = objects \union {wop[w].hash}
  /\ wwrote' = [wwrote EXCEPT ![w] = wop[w].hash \notin objects]
  /\ wpc' = [wpc EXCEPT ![w] = "expected"]
  /\ UNCHANGED <<meta, entries, wop, wbefore, wread, wnext, wentry, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* updateMetadataWithChange with `expected: before`: the entry the step wants
   for `before` is appended before the first read. *)
ExpectedEntry(w) ==
  /\ wpc[w] = "expected"
  /\ LET d == Decide(w, wbefore[w]) IN
       IF ~d.throw /\ d.change # NULL
       THEN Append1(d.change) /\ wentry' = [wentry EXCEPT ![w] = TRUE]
       ELSE UNCHANGED <<entries, wentry>>
  /\ wpc' = [wpc EXCEPT ![w] = "read"]
  /\ UNCHANGED <<meta, objects, wop, wbefore, wread, wnext, wwrote, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* One read of updateObject's loop, and movePointerUnlessEntryFirst's choice:
   an entry the step wants and none written yet is appended, then the loop
   reads again; otherwise the pointer it decided is written next. *)
Read(w) ==
  /\ wpc[w] = "read"
  /\ LET d == Decide(w, meta) IN
       /\ wread' = [wread EXCEPT ![w] = meta]
       /\ wsaw' = [wsaw EXCEPT ![w] = wsaw[w] \union SetOf(meta.traces)]
       /\ IF d.throw
          THEN \* removeTraceUnlessListed is left to Ingest.tla (see the header)
               /\ wpc' = [wpc EXCEPT ![w] = "gaveup"]
               /\ UNCHANGED <<entries, wentry, objects, wnext>>
          ELSE IF d.change # NULL /\ ~wentry[w]
          THEN /\ Append1(d.change)
               /\ wentry' = [wentry EXCEPT ![w] = TRUE]
               /\ UNCHANGED <<wpc, objects, wnext>>
          ELSE IF d.next = NULL
          THEN /\ wpc' = [wpc EXCEPT ![w] = "done"]
               /\ UNCHANGED <<entries, wentry, objects, wnext>>
          ELSE /\ wnext' = [wnext EXCEPT ![w] = d.next]
               /\ wpc' = [wpc EXCEPT ![w] = "cas"]
               /\ UNCHANGED <<entries, wentry, objects>>
  /\ UNCHANGED <<meta, wop, wbefore, wwrote>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* The If-Match write: it lands when the ETag is still the one read, else 412
   and updateObject reads again. *)
Cas(w) ==
  /\ wpc[w] = "cas"
  /\ IF meta.ver = wread[w].ver
     THEN /\ meta' = [wnext[w] EXCEPT !.ver = meta.ver + 1]
          /\ wpc' = [wpc EXCEPT ![w] = IF wop[w].kind \in {"replace", "tombstone"}
                                       THEN "cleanup" ELSE "done"]
     ELSE /\ wpc' = [wpc EXCEPT ![w] = "read"]
          /\ UNCHANGED meta
  /\ UNCHANGED <<objects, entries, wop, wbefore, wread, wnext, wentry, wwrote, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* After the pointer moved: a replace deletes the traces it replaced, a
   tombstone every trace any attempt read. *)
Cleanup(w) ==
  /\ wpc[w] = "cleanup"
  /\ LET held == {wop[v].hash : v \in {v \in Writers \ {w} :
                                        wpc[v] \notin Stopped /\ wop[v].kind \in {"publish", "replace"}}}
         gone == IF wop[w].kind = "replace"
                 THEN SetOf(wread[w].traces) \ {wop[w].hash}
                 ELSE wsaw[w]
     IN objects' = objects \ (gone \ (held \union SetOf(meta.traces)))
  /\ wpc' = [wpc EXCEPT ![w] = "done"]
  /\ UNCHANGED <<meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* The process dies, or updateObject runs out of retries, after the entry is
   written and before the pointer moves. *)
Crash(w) ==
  /\ wpc[w] \in {"read", "cas"}
  /\ wentry[w]
  /\ wpc' = [wpc EXCEPT ![w] = "crashed"]
  /\ UNCHANGED <<meta, objects, entries, wop, wbefore, wread, wnext, wentry, wwrote, wsaw>>
  /\ UNCHANGED <<aged>> /\ UNCHANGED IndexVars

(* An entry's lag window passes.  Allowed only once its writer has stopped:
   the code assumes a writer moves the pointer within FEED_LAG_MS.  flush()
   judges the lag by the clock at commit, not when plan() read the metadata, so
   with SlowPass an entry can age between the pass's read and its commit. *)
Age(e) ==
  /\ e.id \notin aged
  /\ wpc[e.w] \in Stopped \union {"cleanup"}
  /\ SlowPass \/ ~(ipc \in {"planned", "read"} /\ e.id \in ilisted)
  /\ aged' = aged \union {e.id}
  /\ UNCHANGED <<meta, objects, entries, wpc, wop, wbefore, wread, wnext, wentry, wwrote, wsaw>>
  /\ UNCHANGED IndexVars

(* A named action, so a checker trace calls the step "AgeSome", not "Next". *)
AgeSome == \E e \in entries : Age(e)

(* --- The indexer ---------------------------------------------------------- *)

EntryOf(id) == CHOOSE e \in entries : e.id = id

(* indexer.ts shows(): whether the metadata shows the entry's change. *)
Shows(m, e) ==
  IF m.status = "redacted" THEN TRUE
  ELSE IF e.kind = "tombstone" THEN FALSE
  ELSE IF e.kind = "visibility_changed" THEN m.vis = e.vis
  ELSE IF e.replace THEN Len(m.traces) > 0 /\ m.traces[1] = e.hash
  ELSE InSeq(e.hash, m.traces)

(* drain: list from the window, drop keys already seen, read the entries.
   gather: a replacing entry sets batch.replaced (the last one in feed order). *)
List ==
  /\ ipc = "idle"
  /\ LET fresh == {e \in entries : e.id \notin seen}
         repls == {e \in fresh : e.kind = "published" /\ e.replace}
     IN /\ fresh # {}
        /\ ilisted' = {e.id : e \in fresh}
        /\ irepl' = IF repls = {} THEN NULL
                    ELSE (CHOOSE e \in repls : \A f \in repls : f.id <= e.id).hash
  /\ ipc' = "listed"
  /\ UNCHANGED <<iattempt, icache, seen, imeta, ibase, itoread, inew, index, aged>>
  /\ UNCHANGED WriterVars

(* plan: read the metadata now, and work out what to read from what the index
   holds (extends_ / toRead). *)
ReadMeta ==
  /\ ipc = "listed"
  /\ imeta' = meta
  /\ LET wanted == IF irepl # NULL THEN TracesFrom(meta, irepl) ELSE meta.traces
         held == IF index.removed THEN NULL ELSE index.traces
         extends == irepl = NULL /\ held # NULL /\ IsPrefix(held, wanted)
     IN /\ ibase' = IF extends THEN held ELSE <<>>
        /\ itoread' = IF Gone(meta) THEN <<>>
                      ELSE IF extends THEN Drop(held, wanted) ELSE wanted
  /\ ipc' = "planned"
  /\ UNCHANGED <<iattempt, icache, seen, ilisted, irepl, inew, index, aged>>
  /\ UNCHANGED WriterVars

(* plan: read the traces it does not hold yet.  When one is missing on the
   first attempt, plan starts again from reading the metadata (attempt 1),
   keeping the traces it did read; on the second, a trace that is gone is left
   out ("indexed without them"). *)
ReadTraces ==
  /\ ipc = "planned"
  /\ LET have == objects \union icache
         missing == \E i \in 1..Len(itoread) : itoread[i] \notin have
     IN IF ~Gone(imeta) /\ missing /\ iattempt = 0
        THEN /\ ipc' = "listed"
             /\ iattempt' = 1
             /\ icache' = icache \union (SetOf(itoread) \intersect objects)
             /\ UNCHANGED inew
        ELSE /\ inew' = IF Gone(imeta)
                        THEN [removed |-> TRUE, traces |-> <<>>, vis |-> imeta.vis]
                        ELSE [removed |-> FALSE, traces |-> ibase \o Filter(itoread, have),
                              vis |-> imeta.vis]
             /\ ipc' = "read"
             /\ UNCHANGED <<iattempt, icache>>
  /\ UNCHANGED <<seen, ilisted, irepl, imeta, ibase, itoread, index, aged>>
  /\ UNCHANGED WriterVars

(* flush: one commit holds the session's row and the keys done, which are those
   past the lag or whose change the metadata read shows. *)
Commit ==
  /\ ipc = "read"
  /\ index' = inew
  /\ seen' = seen \union {id \in ilisted : id \in aged \/ Shows(imeta, EntryOf(id))}
  /\ iattempt' = 0
  /\ icache' = {}
  /\ ipc' = "idle"
  /\ ilisted' = {}
  /\ irepl' = NULL
  /\ UNCHANGED <<imeta, ibase, itoread, inew, aged>>
  /\ UNCHANGED WriterVars

(* Nothing left to do: every writer stopped and every entry seen. *)
Finished ==
  /\ \A w \in Writers : wpc[w] \in Stopped
  /\ ipc = "idle"
  /\ \A e \in entries : e.id \in seen
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Writers : Start(w) \/ WriteObject(w) \/ ExpectedEntry(w) \/ Read(w)
                         \/ Cas(w) \/ Cleanup(w) \/ Crash(w)
  \/ AgeSome
  \/ List \/ ReadMeta \/ ReadTraces \/ Commit
  \/ Finished

Spec == Init /\ [][Next]_vars

(* --- Rules ---------------------------------------------------------------- *)

TypeOK ==
  /\ meta \in Meta
  /\ index \in Row
  /\ objects \subseteq Hashes

(* Settled: the writers have stopped and the indexer has nothing left to read
   (every entry is in `seen`).  Then the index must hold the session as its
   metadata says it is now: removed once gone, else its current traces and its
   visibility.  This is the promise in spec/layout.md "Reading": indexing from
   the metadata makes entries read twice, out of order, early, for a change
   that failed, or missing harmless. *)
Settled ==
  /\ \A w \in Writers : wpc[w] \in Stopped
  /\ ipc = "idle"
  /\ \A e \in entries : e.id \in seen

IndexHoldsCurrentTraces ==
  Settled =>
    IF Gone(meta) THEN index.removed
    ELSE ~index.removed /\ index.traces = meta.traces

IndexHoldsVisibility ==
  Settled /\ ~Gone(meta) => index.vis = meta.vis
=============================================================================
