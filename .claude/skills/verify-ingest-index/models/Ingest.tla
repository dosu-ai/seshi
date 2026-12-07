---------------------------- MODULE Ingest ----------------------------
(* The publish protocol (spec/layout.md "The publish protocol") for one
   session, against the orphan sweep (F2.5), with a clock.

   Writers follow ingest() in packages/ts/pipeline/src/ingest.ts: read
   `before`, publishObject (packages/ts/store/src/publish.ts), then
   updateMetadataWithChange: the change entry first, then the pointer with
   If-Match, re-deciding after a 412.  A writer whose plan went stale gives up
   (StalePlan, the guard in pipeline.ts whole()) and, if it wrote the object,
   removeTraceUnlessListed deletes it unless the pointer lists it.  A replace
   deletes the traces it replaced after the pointer moves.

   The sweep is sweepSession in packages/ts/store/src/sweep.ts: list the
   session's trace objects with their times, read the pointer, read it again,
   then for each old unnamed object stat it and delete it with If-Match on the
   ETag it read.

   An object's ETag is the MD5 of its bytes (the folder store, and S3, R2 and
   MinIO for a single-part PUT), and a trace's bytes are a function of its
   hash (gzipJsonDeterministic), so writing one again leaves its ETag as it
   was.  The model has no ETag variable for that reason: an If-Match on a trace
   object holds whenever the object is there.

   Time: one tick of `clock` is half of SWEEP_MIN_AGE_MS.  An object is old
   for the sweep when it is more than Age ticks old (youngEnoughToKeep), and
   young enough for a publish to reuse without writing it again when it is
   less than Refresh ticks old (youngEnough).  The protocol's assumption is that
   a writer names its object within the half hour: the clock does not move
   while a writer is between publishObject and its pointer. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Writers, Ops, Hashes, NULL, MaxClock,
  ParallelSameContent, \* may two writers send the same content at once (an
                       \* upload and its retry, a rebuild sent twice); FALSE:
                       \* the same content only once the earlier call stopped
  SweepRaceWindow      \* may a writer step between the sweep's stat and its
                       \* delete; FALSE leaves out that interleaving

Age == 2
Refresh == 1

ASSUME NULL \notin Hashes

InSeq(h, s) == \E i \in 1..Len(s) : s[i] = h
SetOf(s) == {s[i] : i \in 1..Len(s)}
HeadOf(s0) == IF Len(s0) = 0 THEN NULL ELSE s0[Len(s0)]

VARIABLES
  clock,
  meta,      \* metadata.json: status, traces (current hashes), ver (its ETag)
  objects,   \* trace objects present
  modified,  \* each object's last-modified time (meaningful while present)
  entries,   \* change entries: [w, hash, replace]
  wpc, wop, wbefore, wread, wnext, wentry,
  wwrote,    \* publishObject returned "written": the writer made the object
  spc,       \* the sweep's place
  slisted,   \* the objects the sweep listed, with their times
  scut,      \* the sweep's cutoff (now - SWEEP_MIN_AGE_MS)
  sold,      \* old, unnamed objects it will stat and delete
  scur       \* the object it is deleting

vars == <<clock, meta, objects, modified, entries, wpc, wop, wbefore, wread, wnext,
          wentry, wwrote, spc, slisted, scut, sold, scur>>
wvars == <<wpc, wop, wbefore, wread, wnext, wentry, wwrote>>
svars == <<spc, slisted, scut, sold, scur>>

