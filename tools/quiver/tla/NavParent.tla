---- MODULE NavParent ----
\* quiver 0.11, from NavPage.tla. One tab shows a page of one view, /:<id>, with no name.
\* The change: each view records its parent view, ids are integers, a child id is larger than its parent id, and the
\* chain can fork. The newest view of a page of one view is the newest descendant of its view: the largest id among
\* the descendants, or the view itself. The server holds the id of each stream:
\*   at a notification, a stream at its newest view goes to the new newest view; another stream stays.
\*   a go to t: the stream goes to t.
\* A commit and a notification are two steps: several commits can come before one notification (the watcher of
\* quiver.mjs reads PRAGMA data_version each second, and notify reads every commit since the last one it sent).
\* The rest is NavPage.tla: one event kind (to and newest of the model: the place and the head in quiver.mjs), the SSE id [id, at], Last-Event-ID, the acts of the human.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS MaxV, MaxHuman, MaxGo, MaxDrop,
          \* The rules of the server. TRUE in the design; a must-break configuration sets one to FALSE.
          SrvMove,     \* at a notification, the server sets the id of a stream at its newest view to the new newest view
          SrvGo,       \* at a go to t, the server sets the id of the stream to t
          UseLei,      \* a stream that opens with a Last-Event-ID is at its id, not at the id in the URL
          LeiAt,       \* ... and at the newest view of that id, when the page was at its newest view then
          Reopens,     \* an act of the human closes the stream and opens one for the new URL
          DescNewest   \* the newest view of an id is its newest descendant; FALSE: the largest id of the graph

Ids == 1..MaxV
VARIABLES par, nv, pend,  \* the store: the parent of each view (0: none), the number of views, a commit not notified
          hist, pos, known, pc, url, lei, chan, reg, sid,
          snew,           \* the server: the newest view in the last event of the stream (st.head)
          nh, ngo, ndrop, fol, gv

vars == <<par, nv, pend, hist, pos, known, pc, url, lei, chan, reg, sid, snew, nh, ngo, ndrop, fol, gv>>
Url == hist[pos]
None == [id |-> 0, at |-> FALSE]

\* The ancestors of y, y included. A parent id is smaller than its child id, so the recursion ends.
RECURSIVE AncOf(_, _)
AncOf(pr, y) == IF pr[y] = 0 THEN {y} ELSE {y} \cup AncOf(pr, pr[y])
Max(S) == CHOOSE m \in S : \A s \in S : s <= m
\* The newest descendant of x: the property that the design promises.
Newest(x) == Max({y \in 1..nv : x \in AncOf(par, y)})
\* The newest view that the server computes.
NW(x) == IF DescNewest THEN Newest(x) ELSE nv

Eid(i) == [id |-> i, at |-> i = NW(i)]
At(kind, i) == [kind |-> kind, to |-> i, newest |-> NW(i), eid |-> Eid(i)]

Init == /\ par = [i \in Ids |-> 0] /\ nv = 1 /\ pend = FALSE
        /\ hist = <<1>> /\ pos = 1 /\ known = 0
        /\ pc = "wait" /\ url = 1 /\ lei = None /\ chan = <<>> /\ reg = "none" /\ sid = 0 /\ snew = 0
        /\ nh = 0 /\ ngo = 0 /\ ndrop = 0
        /\ fol = FALSE /\ gv = 0

Send(e) == chan' = IF reg = "cur" /\ pc = "conn" THEN Append(chan, e) ELSE chan

\* openPlace and sendAt in quiver.mjs.
ServerOpen ==
  /\ pc = "wait" /\ pc' = "conn" /\ reg' = "cur"
  /\ sid' = IF lei.id = 0 \/ ~UseLei THEN url ELSE IF lei.at /\ LeiAt THEN NW(lei.id) ELSE lei.id
  /\ snew' = NW(sid')
  /\ chan' = <<At("open", sid')>>
  /\ UNCHANGED <<par, nv, pend, hist, pos, known, url, lei, nh, ngo, ndrop, fol, gv>>

\* A commit makes view nv + 1 with parent p: a write on a ref (p: the view of the ref), an undo copy (p: the head that
\* it replaces, or the view at which the name was dropped), or view.make (p = 0).
Commit(p) ==
  /\ nv < MaxV /\ p \in 0..nv
  /\ nv' = nv + 1 /\ par' = [par EXCEPT ![nv + 1] = p] /\ pend' = TRUE
  /\ UNCHANGED <<hist, pos, known, pc, url, lei, chan, reg, sid, snew, nh, ngo, ndrop, fol, gv>>

