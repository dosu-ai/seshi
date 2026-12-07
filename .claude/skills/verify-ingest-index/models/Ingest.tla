---------------------------- MODULE Ingest ----------------------------
(* The publish protocol (spec/layout.md "The publish protocol") for one
   session, against the orphan sweep (F2.5), with a clock.

   Writers follow ingest() in packages/ts/pipeline/src/ingest.ts: read
   `before`, publishObject (packages/ts/store/src/publish.ts), then
   updateMetadataWithChange: each attempt reads the pointer, appends the entry
   it wants, then writes the pointer with If-Match the read.  A writer whose
   plan went stale gives up (StalePlan, the guard in pipeline.ts whole()) and,
   if it wrote the object, removeTraceUnlessListed deletes it, If-Match the
   ETag its write left, unless the pointer lists it.  A replace deletes the
   traces it replaced after the pointer moves.

   publishObject reads the object; a missing one it writes with If-None-Match,
   one there it writes again with If-Match the ETag read.  Every write is
   stamped (packages/ts/store/src/stamp.ts), so its bytes and its ETag are its
   own: `etag` gives each write a fresh number.  Its content (the bytes less
   the stamp) is the object's again, or the writer's own: two writes under
   one hash may differ in what the hash leaves out (timestamps, labels).
   `ocontent` says which of two contents an object holds, and publishObject's
   verification fails once another writer's content is there.

   The sweep is sweepSession in packages/ts/store/src/sweep.ts: list the
   session's trace objects with their times, read the pointer, read it again,
   then for each old unnamed object stat it and delete it with If-Match the
   ETag the stat read.

   Time: one tick of `clock` is half of SWEEP_MIN_AGE_MS.  An object is old
   for the sweep when it is more than Age ticks old (youngEnoughToKeep).  The
   protocol's assumption is that a writer names its object within the hour of
   writing it: the clock does not move while a writer is between its object
   write and its pointer. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Writers, Ops, Hashes, NULL, MaxClock

Age == 2

ASSUME NULL \notin Hashes

InSeq(h, s) == \E i \in 1..Len(s) : s[i] = h
SetOf(s) == {s[i] : i \in 1..Len(s)}
HeadOf(s0) == IF Len(s0) = 0 THEN NULL ELSE s0[Len(s0)]

VARIABLES
  clock,
  meta,      \* metadata.json: status, traces (current hashes), ver (its ETag)
  objects,   \* trace objects present
  modified,  \* each object's last-modified time (meaningful while present)
  etag,      \* each object's ETag: the number of the write that left it
  ocontent,  \* each object's content, less the stamp (meaningful while present)
  nextEtag,  \* the number the next write gets
  entries,   \* change entries: [w, hash, replace]
  wpc, wop, wbefore, wread, wnext, wentry,
  wwrote,    \* publishObject made the object (`created`): there was none
  wseen,     \* the ETag publishObject read (NULL: no object)
  wmine,     \* the ETag publishObject's write left
  wkept,     \* the content it left (0 before it writes)
  wold,      \* a replace's ETags of the traces `before` names, read before its pointer write
  spc,       \* the sweep's place
  slisted,   \* the objects the sweep listed, with their times
  scut,      \* the sweep's cutoff (now - SWEEP_MIN_AGE_MS)
  sold,      \* old, unnamed objects it will stat and delete
  scur,      \* the object it is deleting
  setag      \* the ETag its stat read

vars == <<clock, meta, objects, modified, etag, ocontent, nextEtag, entries, wpc, wop, wbefore,
          wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold, spc, slisted, scut, sold, scur,
          setag>>
wvars == <<wpc, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
svars == <<spc, slisted, scut, sold, scur, setag>>
(* The store's objects, as one writer's step leaves them alone. *)
ovars == <<objects, modified, etag, ocontent, nextEtag>>

(* What a writer's step leaves alone. *)
WFrame == UNCHANGED svars
(* What a sweep step leaves alone. *)
SFrame == UNCHANGED <<clock, meta, modified, etag, ocontent, nextEtag, entries>> /\ UNCHANGED wvars

Init ==
  /\ clock = 0
  /\ meta = [status |-> "stored", traces |-> <<"h0">>, ver |-> 0]
  /\ objects = {"h0"}
  /\ modified = [h \in Hashes |-> 0]
  /\ etag = [h \in Hashes |-> 0]
  /\ ocontent = [h \in Hashes |-> 1]
  /\ nextEtag = 1
  /\ entries = {[w |-> NULL, hash |-> "h0", replace |-> FALSE]}
  /\ wpc = [w \in Writers |-> "start"]
  /\ wop \in [Writers -> Ops]
  /\ wbefore = [w \in Writers |-> NULL]
  /\ wread = [w \in Writers |-> NULL]
  /\ wnext = [w \in Writers |-> NULL]
  /\ wentry = [w \in Writers |-> FALSE]
  /\ wwrote = [w \in Writers |-> FALSE]
  /\ wseen = [w \in Writers |-> NULL]
  /\ wmine = [w \in Writers |-> NULL]
  /\ wkept = [w \in Writers |-> 0]
  /\ wold = [w \in Writers |-> [h \in Hashes |-> NULL]]
  /\ spc = "idle"
  /\ slisted = {}
  /\ scut = 0
  /\ sold = {}
  /\ scur = NULL
  /\ setag = NULL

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
  /\ IF meta.status = "redacted"
        \/ (wop[w].kind = "publish" /\ HeadOf(meta.traces) \notin wop[w].afters)
     THEN Go(w, "gaveup") /\ UNCHANGED wbefore
     ELSE wbefore' = [wbefore EXCEPT ![w] = meta] /\ Go(w, "get")
  /\ UNCHANGED <<clock, meta, entries, wop, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* publishObject: `current = store.get(key)`. *)
Get(w) ==
  /\ wpc[w] = "get"
  /\ LET h == wop[w].hash IN
       wseen' = [wseen EXCEPT ![w] = IF h \in objects THEN etag[h] ELSE NULL]
  /\ Go(w, "put")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* The write: If-None-Match for a missing object, else the object's content
   again If-Match the ETag read; either way a stamp of its own, so a new ETag.
   A 412 reads again.  A replace (`replace` mode) whose content differs from
   the object's under the same hash (timestamps and labels the hash leaves
   out) writes its own instead; either way only a publish that found no
   object created it (`created`), and only that one deletes it on giving up.
   A replace's own content may be either.  A publish's is the one content an
   upload of its hash has here: another would only make some writer's
   verification fail, which ends that call as Crash does. *)
