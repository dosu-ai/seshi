---------------------------- MODULE MCIndex ----------------------------
(* The bounds TLC checks Index under: three writers on a session that starts
   as one trace (h0), visible to the org.

   MCIndex.cfg      each writer asked for any of MCOps: the code as it is
                    (findings F3 and F4).
   MCIndexSlow.cfg  RestSpec with SlowPass: a pass may commit more than the lag
                    after it read a session (finding F5).
   MCIndexRest.cfg  RestSpec: no two writers send the same content, no replace
                    sends content the session holds, and at most two change
                    visibility.  That leaves out what the known findings need
                    (SKILL.md), so it must pass. *)
EXTENDS Index

(* replace h0: the log as it was before its continuations, sent as a replace. *)
MCOps ==
  { [kind |-> "vis", vis |-> "owner"],
    [kind |-> "vis", vis |-> "org"],
    [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "replace", hash |-> "h0"],
    [kind |-> "replace", hash |-> "h2"],
    [kind |-> "tombstone"] }

RestOps ==
  { [kind |-> "vis", vis |-> "owner"],
    [kind |-> "vis", vis |-> "org"],
    [kind |-> "publish", hash |-> "h1", after |-> "h0"],
    [kind |-> "publish", hash |-> "h2", after |-> "h1"],
    [kind |-> "replace", hash |-> "h3"],
    [kind |-> "tombstone"] }

MCHashes == {"h0", "h1", "h2", "h3"}

HasHash(op) == op.kind \in {"publish", "replace"}

Rest ==
  /\ \A v \in Writers : wop[v].kind = "replace" => wop[v].hash # "h0"
  /\ \A v, u \in Writers :
       v # u /\ HasHash(wop[v]) /\ HasHash(wop[u]) => wop[v].hash # wop[u].hash
  /\ Cardinality({v \in Writers : wop[v].kind = "vis"}) <= 2

RestSpec == Init /\ Rest /\ [][Next]_vars

(* Writers are interchangeable: every entry and step names its writer only to
   tell them apart. *)
MCSymmetry == Permutations(Writers)
=============================================================================
