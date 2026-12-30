---- MODULE NavPage ----
\* quiver #190. One tab shows a view name at a view id: the URL is /<name>/:<id>, and the URL is the fact.
\* The page has one event stream. Only an act of the human (Back, Forward, reload, a typed URL) closes it and opens one
\* for the new URL. The server holds the id of each stream and decides every change of it:
\*   a move of the name from a to b: a stream at a goes to b; a stream at another id stays.
\*   a write that makes b from p and moves the name to b: a stream at p goes to b; a stream at another id stays, also
\*   one at the newest id (#199: a write on the name at an older id).
\*   a go to t: the stream goes to t.
\* The store keeps each move of the name with the commit that made it, and for each id its parent and the commit that
\* made it. A move is a write from p when its commit also made the id, with the parent p (nameMoves in store.mjs).
\* The server does not see each commit when it occurs (another session writes, and the server looks one time each
\* second). When it looks, it applies the moves since the commit that the stream knows, one at a time (placeAfter).
\* The server sends one kind of event, at: the id that the page must show (to), and the newest id of the name (newest). In quiver.mjs these are the
\* place and the head of the event.
\* The page pushes /<name>/:<to> when to is not its URL id. The page has no rule of its own.
\* Each event has an SSE id: the id of the page after the event, whether that was the newest id, and the last commit
\* that the server had seen. A browser that opens the stream again after an error sends it (Last-Event-ID). The server
\* then applies the moves since that commit, as it does for an open stream, and its first event tells the page where
\* to be.
\* The page keeps one value: the newest id that it knows. It shows the hint when that is not the id of its URL.
\* Code: sendAt, openPlace, placeAfter, notify and go in plugins/quiver/server/quiver.mjs (the server), nameMoves in
\* plugins/quiver/server/store.mjs, listen and hint in page.html (the page).
\* A page with no name (/:<id>) follows the newest descendant of its id, not a name: tools/quiver/tla/NavParent.tla.
\* The model has one tab, one name and no graph: a place is one id. A commit makes at most one id, and the name is not
\* dropped. The test of the code is tools/quiver/daemon/test-streams.mjs, tools/quiver/test-ops.mjs and tools/quiver/browser/test-navigation.mjs.
EXTENDS Integers, Sequences

CONSTANTS Ids,         \* the ids that can exist, 1..N: a new id is the smallest id that does not exist
          MaxMoves,    \* the commits
          MaxFrom,     \* the commits that are a write on the name at an id that is not the newest
          MaxDet,      \* the commits that are a write on an id with no name: they make an id and move no name
          MaxHuman, MaxGo, MaxDrop,
          \* The rules of the server. TRUE in the design; a must-break configuration sets one to FALSE.
          SrvMove,     \* at a move from a to b, the server sets the id of a stream at a to b
          SrvFrom,     \* at a move that a write made from p, the server sets the id of a stream at p, and of no other
          UseMade,     \* a move is a write from the parent of its id only when the commit of the move made the id
          SrvGo,       \* at a go to t, the server sets the id of the stream to t
          UseLei,      \* a stream that opens with a Last-Event-ID is at its id, not at the id in the URL
          Replay,      \* ... after the moves since the commit of the Last-Event-ID
          Each,        \* the server applies the moves one at a time. FALSE: it reads only the newest id of the name, and
                       \* takes as its source the first parent that existed at the commit that the stream knows
          Reopens      \* an act of the human closes the stream and opens one for the new URL

VARIABLES head,           \* the newest id of the name
          nv, par, made,  \* the store: the ids 1..nv exist; the parent of each id (0: none), and the commit that made it
          log, seq,       \* the store: the moves of the name [view, c: the commit], oldest first; the last commit
          hist, pos,      \* the browser: the history of the tab (ids), and the current entry
          known,          \* the page: the newest id that it knows (0: none yet)
          pc,             \* the stream of the page: "wait" (asked, the server did not open it), "conn", "retry" (error)
          url, lei,       \* the EventSource: the id in its URL, and its Last-Event-ID [id, at, seq] (id 0: none)
          chan,           \* the events that the server sent on the current stream and the page did not read
          reg, sid, sseq, \* the server: "cur" (it has the current stream of the page), "old" (only a stream that the
                          \* page left or lost), "none"; the id that it holds for that stream; the last commit that it
                          \* had seen when it set that id
          nfrom, ndet, nh, ngo, ndrop,
          \* Ghosts: they say what the design promises. The protocol does not read them.
          want,           \* the id where the page is when each move reaches it in order, 0 when nothing is promised.
                          \* Each commit changes it, at the time of the commit: it does not read the server.
          gv              \* the target of a go that the page read and that keeps its promise, 0 when none

vars == <<head, nv, par, made, log, seq, hist, pos, known, pc, url, lei, chan, reg, sid, sseq, nfrom, ndet, nh, ngo, ndrop, want, gv>>
store == <<head, nv, par, made, log, seq, nfrom, ndet>>
Url == hist[pos]
None == [id |-> 0, at |-> FALSE, seq |-> 0]
Exist == 1..nv

\* --- the server reads the store
\* The newest id of the name at commit s.
RECURSIVE HeadFrom(_, _)
HeadFrom(i, s) == IF i = 0 THEN 1 ELSE IF log[i].c <= s THEN log[i].view ELSE HeadFrom(i - 1, s)
HeadAt(s) == HeadFrom(Len(log), s)
\* The id that a move was made from, 0 when the move is not a write (nameMoves).
From(m) == IF ~SrvFrom THEN 0 ELSE IF UseMade /\ made[m.view] # m.c THEN 0 ELSE par[m.view]
\* The id of a stream at view, which knew the newest id hd (0: it was not at the newest id) at commit s, after the
\* moves since s (placeAfter).
RECURSIVE After(_, _, _, _)
After(i, view, hd, s) ==
  IF i > Len(log) THEN view
  ELSE IF log[i].c <= s THEN After(i + 1, view, hd, s)
  ELSE LET m == log[i]
           f == From(m)
           at == IF f # 0 THEN f ELSE IF SrvMove THEN hd ELSE 0
       IN After(i + 1, IF view = at THEN m.view ELSE view, m.view, s)
\* The rule that the design does not use: one step from the newest id. It is wrong when the name moved more than one time.
RECURSIVE Older(_, _)
Older(x, s) == IF x = 0 \/ made[x] <= s THEN x ELSE Older(par[x], s)
OneStep(view, hd, s) ==
  LET f == IF made[head] <= s THEN 0 ELSE Older(par[head], s)
  IN IF head = HeadAt(s) THEN view ELSE IF view = (IF f # 0 THEN f ELSE hd) THEN head ELSE view
PlaceAfter(view, hd, s) == IF Each THEN After(1, view, hd, s) ELSE OneStep(view, hd, s)

\* Ghost: the id of a page at view after the moves since commit s, by the design. It reads no rule of the server.
RECURSIVE Ideal(_, _, _, _)
Ideal(i, view, hd, s) ==
  IF i > Len(log) THEN view
  ELSE IF log[i].c <= s THEN Ideal(i + 1, view, hd, s)
  ELSE LET m == log[i]
           at == IF made[m.view] = m.c THEN par[m.view] ELSE hd
       IN Ideal(i + 1, IF view = at THEN m.view ELSE view, m.view, s)

\* The SSE id of an event after which the server holds the id i, and the newest id is h, at commit s.
Eid(i, h, s) == [id |-> i, at |-> i = h, seq |-> s]
\* The one event. Its kind is for the ghosts only: the page does not read it.
At(kind, i) == [kind |-> kind, to |-> i, newest |-> head, eid |-> Eid(i, head, seq)]

Init == /\ head = 1 /\ nv = 1 /\ par = [i \in Ids |-> 0] /\ made = [i \in Ids |-> 0] /\ log = <<>> /\ seq = 0
        /\ hist = <<1>> /\ pos = 1 /\ known = 0
        /\ pc = "wait" /\ url = 1 /\ lei = None /\ chan = <<>> /\ reg = "none" /\ sid = 0 /\ sseq = 0
        /\ nfrom = 0 /\ ndet = 0 /\ nh = 0 /\ ngo = 0 /\ ndrop = 0
        /\ want = 0 /\ gv = 0

\* The server sends an event on the stream that it holds; the page reads it only if that is its current open stream.
Sent == reg = "cur" /\ pc = "conn"
Send(e) == chan' = IF Sent THEN Append(chan, e) ELSE chan

\* The server opens the stream that the page asked for. With a Last-Event-ID, the page is at its id after the moves
\* since its commit; with none, it is at the id of the URL. The first event says where to be.
\* Ghost: a stream with no Last-Event-ID starts the promise, at the id of the URL.
ServerOpen ==
  /\ pc = "wait" /\ pc' = "conn" /\ reg' = "cur" /\ sseq' = seq
  /\ sid' = IF lei.id = 0 \/ ~UseLei THEN url
            ELSE IF Replay THEN PlaceAfter(lei.id, IF lei.at THEN lei.id ELSE 0, lei.seq) ELSE lei.id
  /\ chan' = <<At("open", sid')>>
  /\ want' = IF lei.id = 0 THEN url ELSE want
  /\ UNCHANGED <<store, hist, pos, known, url, lei, nh, ngo, ndrop, gv>>

\* --- the commits. Each changes the store only: the server looks later (Look).
Commit(v, isNew, p, moves) ==
  /\ seq < MaxMoves /\ seq' = seq + 1
  /\ nv' = IF isNew THEN v ELSE nv
  /\ par' = IF isNew THEN [par EXCEPT ![v] = p] ELSE par
  /\ made' = IF isNew THEN [made EXCEPT ![v] = seq'] ELSE made
  /\ head' = IF moves THEN v ELSE head
  /\ log' = IF moves THEN Append(log, [view |-> v, c |-> seq']) ELSE log
  /\ UNCHANGED <<hist, pos, known, pc, url, lei, chan, reg, sid, sseq, nh, ngo, ndrop, gv>>
