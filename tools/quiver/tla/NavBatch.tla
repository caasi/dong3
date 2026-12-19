---- MODULE NavBatch ----
\* quiver 0.11. Two streams of pages of one view, both at view 1, at their newest view. The server notifies A after
\* each commit; B gets the commits in one batch (Notify, any time later). The page shows the place of the server
\* (NavParent.tla checks Bound and FollowHead with the browser), so a place here is the id that the server holds.
\* Each stream ends at its newest view (BatchAtNewest, StepAtNewest), but with a fork the two can end at different views
\* (NavBatchSame.cfg breaks SamePlace). A stream must go to the newest descendant: the newest child is not enough
\* (NavBatchChild.cfg breaks BatchAtNewest).
EXTENDS Integers, FiniteSets

CONSTANTS MaxV,
          Deep   \* TRUE: a stream goes to the newest descendant. FALSE: to the newest child (one step of parents)

VARIABLES par, nv, a, an, b, bn, pendB
vars == <<par, nv, a, an, b, bn, pendB>>

RECURSIVE AncOf(_, _)
AncOf(pr, y) == IF pr[y] = 0 THEN {y} ELSE {y} \cup AncOf(pr, pr[y])
Max(S) == CHOOSE m \in S : \A s \in S : s <= m
NewestIn(pr, k, x) == Max({y \in 1..k : x \in AncOf(pr, y)})
ChildIn(pr, k, x) == LET c == {y \in 1..k : pr[y] = x} IN IF c = {} THEN x ELSE Max(c)
NW(pr, k, x) == IF Deep THEN NewestIn(pr, k, x) ELSE ChildIn(pr, k, x)
Newest(x) == NewestIn(par, nv, x)

Init == /\ par = [i \in 1..MaxV |-> 0] /\ nv = 1
        /\ a = 1 /\ an = 1 /\ b = 1 /\ bn = 1 /\ pendB = FALSE

\* notify in quiver.mjs for one stream at place x that last got newest xn.
Moved(pr, k, x, xn) == IF NW(pr, k, x) # xn /\ x = xn THEN NW(pr, k, x) ELSE x

Commit(p) ==
  /\ nv < MaxV /\ p \in 0..nv
  /\ nv' = nv + 1 /\ par' = [par EXCEPT ![nv + 1] = p]
  /\ a' = Moved(par', nv', a, an) /\ an' = NW(par', nv', a')
  /\ pendB' = TRUE /\ UNCHANGED <<b, bn>>
NotifyB ==
  /\ pendB /\ pendB' = FALSE
  /\ b' = Moved(par, nv, b, bn) /\ bn' = NW(par, nv, b')
  /\ UNCHANGED <<par, nv, a, an>>

Next == \/ \E p \in 0..MaxV : Commit(p)
        \/ NotifyB
Spec == Init /\ [][Next]_vars

\* Expected to break: the shortest trace where the two pages end at different views.
SamePlace == ~pendB => a = b
\* After its batch, B is at its newest view.
BatchAtNewest == ~pendB => b = Newest(b)
\* A, notified after each commit, is at its newest view.
StepAtNewest == a = Newest(a)
====
