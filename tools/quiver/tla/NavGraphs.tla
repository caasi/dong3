---- MODULE NavGraphs ----
\* quiver 0.9: a cam.go to another graph. NavPage.tla with two graphs: each graph has one name, and a place is
\* <<graph, id>>. A view id belongs to one graph, so the server can find the graph of an id that a Last-Event-ID gives.
\* The EventSource keeps the URL that it opened with: a push by an at event keeps the stream, so after a go to another
\* graph the stream URL is still in the first graph. NavPage.tla checks the rules of one graph (moves, drops, Back, the
\* hint); this model checks only what a second graph adds, and takes the rest from NavPage.tla.
\* Code: go, openPlace and streamsOf in plugins/quiver/server/quiver.mjs, placeOf in page.html.
EXTENDS Integers, Sequences

CONSTANTS Graphs, Ids, MaxMoves, MaxHuman, MaxGo, MaxDrop,
          NotifyByStream, \* TRUE: a move of the name of graph g moves the streams whose held place is in g (st.at.graph
                          \* set at a go). FALSE: the streams whose URL is in g (st.at.graph not changed at a go).
          LeiAnyGraph     \* TRUE: a Last-Event-ID of a view of another graph than the stream URL is used.
                          \* FALSE: it is ignored, as openPlace does in 0.8 (v.graph !== graph).

Places == Graphs \X Ids
VARIABLES head, hist, pos, known, pc, url, lei, chan, reg, sid, nmove, nh, ngo, ndrop, fol, gv
vars == <<head, hist, pos, known, pc, url, lei, chan, reg, sid, nmove, nh, ngo, ndrop, fol, gv>>
Url == hist[pos]
G(p) == p[1]
NoPlace == <<0, 0>>
None == [p |-> NoPlace, at |-> FALSE]
Eid(p) == [p |-> p, at |-> p[2] = head'[G(p)]]
At(kind, p) == [kind |-> kind, to |-> p, newest |-> <<G(p), head'[G(p)]>>, eid |-> Eid(p)]

Init == /\ head = [g \in Graphs |-> 1] /\ hist = <<<<1, 1>>>> /\ pos = 1 /\ known = NoPlace
        /\ pc = "wait" /\ url = <<1, 1>> /\ lei = None /\ chan = <<>> /\ reg = "none" /\ sid = NoPlace
        /\ nmove = 0 /\ nh = 0 /\ ngo = 0 /\ ndrop = 0 /\ fol = FALSE /\ gv = NoPlace

Send(e) == chan' = IF reg = "cur" /\ pc = "conn" THEN Append(chan, e) ELSE chan

UsedLei == lei.p # NoPlace /\ (LeiAnyGraph \/ G(lei.p) = G(url))
ServerOpen ==
  /\ pc = "wait" /\ pc' = "conn" /\ reg' = "cur" /\ head' = head
  /\ sid' = IF ~UsedLei THEN url ELSE IF lei.at THEN <<G(lei.p), head[G(lei.p)]>> ELSE lei.p
  /\ chan' = <<At("open", sid')>>
  /\ UNCHANGED <<hist, pos, known, url, lei, nmove, nh, ngo, ndrop, fol, gv>>

Follows(g) == IF NotifyByStream THEN G(sid) = g ELSE G(url) = g
Move(g, v) ==
  /\ nmove < MaxMoves /\ v # head[g] /\ head' = [head EXCEPT ![g] = v] /\ nmove' = nmove + 1
  /\ IF reg # "none" /\ Follows(g) /\ sid = <<g, head[g]>>
       THEN /\ sid' = <<g, v>> /\ Send(At("move", <<g, v>>))
       ELSE IF reg # "none" /\ Follows(g)
              THEN /\ sid' = sid /\ Send(At("move", sid))
              ELSE /\ sid' = sid /\ chan' = chan
  /\ UNCHANGED <<hist, pos, known, pc, url, lei, reg, nh, ngo, ndrop, fol, gv>>

Go(t) ==
  /\ ngo < MaxGo /\ reg # "none" /\ ngo' = ngo + 1
  /\ sid' = t /\ head' = head
  /\ Send(At("go", t))
  /\ UNCHANGED <<hist, pos, known, pc, url, lei, reg, nmove, nh, ndrop, fol, gv>>

Push(v) == /\ hist' = Append(SubSeq(hist, 1, pos), v) /\ pos' = pos + 1

Deliver ==
  /\ pc = "conn" /\ chan # <<>>
  /\ LET e == Head(chan) IN
       /\ chan' = Tail(chan) /\ lei' = e.eid /\ known' = e.newest
       /\ IF e.to # Url THEN Push(e.to) ELSE UNCHANGED <<hist, pos>>
       /\ fol' = IF e.kind = "go" THEN e.to = known' ELSE (fol \/ known' = e.to)
       /\ gv' = IF e.kind = "go" THEN e.to ELSE IF e.to # Url THEN NoPlace ELSE gv
  /\ UNCHANGED <<head, pc, url, reg, sid, nmove, nh, ngo, ndrop>>

Drop ==
  /\ ndrop < MaxDrop /\ ndrop' = ndrop + 1 /\ pc = "conn"
  /\ pc' = "retry" /\ chan' = <<>> /\ reg' = IF reg = "cur" THEN "old" ELSE reg
  /\ UNCHANGED <<head, hist, pos, known, url, lei, sid, nmove, nh, ngo, fol, gv>>
Notice == /\ reg = "old" /\ reg' = "none"
          /\ UNCHANGED <<head, hist, pos, known, pc, url, lei, chan, sid, nmove, nh, ngo, ndrop, fol, gv>>
Retry == /\ pc = "retry" /\ pc' = "wait"
         /\ UNCHANGED <<head, hist, pos, known, url, lei, chan, reg, sid, nmove, nh, ngo, ndrop, fol, gv>>

Reopen(u) == /\ pc' = "wait" /\ url' = u /\ lei' = None /\ chan' = <<>>
             /\ reg' = IF reg = "cur" THEN "old" ELSE reg
Human(a) == /\ nh < MaxHuman /\ nh' = nh + 1 /\ a /\ fol' = FALSE /\ gv' = NoPlace
            /\ UNCHANGED <<head, sid, nmove, ngo, ndrop>>
Traverse(i) == /\ i # pos /\ pos' = i /\ UNCHANGED <<hist, known>> /\ Reopen(hist[i])
Reload == /\ UNCHANGED <<hist, pos>> /\ known' = NoPlace /\ Reopen(Url)
Type(v) == /\ Push(v) /\ known' = NoPlace /\ Reopen(v)

Next == \/ ServerOpen \/ Deliver \/ Drop \/ Notice \/ Retry
        \/ \E g \in Graphs, v \in Ids : Move(g, v)
        \/ \E t \in Places : Go(t)
        \/ \E i \in 1..Len(hist) : Human(Traverse(i))
        \/ Human(Reload) \/ \E v \in Places : Human(Type(v))
Spec == Init /\ [][Next]_vars

Quiet == pc = "conn" /\ reg = "cur" /\ chan = <<>>
Bound == Quiet => sid = Url
HintOK == Quiet => (known # Url <=> Url[2] # head[G(Url)])
FollowHead == (Quiet /\ fol) => Url[2] = head[G(Url)]
GoStays == (Quiet /\ gv # NoPlace) => Url = gv
====