\* A write on the name (p = head), or on the name at an older id: it makes the id nv + 1 from p, and the name moves to it.
\* An undo is a write on the name: it makes a copy, with the newest id as its parent.
Write(p) ==
  /\ nv + 1 \in Ids /\ (p = head \/ nfrom < MaxFrom)
  /\ Commit(nv + 1, TRUE, p, TRUE)
  /\ nfrom' = (IF p = head THEN nfrom ELSE nfrom + 1)
  /\ ndet' = ndet
  /\ want' = (IF want = p THEN nv + 1 ELSE want)
\* view.name: the name moves to an id that exists.
Name(v) ==
  /\ v # head /\ Commit(v, FALSE, 0, TRUE) /\ UNCHANGED <<nfrom, ndet>>
  /\ want' = (IF want = head THEN v ELSE want)
\* A write on an id with no name: it makes the id nv + 1 from p, and no name moves.
Detached(p) ==
  /\ nv + 1 \in Ids /\ ndet < MaxDet /\ ndet' = ndet + 1 /\ nfrom' = nfrom
  /\ Commit(nv + 1, TRUE, p, FALSE) /\ want' = want

\* The server looks at the store: it applies the moves since the commit that the stream knows. It sends an event when
\* the newest id or the id of the stream changed.
Look ==
  /\ reg # "none" /\ sseq < seq /\ sseq' = seq
  /\ sid' = PlaceAfter(sid, HeadAt(sseq), sseq)
  /\ IF head # HeadAt(sseq) \/ sid' # sid THEN Send(At("at", sid')) ELSE chan' = chan
  /\ UNCHANGED <<store, hist, pos, known, pc, url, lei, reg, nh, ngo, ndrop, want, gv>>