(* What a writer's step leaves alone, and when it may run. *)
WFrame == UNCHANGED svars /\ (SweepRaceWindow \/ spc # "delete")
(* What a sweep step leaves alone. *)
SFrame == UNCHANGED <<clock, meta, modified, entries>> /\ UNCHANGED wvars

Init ==
  /\ clock = 0
  /\ meta = [status |-> "stored", traces |-> <<"h0">>, ver |-> 0]
  /\ objects = {"h0"}
  /\ modified = [h \in Hashes |-> 0]
  /\ entries = {[w |-> NULL, hash |-> "h0", replace |-> FALSE]}
  /\ wpc = [w \in Writers |-> "start"]
  /\ wop \in [Writers -> Ops]
  /\ wbefore = [w \in Writers |-> NULL]
  /\ wread = [w \in Writers |-> NULL]
  /\ wnext = [w \in Writers |-> NULL]
  /\ wentry = [w \in Writers |-> FALSE]
  /\ wwrote = [w \in Writers |-> FALSE]
  /\ spc = "idle"
  /\ slisted = {}
  /\ scut = 0
  /\ sold = {}
  /\ scur = NULL

(* The ingest step (nextPointer + step) with whole()'s guard: the head must be
   the one `before` had.  [throw, next, change]. *)
Decide(w, cur) ==
  LET h == wop[w].hash
      repl == wop[w].kind = "replace"
      listed == InSeq(h, cur.traces)
      traces == IF repl THEN <<h>> ELSE IF listed THEN cur.traces ELSE Append(cur.traces, h)
  IN IF cur.status = "redacted" \/ HeadOf(cur.traces) # HeadOf(wbefore[w].traces)
     THEN [throw |-> TRUE, next |-> NULL, change |-> NULL]
     ELSE IF traces = cur.traces
     THEN [throw |-> FALSE, next |-> NULL, change |-> NULL]
     ELSE [throw |-> FALSE, next |-> [cur EXCEPT !.traces = traces],
           change |-> [w |-> w, hash |-> h, replace |-> repl]]

Go(w, pc) == wpc' = [wpc EXCEPT ![w] = pc]

(* --- A writer --------------------------------------------------------------- *)

(* A continuation's hash covers its source, the record it starts at
   (`source@from_record`) and its own events (parse.ts contentHash), not the
   prefix.  So the content `wop[w].hash` exists on top of any head in
   `wop[w].afters`: heads that end at the same record.  Read against another
   head, the same upload is another envelope with another hash, which this
   model leaves out (the writer stops). *)
Start(w) ==
  /\ wpc[w] = "start"
  /\ ParallelSameContent \/
       \A v \in Writers \ {w} : wop[v].hash = wop[w].hash => wpc[v] \in {"start", "done", "gaveup", "failed", "crashed"}
  /\ IF meta.status = "redacted"
        \/ (wop[w].kind = "publish" /\ HeadOf(meta.traces) \notin wop[w].afters)
     THEN Go(w, "gaveup") /\ UNCHANGED wbefore
     ELSE wbefore' = [wbefore EXCEPT ![w] = meta] /\ Go(w, "stat")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* publishObject: `before = store.stat(key)`; a young object is reused as it is,
   an old one is made young (makeYoungEnoughToKeep), a missing one written.  A
   replace is published in `replace` mode: an object with other bytes under
   the same hash (the same events with other labels, which the hash leaves
   out) is overwritten. *)
Stat(w) ==
  /\ wpc[w] = "stat"
  /\ LET h == wop[w].hash IN
       IF h \in objects
       THEN \/ Go(w, IF clock - modified[h] < Refresh THEN "expected" ELSE "refresh_get")
            \/ wop[w].kind = "replace" /\ Go(w, "overwrite")
       ELSE Go(w, "put")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* makeYoungEnoughToKeep: `store.get(key)`; null means it is gone: write it. *)
RefreshGet(w) ==
  /\ wpc[w] = "refresh_get"
  /\ Go(w, IF wop[w].hash \in objects THEN "refresh_put" ELSE "put")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* `store.put(key, current.body, { ifMatch: current.etag })`: the same bytes,
   so the same ETag; a 412 (gone) falls back to writing it. *)
RefreshPut(w) ==
  /\ wpc[w] = "refresh_put"
  /\ LET h == wop[w].hash IN
       IF h \in objects
       THEN /\ modified' = [modified EXCEPT ![h] = clock]
            /\ Go(w, "expected")
       ELSE /\ Go(w, "put")
            /\ UNCHANGED modified
  /\ UNCHANGED <<clock, meta, objects, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* `store.put(key, body, { ifNoneMatch: "*" })`; a 412 is "exists". *)
Put(w) ==
  /\ wpc[w] = "put"
  /\ LET h == wop[w].hash IN
       IF h \in objects
       THEN Go(w, "expected") /\ UNCHANGED <<objects, modified, wwrote>>
       ELSE /\ objects' = objects \union {h}
            /\ modified' = [modified EXCEPT ![h] = clock]
            /\ wwrote' = [wwrote EXCEPT ![w] = TRUE]
            /\ Go(w, "verify")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry>>
  /\ WFrame

