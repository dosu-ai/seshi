---------------------------- MODULE MCIngest ----------------------------
(* The bounds TLC checks Ingest under: three writers, each sending a
   continuation or a replace of a session that starts as one trace (h0), a
   clock of three ticks (an hour and a half), and the sweep.  Writers may send
   the same content at once (an upload and its retry) and step anywhere in
   the sweep, including between its stat and its delete. *)
EXTENDS Ingest

MCOps ==
  { [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "replace", hash |-> "h2"] }

MCHashes == {"h0", "h1", "h2"}

(* Writers are interchangeable. *)
MCSymmetry == Permutations(Writers)
=============================================================================