Put(w) ==
  /\ wpc[w] = "put"
  /\ LET h == wop[w].hash
         ok == IF wseen[w] = NULL THEN h \notin objects
               ELSE h \in objects /\ etag[h] = wseen[w]
         contents == IF wop[w].kind = "replace" THEN {1, 2}
                     ELSE IF wseen[w] = NULL THEN {1}
                     ELSE {ocontent[h]}
     IN IF ok
        THEN \E c \in contents :
             /\ objects' = objects \union {h}
             /\ modified' = [modified EXCEPT ![h] = clock]
             /\ etag' = [etag EXCEPT ![h] = nextEtag]
             /\ ocontent' = [ocontent EXCEPT ![h] = c]
             /\ nextEtag' = nextEtag + 1
             /\ wmine' = [wmine EXCEPT ![w] = nextEtag]
             /\ wkept' = [wkept EXCEPT ![w] = c]
             /\ wwrote' = [wwrote EXCEPT ![w] = wseen[w] = NULL]
             /\ Go(w, "verify")
        ELSE /\ Go(w, "get")
             /\ UNCHANGED <<objects, modified, etag, ocontent, nextEtag, wmine, wwrote, wkept, wold>>
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wseen, wold>>
  /\ WFrame

(* `after = store.stat(key)`, then `matches`: the ETag is its write's, or the
   object reads back as the content it left.  Gone, or another writer's
   content there, means "verification failed": ingest throws before it
   touches the pointer.  Another writer's stamp of the same content passes. *)
Verify(w) ==
  /\ wpc[w] = "verify"
  /\ LET h == wop[w].hash IN
       Go(w, IF h \in objects /\ ocontent[h] = wkept[w] THEN "read" ELSE "failed")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* readReplaced (updateMetadataWithChange's `beforeWrite`): a replace stats the
   traces this attempt replaces just before its pointer write. *)
StatOld(w) ==
  /\ wpc[w] = "old"
  /\ wold' = [wold EXCEPT ![w] =
                [h \in Hashes |->
                   IF h \in SetOf(wread[w].traces) \ {wop[w].hash} /\ h \in objects
                   THEN etag[h] ELSE NULL]]
  /\ Go(w, "cas")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept>>
  /\ UNCHANGED ovars
  /\ WFrame

