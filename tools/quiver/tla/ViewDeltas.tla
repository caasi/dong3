---- MODULE ViewDeltas ----
\* A page that follows a view name of quiver, and applies each move of the name in place (#163).
\* Each commit that moves the name sends an event to the page: its id is the commit number, and it carries
\* the change from the view that the server sent last to the page (from) to the view of the move (to).
\* The page applies the change in place only when it shows "from". Otherwise it reads the whole view of
\* the name again (a load). A load is served later, and its answer comes back later, in any order.
\* A load here reads the view of the name when the server serves it. The page loads the view of the event
\* instead, and it also reads the name again when it becomes visible: both give a view that the name had,
\* with an id that is not newer than the id of that view, so this model covers them. A variant with both
\* kinds of load found no error.
\* The server checks the commits now and then (each second), so one event can carry several moves: the
\* change from the view of the last event that it sent to the view of the name. The page starts with a
\* load in flight and shows nothing, and the stream is already open. The stream can drop; on a reconnect
\* the page sends the last id that it read (Last-Event-ID), and the server goes on from that id.
\* Questions: does the page ever show a mix of two views? Does it always end on the view of the name?
\*   BaseCheck: the page applies a change only when it shows "from".
\*   EventGuard: the page skips an event whose id is not newer than the id of the view that it shows.
\*   AnswerGuard: the page applies the answer of a load only when its id is newer (ViewNames.tla).
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Views, MaxLog, BaseCheck, EventGuard, AnswerGuard

Mixed == "mixed"  \* a change applied to another view than its "from": the page shows no view of the store
None == "none"    \* the page before its first load

VARIABLES
  log,       \* the moves of the name, oldest first: the view of each move; the index is the commit number
  conn,      \* the event stream is open
  queue,     \* the events in flight to the page: [id, from, to]
  sent,      \* the server: the id of the last event that it sent to the page
  last,      \* the page: the last event id that it read
  requests,  \* the loads that the page started and the server did not read yet
  answers,   \* the loads that the server read: [id, view], in flight back to the page
  shownId,   \* the page: the id of the move of the view that it shows (-1: none yet, 0: the view at the start)
  shown      \* the page: what it shows

vars == <<log, conn, queue, sent, last, requests, answers, shownId, shown>>
V0 == CHOOSE v \in Views : TRUE
NameView == IF log = <<>> THEN V0 ELSE log[Len(log)]
ViewOf(i) == IF i = 0 THEN V0 ELSE log[i]
Event(i, f) == [id |-> i, from |-> ViewOf(f), to |-> ViewOf(i)]

Init == /\ log = <<>> /\ conn = TRUE /\ queue = <<>> /\ sent = 0 /\ last = 0
        /\ requests = 1 /\ answers = {} /\ shownId = -1 /\ shown = None

\* The agent moves the name (also an undo: a move back to an older view).
Move(v) ==
  /\ Len(log) < MaxLog /\ v # NameView
  /\ log' = Append(log, v)
  /\ UNCHANGED <<conn, queue, sent, last, requests, answers, shownId, shown>>

\* The server sends the moves after the last event that it sent, as one change.
Notify == /\ conn /\ Len(log) > sent
          /\ queue' = Append(queue, Event(Len(log), sent)) /\ sent' = Len(log)
          /\ UNCHANGED <<log, conn, last, requests, answers, shownId, shown>>

Drop == /\ conn /\ conn' = FALSE /\ queue' = <<>> /\ UNCHANGED <<log, sent, last, requests, answers, shownId, shown>>
Reconnect ==
  /\ ~conn /\ conn' = TRUE
  /\ sent' = last
  /\ UNCHANGED <<log, queue, last, requests, answers, shownId, shown>>

\* The page reads an event: it skips it, applies it in place, or starts a load.
Deliver ==
  /\ conn /\ queue # <<>>
  /\ LET e == Head(queue) IN
       /\ last' = e.id /\ queue' = Tail(queue)
       /\ IF EventGuard /\ e.id <= shownId THEN UNCHANGED <<requests, shownId, shown>>
          ELSE IF ~BaseCheck \/ shown = e.from
            THEN /\ shownId' = e.id /\ shown' = IF shown = e.from THEN e.to ELSE Mixed
                 /\ UNCHANGED requests
            ELSE requests' = requests + 1 /\ UNCHANGED <<shownId, shown>>
  /\ UNCHANGED <<log, conn, sent, answers>>

\* The server reads the head of the name for a load.
Serve == /\ requests > 0 /\ requests' = requests - 1
         /\ answers' = answers \cup {[id |-> Len(log), view |-> NameView]}
         /\ UNCHANGED <<log, conn, queue, sent, last, shownId, shown>>

\* The answer of a load comes back.
Answer(a) ==
  /\ a \in answers /\ answers' = answers \ {a}
  /\ IF ~AnswerGuard \/ a.id > shownId THEN shownId' = a.id /\ shown' = a.view ELSE UNCHANGED <<shownId, shown>>
  /\ UNCHANGED <<log, conn, queue, sent, last, requests>>

Answers == [id : 0..MaxLog, view : Views]
Next == \/ \E v \in Views : Move(v)
        \/ Notify \/ Drop \/ Reconnect \/ Deliver \/ Serve
        \/ \E a \in answers : Answer(a)

Spec == Init /\ [][Next]_vars /\ WF_vars(Notify) /\ WF_vars(Deliver) /\ WF_vars(Reconnect) /\ WF_vars(Serve)
        /\ \A a \in Answers : WF_vars(Answer(a))

\* The page always shows the view of a move that it knows (or nothing before its first load), never a mix.
ShowsAMove == shown = None \/ shown = ViewOf(shownId)
\* When nothing is in flight and the stream is open, the page shows the view of the name.
Quiet == conn /\ sent = Len(log) /\ queue = <<>> /\ requests = 0 /\ answers = {}
PageOnName == Quiet => shown = NameView
Inv == ShowsAMove /\ PageOnName

\* The page never goes back to an older move.
NoBack == [][shownId' >= shownId]_vars
DropsStop == <>[][~(conn /\ ~conn')]_vars
Settles == DropsStop => <>[]Quiet
====