(* `store.put(key, body, { contentType })` in replace mode: no condition. *)
Overwrite(w) ==
  /\ wpc[w] = "overwrite"
  /\ LET h == wop[w].hash IN
       /\ objects' = objects \union {h}
       /\ modified' = [modified EXCEPT ![h] = clock]
  /\ wwrote' = [wwrote EXCEPT ![w] = TRUE]
  /\ Go(w, "verify")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry>>
  /\ WFrame

(* `after = store.stat(key)`: gone means "verification failed": ingest throws
   before it touches the pointer. *)
Verify(w) ==
  /\ wpc[w] = "verify"
  /\ Go(w, IF wop[w].hash \in objects THEN "expected" ELSE "failed")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* updateMetadataWithChange with `expected: before`. *)
ExpectedEntry(w) ==
  /\ wpc[w] = "expected"
  /\ LET d == Decide(w, wbefore[w]) IN
       IF ~d.throw /\ d.change # NULL
       THEN entries' = entries \union {d.change} /\ wentry' = [wentry EXCEPT ![w] = TRUE]
       ELSE UNCHANGED <<entries, wentry>>
  /\ Go(w, "read")
  /\ UNCHANGED <<clock, meta, objects, modified, wop, wbefore, wread, wnext, wwrote>>
  /\ WFrame

Read(w) ==
  /\ wpc[w] = "read"
  /\ LET d == Decide(w, meta) IN
       /\ wread' = [wread EXCEPT ![w] = meta]
       /\ IF d.throw
          THEN Go(w, IF wwrote[w] THEN "unlist_read" ELSE "gaveup")
               /\ UNCHANGED <<entries, wentry, wnext>>
          ELSE IF d.change # NULL /\ ~wentry[w]
          THEN /\ entries' = entries \union {d.change}
               /\ wentry' = [wentry EXCEPT ![w] = TRUE]
               /\ UNCHANGED <<wpc, wnext>>
          ELSE IF d.next = NULL
          THEN Go(w, "done") /\ UNCHANGED <<entries, wentry, wnext>>
          ELSE /\ wnext' = [wnext EXCEPT ![w] = d.next]
               /\ Go(w, "cas")
               /\ UNCHANGED <<entries, wentry>>
  /\ UNCHANGED <<clock, meta, objects, modified, wop, wbefore, wwrote>>
  /\ WFrame

Cas(w) ==
  /\ wpc[w] = "cas"
  /\ IF meta.ver = wread[w].ver
     THEN /\ meta' = [wnext[w] EXCEPT !.ver = meta.ver + 1]
          /\ Go(w, IF wop[w].kind = "replace" THEN "replaced" ELSE "done")
     ELSE Go(w, "read") /\ UNCHANGED meta
  /\ UNCHANGED <<clock, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* `for (const hash of replaced) await store.delete(...)`: the traces the
   decided step replaced. *)
DeleteReplaced(w) ==
  /\ wpc[w] = "replaced"
  /\ objects' = objects \ (SetOf(wread[w].traces) \ {wop[w].hash})
  /\ Go(w, "done")
  /\ UNCHANGED <<clock, meta, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* removeTraceUnlessListed: read the pointer, then delete unless it lists it. *)
UnlistRead(w) ==
  /\ wpc[w] = "unlist_read"
  /\ Go(w, IF InSeq(wop[w].hash, meta.traces) THEN "gaveup" ELSE "unlist_delete")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

UnlistDelete(w) ==
  /\ wpc[w] = "unlist_delete"
  /\ objects' = objects \ {wop[w].hash}
  /\ Go(w, "gaveup")
  /\ UNCHANGED <<clock, meta, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* The pointer update fails (a network error, a 5xx, or updateObject out of
   retries): ingest's catch runs removeTraceUnlessListed for an object it wrote. *)
Fail(w) ==
  /\ wpc[w] \in {"read", "cas"}
  /\ Go(w, IF wwrote[w] THEN "unlist_read" ELSE "failed")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* The process dies anywhere in the call. *)
Crash(w) ==
  /\ wpc[w] \notin {"start", "done", "gaveup", "failed", "crashed"}
  /\ Go(w, "crashed")
  /\ UNCHANGED <<clock, meta, objects, modified, entries, wop, wbefore, wread, wnext, wentry, wwrote>>
  /\ WFrame

