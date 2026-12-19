---- MODULE NavPage ----
\* quiver #190. One tab shows a view name at a view id: the URL is /<name>/:<id>, and the URL is the fact.
\* The page has one event stream. Only an act of the human (Back, Forward, reload, a typed URL) closes it and opens one
\* for the new URL. The server holds the id of each stream and decides every change of it:
\*   a move from a to b: a stream at a goes to b; a stream at another id stays.
\*   a go to t: the stream goes to t.
\* The server sends one kind of event, at {to, newest}: the id that the page must show, and the newest id of the name.
\* The page pushes /<name>/:<to> when to is not its URL id. The page has no rule of its own.
\* Each event has an SSE id: the id of the page after the event, and whether that was the newest id. A browser that
\* opens the stream again after an error sends it (Last-Event-ID), so the server learns where the page is. A reconnect
\* replays no move: the server opens the stream at the newest id when the page was at the newest id, and its first
\* event tells the page where to be.
\* The page keeps one value: the newest id that it knows. It shows the hint when that is not the id of its URL.
\* Code: sendAt, openPlace, notify and go in plugins/quiver/server/quiver.mjs (the server), listen and hint in page.html (the page).
\* A page with no name (/:<id>) follows the newest descendant of its id, not a name: tools/quiver/tla/NavParent.tla.
\* The model has one tab, one name and no graph: a place is one id. The test of the code is tools/quiver/test-daemon.mjs and
\* tools/quiver/test-browser.mjs.
EXTENDS Integers, Sequences

CONSTANTS Ids, MaxMoves, MaxHuman, MaxGo, MaxDrop,
          \* The rules of the server. TRUE in the design; a must-break configuration sets one to FALSE.
          SrvMove,     \* at a move from a to b, the server sets the id of a stream at a to b
          SrvGo,       \* at a go to t, the server sets the id of the stream to t
          UseLei,      \* a stream that opens with a Last-Event-ID is at its id, not at the id in the URL
          LeiAt,       \* ... and at the newest id, when the page was at the newest id then
          Reopens      \* an act of the human closes the stream and opens one for the new URL

VARIABLES head,           \* the newest id of the name
          hist, pos,      \* the browser: the history of the tab (ids), and the current entry
          known,          \* the page: the newest id that it knows (0: none yet)
          pc,             \* the stream of the page: "wait" (asked, the server did not open it), "conn", "retry" (error)
          url, lei,       \* the EventSource: the id in its URL, and its Last-Event-ID [id, at] (id 0: none)
          chan,           \* the events that the server sent on the current stream and the page did not read
          reg, sid,       \* the server: "cur" (it has the current stream of the page), "old" (only a stream that the
                          \* page left or lost), "none"; and the id that it holds for that stream
          nmove, nh, ngo, ndrop,
          \* Ghosts: they say what the design promises. The protocol does not read them.
          fol,            \* the page knew that it was at the newest id, and no act of the human and no go came since
          gv              \* the target of a go that the page read and that keeps its promise, 0 when none

vars == <<head, hist, pos, known, pc, url, lei, chan, reg, sid, nmove, nh, ngo, ndrop, fol, gv>>
Url == hist[pos]
None == [id |-> 0, at |-> FALSE]
\* The SSE id of an event after which the server holds the id i, and the newest id is h.
Eid(i, h) == [id |-> i, at |-> i = h]
\* The one event. Its kind is for the ghosts only: the page does not read it.
At(kind, i, h) == [kind |-> kind, to |-> i, newest |-> h, eid |-> Eid(i, h)]

Init == /\ head = 1 /\ hist = <<1>> /\ pos = 1 /\ known = 0
        /\ pc = "wait" /\ url = 1 /\ lei = None /\ chan = <<>> /\ reg = "none" /\ sid = 0
        /\ nmove = 0 /\ nh = 0 /\ ngo = 0 /\ ndrop = 0
        /\ fol = FALSE /\ gv = 0

\* The server sends an event on the stream that it holds; the page reads it only if that is its current open stream.
Send(e) == chan' = IF reg = "cur" /\ pc = "conn" THEN Append(chan, e) ELSE chan

\* The server opens the stream that the page asked for. With a Last-Event-ID, the page is at its id, or at the newest
\* id if it was at the newest id then; with none, it is at the id of the URL. The first event says where to be.
ServerOpen ==
  /\ pc = "wait" /\ pc' = "conn" /\ reg' = "cur"
  /\ sid' = IF lei.id = 0 \/ ~UseLei THEN url ELSE IF lei.at /\ LeiAt THEN head ELSE lei.id
  /\ chan' = <<At("open", sid', head)>>
  /\ UNCHANGED <<head, hist, pos, known, url, lei, nmove, nh, ngo, ndrop, fol, gv>>

