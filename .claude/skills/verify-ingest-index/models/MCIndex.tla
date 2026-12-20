---------------------------- MODULE MCIndex ----------------------------
(* The bounds TLC checks Index under: three writers on a session that starts
   as one trace (h0), visible to the org, each asked for any one of the ops.

   MCIndex.cfg       MCOps: two replaces, one with the session's first trace
                     (the case of finding F4), against visibility changes,
                     a continuation and a tombstone.
   MCIndexChain.cfg  ChainOps: two continuations in a chain and a replace with
                     new content, against the same. *)
EXTENDS Index

(* replace h0: the log as it was before its continuations, sent as a replace. *)
MCOps ==
  { [kind |-> "vis", vis |-> "owner"],
    [kind |-> "vis", vis |-> "org"],
    [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "replace", hash |-> "h0"],
    [kind |-> "replace", hash |-> "h2"],
    [kind |-> "tombstone"] }

ChainOps ==
  { [kind |-> "vis", vis |-> "owner"],
    [kind |-> "vis", vis |-> "org"],
    [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "publish", hash |-> "h2", after |-> "h1"],
    [kind |-> "replace", hash |-> "h3"],
    [kind |-> "tombstone"] }

MCHashes == {"h0", "h1", "h2", "h3"}

(* Writers are interchangeable: every entry and step names its writer only to
   tell them apart. *)
MCSymmetry == Permutations(Writers)
=============================================================================