(* --- The sweep -------------------------------------------------------------- *)

Named(m) == SetOf(m.traces)

(* traceObjectsOf: the session's trace objects and their times; the cutoff. *)
SweepList ==
  /\ spc = "idle"
  /\ slisted = {} /\ sold = {}
  /\ slisted' = {[hash |-> h, at |-> modified[h]] : h \in objects}
  /\ scut' = clock - Age
  /\ spc' = "named"
  /\ UNCHANGED <<sold, scur>> /\ UNCHANGED objects
  /\ SFrame

(* sweepSession: `named`, then oldAndUnnamed, then `namedNow`. *)
SweepNamed ==
  /\ spc = "named"
  /\ sold' = {o.hash : o \in {o \in slisted : o.hash \notin Named(meta) /\ o.at < scut}}
  /\ spc' = "named_now"
  /\ UNCHANGED <<slisted, scut, scur>> /\ UNCHANGED objects
  /\ SFrame

SweepNamedNow ==
  /\ spc = "named_now"
  /\ sold' = sold \ Named(meta)
  /\ spc' = "next"
  /\ UNCHANGED <<slisted, scut, scur>> /\ UNCHANGED objects
  /\ SFrame

(* deleteUnlessYoungNow: stat; gone or young now is skipped. *)
SweepStat ==
  /\ spc = "next"
  /\ IF sold = {}
     THEN spc' = "idle" /\ slisted' = {} /\ UNCHANGED <<sold, scur>>
     ELSE \E h \in sold :
            /\ sold' = sold \ {h}
            /\ IF h \in objects /\ modified[h] < scut
               THEN spc' = "delete" /\ scur' = h
               ELSE UNCHANGED <<spc, scur>>
            /\ UNCHANGED slisted
  /\ UNCHANGED scut /\ UNCHANGED objects
  /\ SFrame

(* `store.delete(key, { ifMatch: now.etag })`: holds while the object is there. *)
SweepDelete ==
  /\ spc = "delete"
  /\ objects' = objects \ {scur}
  /\ spc' = "next"
  /\ scur' = NULL
  /\ UNCHANGED <<slisted, scut, sold>>
  /\ SFrame

(* --- Time ------------------------------------------------------------------ *)

Between == {"stat", "refresh_get", "refresh_put", "put", "overwrite", "verify", "expected", "read", "cas",
            "unlist_read", "unlist_delete", "replaced"}

Tick ==
  /\ clock < MaxClock
  /\ \A w \in Writers : wpc[w] \notin Between
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, objects, modified, entries>> /\ UNCHANGED wvars /\ UNCHANGED svars

Stopped == {"done", "gaveup", "failed", "crashed"}

Finished ==
  /\ \A w \in Writers : wpc[w] \in Stopped
  /\ spc = "idle"
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Writers :
       \/ Start(w) \/ Stat(w) \/ RefreshGet(w) \/ RefreshPut(w) \/ Put(w) \/ Overwrite(w)
       \/ Verify(w)
       \/ ExpectedEntry(w) \/ Read(w) \/ Cas(w) \/ DeleteReplaced(w)
       \/ UnlistRead(w) \/ UnlistDelete(w) \/ Fail(w) \/ Crash(w)
  \/ SweepList \/ SweepNamed \/ SweepNamedNow \/ SweepStat \/ SweepDelete
  \/ Tick
  \/ Finished

Spec == Init /\ [][Next]_vars

(* --- Rules ------------------------------------------------------------------ *)

TypeOK ==
  /\ objects \subseteq Hashes
  /\ clock \in 0..MaxClock

(* Every trace the pointer names is there to read.  The harm: a session whose
   trace is gone cannot be read, exported or indexed; the pointer says it has
   content the bucket no longer holds. *)
NamedTracesExist ==
  meta.status = "stored" => Named(meta) \subseteq objects

(* No change is made without its entry: every trace the pointer names was
   announced by a published entry naming its hash (spec/layout.md: "Every
   trace in traces was announced by a published change entry naming its
   hash").  The harm: the indexer and every feed reader never learn of it. *)
EveryNamedTraceAnnounced ==
  \A h \in Named(meta) : \E e \in entries : e.hash = h
=============================================================================
