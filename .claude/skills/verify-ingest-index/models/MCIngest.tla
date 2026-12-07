---------------------------- MODULE MCIngest ----------------------------
(* The bounds TLC checks Ingest under: three writers, each sending a
   continuation or a replace of a session that starts as one trace (h0), a
   clock of three ticks (an hour and a half), and the sweep.  Writers may send
   the same content at once (an upload and its retry) and step anywhere in
   the sweep, including between its stat and its delete.

   MCIngest.cfg          RestOps: must pass.
   MCIngestContinue.cfg  MCOps: also a continuation on top of a replace that
                         ends where h0 did, which finding F6 needs. *)
EXTENDS Ingest

(* h1 continues the session from the record h0 ends at.  h2 replaces it with a
   log that ends at the same record (the same events with other text, as a
   redaction leaves them), so the same continuation sent on top of h2 has the
   hash h1 again. *)
MCOps ==
  { [kind |-> "publish", hash |-> "h1", afters |-> {"h0", "h2"}],
    [kind |-> "replace", hash |-> "h2"] }

(* As MCOps, with a replace that ends elsewhere: h1 continues only h0. *)
RestOps ==
  { [kind |-> "publish", hash |-> "h1", afters |-> {"h0"}],
    [kind |-> "replace", hash |-> "h2"] }

MCHashes == {"h0", "h1", "h2"}

(* Writers are interchangeable. *)
MCSymmetry == Permutations(Writers)
=============================================================================