(* One attempt of updateMetadataWithChange: read the pointer and decide. *)
Read(w) ==
  /\ wpc[w] = "read"
  /\ LET d == Decide(w, meta) IN
       /\ wread' = [wread EXCEPT ![w] = meta]
       /\ IF d.throw
          THEN Go(w, IF wwrote[w] THEN "unlist_read" ELSE "gaveup") /\ UNCHANGED wnext
          ELSE IF d.next = NULL
          THEN Go(w, "done") /\ UNCHANGED wnext
          ELSE /\ wnext' = [wnext EXCEPT ![w] = d.next]
               /\ Go(w, "entry")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* appendChange: this attempt's entry, after its read. *)
WriteEntry(w) ==
  /\ wpc[w] = "entry"
  /\ entries' = entries \union {Decide(w, wread[w]).change}
  /\ wentry' = [wentry EXCEPT ![w] = TRUE]
  /\ Go(w, IF wop[w].kind = "replace" THEN "old" ELSE "cas")
  /\ UNCHANGED <<clock, meta, wop, wbefore, wread, wnext, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

Cas(w) ==
  /\ wpc[w] = "cas"
  /\ IF meta.ver = wread[w].ver
     THEN /\ meta' = [wnext[w] EXCEPT !.ver = meta.ver + 1]
          /\ Go(w, IF wop[w].kind = "replace" THEN "replaced" ELSE "done")
     ELSE Go(w, "read") /\ UNCHANGED meta
  /\ UNCHANGED <<clock, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* `deleteUnlessWrittenSince` for each trace the decided step replaced,
   If-Match the ETag StatOld read: one written since (a publish that will name
   it) is kept, and so is one StatOld did not see (left for the sweep). *)
DeleteReplaced(w) ==
  /\ wpc[w] = "replaced"
  /\ objects' = objects \
       {h \in SetOf(wread[w].traces) \ {wop[w].hash} :
          h \in objects /\ wold[w][h] # NULL /\ etag[h] = wold[w][h]}
  /\ Go(w, "done")
  /\ UNCHANGED <<clock, meta, modified, etag, ocontent, nextEtag, entries, wop, wbefore, wread,
                 wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ WFrame

(* removeTraceUnlessListed: read the pointer, then delete unless it lists it. *)
UnlistRead(w) ==
  /\ wpc[w] = "unlist_read"
  /\ Go(w, IF InSeq(wop[w].hash, meta.traces) THEN "gaveup" ELSE "unlist_delete")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* deleteUnlessWrittenSince: If-Match the ETag its own write left. *)
UnlistDelete(w) ==
  /\ wpc[w] = "unlist_delete"
  /\ LET h == wop[w].hash IN
       objects' = IF h \in objects /\ etag[h] = wmine[w] THEN objects \ {h} ELSE objects
  /\ Go(w, "gaveup")
  /\ UNCHANGED <<clock, meta, modified, etag, ocontent, nextEtag, entries, wop, wbefore, wread,
                 wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ WFrame

