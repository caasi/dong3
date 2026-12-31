---- MODULE Select ----
\* The selection of a web session (#158). A web session is one browser tab. The server holds one value for each web
\* session and graph, in memory, and it is the one place of truth. The rules are those of quiver.mjs, with the same
\* numbers:
\*   R1 the value of a web session is its own. Only its page (R2) and cam.select (R6) set it.
\*   R2 the server takes a POST of a page only when that web session has a stream at the view of the POST, and it keeps
\*      the ids that the view has.
\*   R3 when a stream of a web session opens or moves, the server cuts the value to the view and keeps the cut value.
\*   R4 the server sends the value to the stream after each change (Echo for a POST) and after each open and move.
\*   R5 a page shows a click at once, but each selection event replaces what it shows.
\*   R6 cam.select sets the value of the web session that it names, when that web session has a stream at the place, cut
\*      to its view. It also sets the value when the web session is away from the place: no stream, a kept value that is
\*      not empty, and the place as the view of its last stream. That value is cut to that view. The page gets it when
\*      its stream opens again (R3, R4).
\* The model does not have the time that a kept value stays after the last stream closed.
\* The model takes as given: the events of one stream arrive in order (SSE), a web session has at most one stream, and
\* one graph (the values of two graphs do not meet). A POST can pass another: then the earlier click can be the result,
\* which is a known limit. A copied tab (two pages with one web session) is not in the model: a known limit too.
\* The model leaves out two things that the page does: after a POST that is refused or fails, the page returns to the
\* last value of its stream (the second part of R5 in quiver.mjs); and the page takes no click while the drawing is not
\* the view of its URL, or when that view did not load.
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Pages,       \* one page for each web session
          MaxActs,     \* the clicks and the sets of the agent
          MaxMoves,    \* the moves of a stream by the server, the Backs of a page and the lost connections
          Echo,        \* a POST that the server takes gets an event (R4)
          CheckView,   \* a POST for a view that the stream is not at is refused (R2)
          Cut,         \* an open or a move cuts the value (R3)
           CutAway      \* cam.select cuts the value of a web session that is away (R6)

\* last: the view of the last stream of a web session, which the server keeps with the value.
VARIABLES val, srvView, last, pgView, pgSel, msgs, evts, acts, moves
vars == <<val, srvView, last, pgView, pgSel, msgs, evts, acts, moves>>

\* View 2 does not have the id b.
Views == 1..2
Has(v) == IF v = 2 THEN {"a"} ELSE {"a", "b"}
NoStream == 0

At(v) == [kind |-> "at", view |-> v, sel |-> {}]
Sel(v, s) == [kind |-> "sel", view |-> v, sel |-> s]

Init == /\ val = [p \in Pages |-> {}]
        /\ srvView = [p \in Pages |-> 1] /\ last = [p \in Pages |-> 1] /\ pgView = [p \in Pages |-> 1]
        /\ pgSel = [p \in Pages |-> {}]
        /\ msgs = {} /\ evts = [p \in Pages |-> <<>>] /\ acts = 0 /\ moves = 0

\* The user changes the selection on the page. The page shows it at once and POSTs it to the view of its URL (R5).
Click(p, s) ==
  /\ acts < MaxActs
  /\ pgSel' = [pgSel EXCEPT ![p] = s]
  /\ msgs' = msgs \cup {[from |-> p, view |-> pgView[p], sel |-> s, at |-> acts]}
  /\ acts' = acts + 1
  /\ UNCHANGED <<val, srvView, last, pgView, evts, moves>>

\* R2. A POST that the server refuses gets no event.
Deliver(m) ==
  LET p == m.from
      kept == m.sel \cap Has(m.view)
      take == srvView[p] # NoStream /\ (CheckView => srvView[p] = m.view)
  IN /\ msgs' = msgs \ {m}
     /\ val' = IF take THEN [val EXCEPT ![p] = kept] ELSE val
     /\ evts' = IF take /\ Echo THEN [evts EXCEPT ![p] = Append(@, Sel(srvView[p], kept))] ELSE evts
     /\ UNCHANGED <<srvView, last, pgView, pgSel, acts, moves>>

Away(p) == srvView[p] = NoStream /\ val[p] # {}

\* cam.select (R6).
Agent(p, w, s) ==
  LET open == srvView[p] = w
      away == Away(p) /\ last[p] = w
  IN /\ acts < MaxActs
     /\ open \/ away
     /\ val' = [val EXCEPT ![p] = IF open \/ CutAway THEN s \cap Has(w) ELSE s]
     /\ evts' = IF open THEN [evts EXCEPT ![p] = Append(@, Sel(w, s \cap Has(w)))] ELSE evts
     /\ acts' = acts + 1
     /\ UNCHANGED <<srvView, last, pgView, pgSel, msgs, moves>>

Kept(p, v) == IF Cut THEN val[p] \cap Has(v) ELSE val[p]

\* An agent write or a cam.go moves a stream to another view (R3, R4).
Move(p, v) ==
  /\ moves < MaxMoves /\ srvView[p] \notin {NoStream, v}
  /\ srvView' = [srvView EXCEPT ![p] = v]
  /\ last' = [last EXCEPT ![p] = v]
  /\ val' = [val EXCEPT ![p] = Kept(p, v)]
  /\ evts' = [evts EXCEPT ![p] = @ \o <<At(v), Sel(v, Kept(p, v))>>]
  /\ moves' = moves + 1
  /\ UNCHANGED <<pgView, pgSel, msgs, acts>>

\* The stream of a page ends with its events: the user presses Back or Forward (v is another view), or the
\* connection is lost (v is the view of the page).
Leave(p, v) ==
  /\ moves < MaxMoves /\ (pgView[p] # v \/ srvView[p] # NoStream)
  /\ pgView' = [pgView EXCEPT ![p] = v]
  /\ srvView' = [srvView EXCEPT ![p] = NoStream]
  /\ evts' = [evts EXCEPT ![p] = <<>>]
  /\ moves' = moves + 1
  /\ UNCHANGED <<val, last, pgSel, msgs, acts>>

\* The new stream of a page opens at the view of its URL (R3, R4).
Open(p) ==
  /\ srvView[p] = NoStream
  /\ srvView' = [srvView EXCEPT ![p] = pgView[p]]
  /\ last' = [last EXCEPT ![p] = pgView[p]]
  /\ val' = [val EXCEPT ![p] = Kept(p, pgView[p])]
  /\ evts' = [evts EXCEPT ![p] = <<At(pgView[p]), Sel(pgView[p], Kept(p, pgView[p]))>>]
  /\ UNCHANGED <<pgView, pgSel, msgs, acts, moves>>

\* The page takes the next event of its stream (R5).
Recv(p) ==
  /\ evts[p] # <<>>
  /\ LET e == Head(evts[p]) IN
     IF e.kind = "at"
       THEN pgView' = [pgView EXCEPT ![p] = e.view] /\ UNCHANGED pgSel
       ELSE pgSel' = [pgSel EXCEPT ![p] = e.sel] /\ UNCHANGED pgView
  /\ evts' = [evts EXCEPT ![p] = Tail(@)]
  /\ UNCHANGED <<val, srvView, last, msgs, acts, moves>>

Next == \/ \E p \in Pages : \E s \in SUBSET Has(pgView[p]) : Click(p, s)
        \/ \E p \in Pages : \E w \in Views : \E s \in SUBSET Has(1) : Agent(p, w, s)
        \/ \E m \in msgs : Deliver(m)
        \/ \E p \in Pages : \E v \in Views : Move(p, v) \/ Leave(p, v)
        \/ \E p \in Pages : Open(p) \/ Recv(p)

Spec == Init /\ [][Next]_vars

\* The value of a web session, and each selection on its way to a page, has only items of the view of the stream. The
\* value of a web session that is away has only items of the view of its last stream.
Sound == \A p \in Pages :
           /\ srvView[p] # NoStream => val[p] \subseteq Has(srvView[p])
           /\ srvView[p] = NoStream => val[p] \subseteq Has(last[p])
           /\ \A i \in 1..Len(evts[p]) : evts[p][i].sel \subseteq Has(evts[p][i].view)
Quiet == msgs = {} /\ \A p \in Pages : srvView[p] # NoStream /\ evts[p] = <<>>
\* At rest, each page shows the value of its web session.
Agree == Quiet => \A p \in Pages : pgView[p] = srvView[p] /\ pgSel[p] = val[p]
\* A POST sets no value of another web session (R1).
Own == [][\A m \in msgs : m \notin msgs' => \A q \in Pages : q # m.from => val'[q] = val[q]]_vars
\* No step sets the values of two web sessions (R1): cam.select sets only the one that it names.
One == [][\A p, q \in Pages : val'[p] # val[p] /\ val'[q] # val[q] => p = q]_vars
====