\* cam.go: the agent sends the page to t. The answer is the number of streams that it sent the event to.
Go(t) ==
  /\ ngo < MaxGo /\ reg # "none" /\ ngo' = ngo + 1
  /\ sid' = IF SrvGo THEN t ELSE sid
  /\ sseq' = IF SrvGo THEN seq ELSE sseq
  /\ Send(At("go", t))
  /\ UNCHANGED <<store, hist, pos, known, pc, url, lei, reg, nh, ndrop, want, gv>>

Push(v) == /\ hist' = Append(SubSeq(hist, 1, pos), v) /\ pos' = pos + 1

\* The page reads an event. A push keeps the stream.
Deliver ==
  /\ pc = "conn" /\ chan # <<>>
  /\ LET e == Head(chan)
         to == e.to
         moves == to # Url IN
       /\ chan' = Tail(chan) /\ lei' = e.eid
       /\ known' = e.newest
       /\ IF moves THEN Push(to) ELSE UNCHANGED <<hist, pos>>
       \* Ghost: a go changes the promise when the page reads it. The promise is then the target of the go after the
       \* moves since the commit of the go. A go that a dropped stream loses changes no promise (a known limit).
       /\ want' = IF e.kind = "go" THEN Ideal(1, to, HeadAt(e.eid.seq), e.eid.seq) ELSE want
       \* Ghost: the promise of a go starts when the page reads it.
       /\ gv' = IF e.kind = "go" THEN to ELSE IF moves THEN 0 ELSE gv
  /\ UNCHANGED <<store, pc, url, reg, sid, sseq, nh, ngo, ndrop>>