\* notify in quiver.mjs: head = newestAt(st.at, seq); skip when head is the same as st.head; a stream at the newest view
\* of st.head goes to the newest view of head; then sendAt.
Notify ==
  /\ pend /\ pend' = FALSE
  /\ IF reg = "none" \/ NW(sid) = snew
       THEN UNCHANGED <<sid, snew, chan>>
       ELSE /\ sid' = IF SrvMove /\ sid = snew THEN NW(sid) ELSE sid
            /\ snew' = NW(sid')
            /\ Send(At("move", sid'))
  /\ UNCHANGED <<par, nv, hist, pos, known, pc, url, lei, reg, nh, ngo, ndrop, fol, gv>>

Go(t) ==
  /\ ngo < MaxGo /\ reg # "none" /\ t \in 1..nv /\ ngo' = ngo + 1
  /\ sid' = IF SrvGo THEN t ELSE sid
  /\ snew' = NW(sid')
  /\ Send(At("go", t))
  /\ UNCHANGED <<par, nv, pend, hist, pos, known, pc, url, lei, reg, nh, ndrop, fol, gv>>

Push(v) == /\ hist' = Append(SubSeq(hist, 1, pos), v) /\ pos' = pos + 1

Deliver ==
  /\ pc = "conn" /\ chan # <<>>
  /\ LET e == Head(chan)
         to == e.to
         moves == to # Url IN
       /\ chan' = Tail(chan) /\ lei' = e.eid
       /\ known' = e.newest
       /\ IF moves THEN Push(to) ELSE UNCHANGED <<hist, pos>>
       /\ fol' = IF e.kind = "go" THEN to = known' ELSE (fol \/ known' = to)
       /\ gv' = IF e.kind = "go" THEN to ELSE IF moves THEN 0 ELSE gv
  /\ UNCHANGED <<par, nv, pend, pc, url, reg, sid, snew, nh, ngo, ndrop>>

Drop ==
  /\ ndrop < MaxDrop /\ ndrop' = ndrop + 1 /\ pc = "conn"
  /\ pc' = "retry" /\ chan' = <<>> /\ reg' = IF reg = "cur" THEN "old" ELSE reg
  /\ UNCHANGED <<par, nv, pend, hist, pos, known, url, lei, sid, snew, nh, ngo, fol, gv>>
Notice ==
  /\ reg = "old" /\ reg' = "none"
  /\ UNCHANGED <<par, nv, pend, hist, pos, known, pc, url, lei, chan, sid, snew, nh, ngo, ndrop, fol, gv>>
Retry ==
  /\ pc = "retry" /\ pc' = "wait"
  /\ UNCHANGED <<par, nv, pend, hist, pos, known, url, lei, chan, reg, sid, snew, nh, ngo, ndrop, fol, gv>>

\* A click on the hint is Type(newest): the hint links to /:<newest>.
Reopen(u) == IF Reopens
               THEN /\ pc' = "wait" /\ url' = u /\ lei' = None /\ chan' = <<>>
                    /\ reg' = IF reg = "cur" THEN "old" ELSE reg
               ELSE UNCHANGED <<pc, url, lei, chan, reg>>
Human(a) ==
  /\ nh < MaxHuman /\ nh' = nh + 1 /\ a
  /\ fol' = FALSE /\ gv' = 0
  /\ UNCHANGED <<par, nv, pend, sid, snew, ngo, ndrop>>
Traverse(i) == /\ i # pos /\ pos' = i /\ UNCHANGED <<hist, known>> /\ Reopen(hist[i])
Reload == /\ UNCHANGED <<hist, pos>> /\ known' = 0 /\ Reopen(Url)
Type(v) == /\ Push(v) /\ known' = 0 /\ Reopen(v)

Next == \/ ServerOpen \/ Deliver \/ Drop \/ Notice \/ Retry \/ Notify
        \/ \E p \in 0..MaxV : Commit(p)
        \/ \E v \in Ids : Go(v)
        \/ \E i \in 1..Len(hist) : Human(Traverse(i))
        \/ Human(Reload) \/ \E v \in Ids : v <= nv /\ Human(Type(v))
Spec == Init /\ [][Next]_vars

\* Every commit is notified, the page has its stream, the server has it, and every event is read.
Quiet == ~pend /\ pc = "conn" /\ reg = "cur" /\ chan = <<>>

Bound == Quiet => sid = Url
\* (a) The page shows the hint exactly when its URL id is not the newest descendant of that id.
HintOK == Quiet => (known # Url <=> Url # Newest(Url))
\* (b) A page that knew it was at its newest view is at its newest view after each notification.
FollowHead == (Quiet /\ fol) => Url = Newest(Url)
GoStays == (Quiet /\ gv # 0) => Url = gv
====