(* The pointer update fails (a network error, a 5xx, or out of retries):
   ingest's catch runs removeTraceUnlessListed for an object it wrote. *)
Fail(w) ==
  /\ wpc[w] \in {"read", "entry", "old", "cas"}
  /\ Go(w, IF wwrote[w] THEN "unlist_read" ELSE "failed")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
  /\ WFrame

(* The process dies anywhere in the call. *)
Crash(w) ==
  /\ wpc[w] \notin {"start", "done", "gaveup", "failed", "crashed"}
  /\ Go(w, "crashed")
  /\ UNCHANGED <<clock, meta, entries, wop, wbefore, wread, wnext, wentry, wwrote, wseen, wmine, wkept, wold>>
  /\ UNCHANGED ovars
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
  /\ UNCHANGED <<sold, scur, setag>> /\ UNCHANGED objects
  /\ SFrame

(* sweepSession: `named`, then oldAndUnnamed, then `namedNow`. *)
SweepNamed ==
  /\ spc = "named"
  /\ sold' = {o.hash : o \in {o \in slisted : o.hash \notin Named(meta) /\ o.at < scut}}
  /\ spc' = "named_now"
  /\ UNCHANGED <<slisted, scut, scur, setag>> /\ UNCHANGED objects
  /\ SFrame

SweepNamedNow ==
  /\ spc = "named_now"
  /\ sold' = sold \ Named(meta)
  /\ spc' = "next"
  /\ UNCHANGED <<slisted, scut, scur, setag>> /\ UNCHANGED objects
  /\ SFrame

(* deleteUnlessYoungNow: stat; gone or young now is skipped. *)
SweepStat ==
  /\ spc = "next"
  /\ IF sold = {}
     THEN spc' = "idle" /\ slisted' = {} /\ UNCHANGED <<sold, scur, setag>>
     ELSE \E h \in sold :
            /\ sold' = sold \ {h}
            /\ IF h \in objects /\ modified[h] < scut
               THEN spc' = "delete" /\ scur' = h /\ setag' = etag[h]
               ELSE UNCHANGED <<spc, scur, setag>>
            /\ UNCHANGED slisted
  /\ UNCHANGED scut /\ UNCHANGED objects
  /\ SFrame

(* `deleteUnlessWrittenSince(store, key, now.etag)`: holds while no one wrote
   the object since the stat. *)
SweepDelete ==
  /\ spc = "delete"
  /\ objects' = IF scur \in objects /\ etag[scur] = setag THEN objects \ {scur} ELSE objects
  /\ spc' = "next"
  /\ scur' = NULL
  /\ setag' = NULL
  /\ UNCHANGED <<slisted, scut, sold>>
  /\ SFrame

(* --- Time ------------------------------------------------------------------ *)

Between == {"get", "put", "verify", "old", "read", "entry", "cas", "unlist_read", "unlist_delete",
            "replaced"}

Tick ==
  /\ clock < MaxClock
  /\ \A w \in Writers : wpc[w] \notin Between
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, objects, modified, etag, ocontent, nextEtag, entries>> /\ UNCHANGED wvars
  /\ UNCHANGED svars

Stopped == {"done", "gaveup", "failed", "crashed"}

Finished ==
  /\ \A w \in Writers : wpc[w] \in Stopped
  /\ spc = "idle"
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Writers :
       \/ Start(w) \/ Get(w) \/ Put(w) \/ Verify(w) \/ StatOld(w)
       \/ Read(w) \/ WriteEntry(w) \/ Cas(w) \/ DeleteReplaced(w)
       \/ UnlistRead(w) \/ UnlistDelete(w) \/ Fail(w) \/ Crash(w)
  \/ SweepList \/ SweepNamed \/ SweepNamedNow \/ SweepStat \/ SweepDelete
  \/ Tick
  \/ Finished

Spec == Init /\ [][Next]_vars

(* --- Rules ------------------------------------------------------------------ *)

TypeOK ==
  /\ objects \subseteq Hashes
  /\ clock \in 0..MaxClock
  /\ ocontent \in [Hashes -> {1, 2}]
  /\ wkept \in [Writers -> 0..2]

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
