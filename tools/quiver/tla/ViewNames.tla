---- MODULE ViewNames ----
\* A page that follows a view name of quiver.
\* The agent moves the name (a commit) or undoes a move (a commit that moves it back). Each commit
\* that touches the name sends an event: its id is the commit number, and it carries the view id.
\* The page loads the view of each event. The loads run at the same time, and their answers can come
\* back in any order. The stream can drop; on a reconnect the page sends its last id, and the server
\* sends only the newest move after it.
\* Question: does the page always end on the view that the name points to?
\* With Guard, the page applies an answer only when its event id is newer than the id it shows.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Views, MaxLog, Guard

VARIABLES
  log,      \* the moves of the name, oldest first: the view of each move; the index is the commit number
  conn,     \* the event stream is open
  queue,    \* the event ids in flight to the page
  last,     \* the last event id that the page read
  loading,  \* the loads in flight: a set of event ids
  shownId,  \* the event id of the view that the page shows (0: the view at the start)
  shown     \* the view that the page shows

vars == <<log, conn, queue, last, loading, shownId, shown>>
V0 == CHOOSE v \in Views : TRUE
NameView == IF log = <<>> THEN V0 ELSE log[Len(log)]
ViewOf(i) == IF i = 0 THEN V0 ELSE log[i]

Init == /\ log = <<>> /\ conn = TRUE /\ queue = <<>> /\ last = 0
        /\ loading = {} /\ shownId = 0 /\ shown = V0

\* The agent moves the name to a view (also an undo: a move back to an older view).
Move(v) ==
  /\ Len(log) < MaxLog /\ v # NameView
  /\ log' = Append(log, v)
  /\ queue' = IF conn THEN Append(queue, Len(log) + 1) ELSE queue
  /\ UNCHANGED <<conn, last, loading, shownId, shown>>

Drop == /\ conn /\ conn' = FALSE /\ queue' = <<>> /\ UNCHANGED <<log, last, loading, shownId, shown>>
\* The server sends only the newest move after the last id of the page.
Reconnect ==
  /\ ~conn /\ conn' = TRUE
  /\ queue' = IF Len(log) > last THEN <<Len(log)>> ELSE <<>>
  /\ UNCHANGED <<log, last, loading, shownId, shown>>
\* The page reads an event and starts to load its view.
Deliver ==
  /\ conn /\ queue # <<>>
  /\ last' = Head(queue) /\ loading' = loading \cup {Head(queue)} /\ queue' = Tail(queue)
  /\ UNCHANGED <<log, conn, shownId, shown>>
\* The answer of one load comes back, in any order.
Answer(i) ==
  /\ i \in loading /\ loading' = loading \ {i}
  /\ IF ~Guard \/ i > shownId THEN shownId' = i /\ shown' = ViewOf(i) ELSE UNCHANGED <<shownId, shown>>
  /\ UNCHANGED <<log, conn, queue, last>>

Next == \/ \E v \in Views : Move(v)
        \/ Drop \/ Reconnect \/ Deliver
        \/ \E i \in loading : Answer(i)

Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver) /\ WF_vars(Reconnect) /\ \A i \in 1..MaxLog : WF_vars(Answer(i))

\* When nothing is in flight and the stream is open, the page shows the view of the name.
PageOnName == (conn /\ queue = <<>> /\ loading = {}) => shown = NameView
InOrder == \A k \in 1..Len(queue) : queue[k] > last /\ (k > 1 => queue[k] > queue[k - 1])
Inv == PageOnName /\ InOrder

DropsStop == <>[][~(conn /\ ~conn')]_vars
Settles == DropsStop => <>[](conn /\ queue = <<>> /\ loading = {})
====
