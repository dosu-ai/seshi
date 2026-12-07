---------------------------- MODULE MCIngest ----------------------------
(* The bounds TLC checks Ingest under: three writers, each sending a
   continuation or a replace of a session that starts as one trace (h0), a
   clock of three ticks (an hour and a half), and the sweep.

   MCIngest.cfg          the code as it is: writers may send the same content
                         at once, and step anywhere in the sweep.
   MCIngestParallel.cfg  finding F2 alone: the same content at once, no writer
                         step between the sweep's stat and delete.
   MCIngestSweep.cfg     finding F1 alone: the same content only as a retry
                         once the earlier call stopped.
   MCIngestRest.cfg      neither: retries only, and no writer step between the
                         sweep's stat and delete.  That leaves out what the
                         known findings need (SKILL.md), so it must pass. *)
EXTENDS Ingest

MCOps ==
  { [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "replace", hash |-> "h2"] }

MCHashes == {"h0", "h1", "h2"}

(* Writers are interchangeable. *)
MCSymmetry == Permutations(Writers)
=============================================================================