\* The name moves (a write, an undo, or view.name, which can move it back to an old id).
Move(v) ==
  /\ nmove < MaxMoves /\ v # head /\ head' = v /\ nmove' = nmove + 1
  /\ sid' = IF SrvMove /\ reg # "none" /\ sid = head THEN v ELSE sid
  /\ Send(At("move", sid', v))
  /\ UNCHANGED <<hist, pos, known, pc, url, lei, reg, nh, ngo, ndrop, fol, gv>>

\* cam.go: the agent sends the page to t. The answer is the number of streams that it sent the event to.
Go(t) ==
  /\ ngo < MaxGo /\ reg # "none" /\ ngo' = ngo + 1
  /\ sid' = IF SrvGo THEN t ELSE sid
  /\ Send(At("go", t, head))
  /\ UNCHANGED <<head, hist, pos, known, pc, url, lei, reg, nmove, nh, ndrop, fol, gv>>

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
       /\ fol' = IF e.kind = "go" THEN to = known' ELSE (fol \/ known' = to)
       \* Ghost: the promise of a go starts when the page reads it. A go that a dropped stream loses is a known limit.
       /\ gv' = IF e.kind = "go" THEN to ELSE IF moves THEN 0 ELSE gv
  /\ UNCHANGED <<head, pc, url, reg, sid, nmove, nh, ngo, ndrop>>

\* The stream fails. The browser tries again by itself; the server sees the close later.
Drop ==
  /\ ndrop < MaxDrop /\ ndrop' = ndrop + 1 /\ pc = "conn"
  /\ pc' = "retry" /\ chan' = <<>> /\ reg' = IF reg = "cur" THEN "old" ELSE reg
  /\ UNCHANGED <<head, hist, pos, known, url, lei, sid, nmove, nh, ngo, fol, gv>>
Notice ==
  /\ reg = "old" /\ reg' = "none"
  /\ UNCHANGED <<head, hist, pos, known, pc, url, lei, chan, sid, nmove, nh, ngo, ndrop, fol, gv>>
Retry ==
  /\ pc = "retry" /\ pc' = "wait"
  /\ UNCHANGED <<head, hist, pos, known, url, lei, chan, reg, sid, nmove, nh, ngo, ndrop, fol, gv>>

\* The human. Each act closes the stream and opens one for the new URL. A reload and a typed URL make a new document,
\* which knows no newest id. A click on the hint is Type(head): the bare name answers 302 to the newest id.
Reopen(u) == IF Reopens
               THEN /\ pc' = "wait" /\ url' = u /\ lei' = None /\ chan' = <<>>
                    /\ reg' = IF reg = "cur" THEN "old" ELSE reg
               ELSE UNCHANGED <<pc, url, lei, chan, reg>>
Human(a) ==
  /\ nh < MaxHuman /\ nh' = nh + 1 /\ a
  /\ fol' = FALSE /\ gv' = 0
  /\ UNCHANGED <<head, sid, nmove, ngo, ndrop>>
Traverse(i) == /\ i # pos /\ pos' = i /\ UNCHANGED <<hist, known>> /\ Reopen(hist[i])
Reload == /\ UNCHANGED <<hist, pos>> /\ known' = 0 /\ Reopen(Url)
Type(v) == /\ Push(v) /\ known' = 0 /\ Reopen(v)

Next == \/ ServerOpen \/ Deliver \/ Drop \/ Notice \/ Retry
        \/ \E v \in Ids : Move(v) \/ Go(v)
        \/ \E i \in 1..Len(hist) : Human(Traverse(i))
        \/ Human(Reload) \/ \E v \in Ids : Human(Type(v))
Spec == Init /\ [][Next]_vars

\* The page has its stream, the server has it, and every event is read.
Quiet == pc = "conn" /\ reg = "cur" /\ chan = <<>>

\* The server holds the URL of the page.
Bound == Quiet => sid = Url
\* The page shows the hint exactly when it is not at the newest id.
HintOK == Quiet => (known # Url <=> Url # head)
\* A page that followed still follows after drops and moves: only an act of the human or a go stops it.
FollowHead == (Quiet /\ fol) => Url = head
\* After a go, the page stays at its target until it follows a move or the human acts.
GoStays == (Quiet /\ gv # 0) => Url = gv
Inv == Bound /\ HintOK /\ FollowHead /\ GoStays
====