\* The stream fails. The browser tries again by itself; the server sees the close later.
Drop ==
  /\ ndrop < MaxDrop /\ ndrop' = ndrop + 1 /\ pc = "conn"
  /\ pc' = "retry" /\ chan' = <<>> /\ reg' = IF reg = "cur" THEN "old" ELSE reg
  /\ UNCHANGED <<store, hist, pos, known, url, lei, sid, sseq, nh, ngo, want, gv>>
Notice ==
  /\ reg = "old" /\ reg' = "none"
  /\ UNCHANGED <<store, hist, pos, known, pc, url, lei, chan, sid, sseq, nh, ngo, ndrop, want, gv>>
Retry ==
  /\ pc = "retry" /\ pc' = "wait"
  /\ UNCHANGED <<store, hist, pos, known, url, lei, chan, reg, sid, sseq, nh, ngo, ndrop, want, gv>>

\* The human. Each act closes the stream and opens one for the new URL. A reload and a typed URL make a new document,
\* which knows no newest id. A click on the hint is Type(head): the bare name answers 302 to the newest id.
Reopen(u) == IF Reopens
               THEN /\ pc' = "wait" /\ url' = u /\ lei' = None /\ chan' = <<>>
                    /\ reg' = IF reg = "cur" THEN "old" ELSE reg
               ELSE UNCHANGED <<pc, url, lei, chan, reg>>
Human(a) ==
  /\ nh < MaxHuman /\ nh' = nh + 1 /\ a
  /\ want' = 0 /\ gv' = 0
  /\ UNCHANGED <<store, sid, sseq, ngo, ndrop>>
Traverse(i) == /\ i # pos /\ pos' = i /\ UNCHANGED <<hist, known>> /\ Reopen(hist[i])
Reload == /\ UNCHANGED <<hist, pos>> /\ known' = 0 /\ Reopen(Url)
Type(v) == /\ Push(v) /\ known' = 0 /\ Reopen(v)

Next == \/ ServerOpen \/ Look \/ Deliver \/ Drop \/ Notice \/ Retry
        \/ \E v \in Exist : Go(v) \/ Write(v) \/ Name(v) \/ Detached(v)
        \/ \E i \in 1..Len(hist) : Human(Traverse(i))
        \/ Human(Reload) \/ \E v \in Exist : Human(Type(v))
Spec == Init /\ [][Next]_vars

\* The page has its stream, the server has it and saw each commit, and every event is read.
Quiet == pc = "conn" /\ reg = "cur" /\ chan = <<>> /\ sseq = seq

\* The server holds the URL of the page.
Bound == Quiet => sid = Url
\* The page shows the hint exactly when it is not at the newest id.
HintOK == Quiet => (known # Url <=> Url # head)
\* The page is where the moves put it, one at a time: after drops, after a batch of commits, and after a stream that
\* opens again. A page at the newest id follows a move of the name; a page at the id that a write started from goes to
\* the new id; a page at another id stays.
Place == (Quiet /\ want # 0) => Url = want
\* After a go, the page stays at its target until it follows a move or the human acts.
GoStays == (Quiet /\ gv # 0) => Url = gv
Inv == Bound /\ HintOK /\ Place /\ GoStays
====
