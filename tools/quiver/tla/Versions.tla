---- MODULE Versions ----
\* Versions, undo and page events of quiver, for two sessions and one page.
\* Question 1: if an undo takes the latest task that is not undone, does it always find the content
\*   that this task made (so the undo restores the content from before the task)? Also across sessions,
\*   and when a task wrote two graphs.
\* Question 2: if each commit number is an event id, and a page that reconnects gets every commit after
\*   its last id, does the page always end with the head content of its graph?
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Sessions, Graphs, Vals, MaxLog, PageGraph, Guard

None == "none"
Scopes == SUBSET Graphs \ {{}}

VARIABLES
  log,      \* the commits, oldest first: [kind, ses, scope, before, after, target]; the index is the version
  content,  \* the head content of each graph
  alive,    \* the sessions that run
  writer,   \* the session that may write each graph, or None
  conn,     \* the event stream of the page is open
  queue,    \* the event ids in flight to the page
  last,     \* the last event id that the page read
  shown     \* the content that the page shows

vars == <<log, content, alive, writer, conn, queue, last, shown>>

Init ==
  /\ log = <<>>
  /\ content = [g \in Graphs |-> 0]
  /\ alive = Sessions
  /\ writer = [g \in Graphs |-> None]
  /\ conn = TRUE /\ queue = <<>> /\ last = 0 /\ shown = 0

Undone == { log[i].target : i \in {j \in 1..Len(log) : log[j].kind = "undo"} }
Live(i) == log[i].kind = "do" /\ i \notin Undone
\* The latest live task that wrote graph g, or 0.
LatestOn(g) == LET c == {i \in 1..Len(log) : Live(i) /\ g \in log[i].scope}
               IN IF c = {} THEN 0 ELSE CHOOSE i \in c : \A j \in c : j <= i
\* A session may write a graph when nobody holds it, it holds it, or its holder ended.
MayWrite(s, sc) == \A g \in sc : writer[g] \in {None, s} \/ writer[g] \notin alive

Touches(i) == PageGraph \in log[i].scope
Emit == IF conn /\ Touches(Len(log)) THEN Append(queue, Len(log)) ELSE queue

Do(s, sc, v) ==
  /\ Len(log) < MaxLog /\ s \in alive /\ MayWrite(s, sc)
  /\ \E g \in sc : content[g] # v[g]
  /\ log' = Append(log, [kind |-> "do", ses |-> s, scope |-> sc,
                         before |-> [g \in sc |-> content[g]], after |-> [g \in sc |-> v[g]], target |-> 0])
  /\ content' = [g \in Graphs |-> IF g \in sc THEN v[g] ELSE content[g]]
  /\ writer' = [g \in Graphs |-> IF g \in sc THEN s ELSE writer[g]]
  /\ queue' = IF conn /\ PageGraph \in sc THEN Append(queue, Len(log) + 1) ELSE queue
  /\ UNCHANGED <<alive, conn, last, shown>>

\* g.undo(g): take back the latest live task that wrote g. With Guard, only when that task is also the
\* latest live task on each other graph that it wrote.
Undo(s, g) ==
  LET c == LatestOn(g) IN
  /\ Len(log) < MaxLog /\ s \in alive /\ c # 0
  /\ MayWrite(s, log[c].scope)
  /\ Guard => \A h \in log[c].scope : LatestOn(h) = c
  /\ log' = Append(log, [kind |-> "undo", ses |-> s, scope |-> log[c].scope,
                         before |-> [h \in log[c].scope |-> content[h]], after |-> log[c].before, target |-> c])
  /\ content' = [h \in Graphs |-> IF h \in log[c].scope THEN log[c].before[h] ELSE content[h]]
  /\ writer' = [h \in Graphs |-> IF h \in log[c].scope THEN s ELSE writer[h]]
  /\ queue' = IF conn /\ PageGraph \in log[c].scope THEN Append(queue, Len(log) + 1) ELSE queue
  /\ UNCHANGED <<alive, conn, last, shown>>

End(s) == /\ s \in alive /\ alive' = alive \ {s} /\ UNCHANGED <<log, content, writer, conn, queue, last, shown>>
Start(s) == /\ s \notin alive /\ alive' = alive \cup {s} /\ UNCHANGED <<log, content, writer, conn, queue, last, shown>>

Drop == /\ conn /\ conn' = FALSE /\ queue' = <<>> /\ UNCHANGED <<log, content, alive, writer, last, shown>>
\* The page sends its last id (Last-Event-ID); the server sends each later commit that touches the graph.
Reconnect ==
  /\ ~conn /\ conn' = TRUE
  /\ queue' = LET ids == {i \in (last + 1)..Len(log) : Touches(i)}
                  F[k \in 0..Len(log)] == IF k = 0 THEN <<>> ELSE IF k \in ids THEN Append(F[k - 1], k) ELSE F[k - 1]
              IN F[Len(log)]
  /\ UNCHANGED <<log, content, alive, writer, last, shown>>
Deliver ==
  /\ conn /\ queue # <<>>
  /\ last' = Head(queue) /\ shown' = log[Head(queue)].after[PageGraph] /\ queue' = Tail(queue)
  /\ UNCHANGED <<log, content, alive, writer, conn>>

Next ==
  \/ \E s \in Sessions, sc \in Scopes, v \in [Graphs -> Vals] : Do(s, sc, v)
  \/ \E s \in Sessions, g \in Graphs : Undo(s, g)
  \/ \E s \in Sessions : End(s) \/ Start(s)
  \/ Drop \/ Reconnect \/ Deliver

Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver) /\ WF_vars(Reconnect)

\* Q1: an undo found the content that its task made.
UndoFindsAfter == \A i \in 1..Len(log) : log[i].kind = "undo" => log[i].before = log[log[i].target].after
\* Q2: a page with an open stream and nothing in flight shows the head.
PageCaughtUp == (conn /\ queue = <<>>) => shown = content[PageGraph]
\* The page reads the ids in order.
InOrder == \A k \in 1..Len(queue) : queue[k] > last /\ (k > 1 => queue[k] > queue[k - 1])
Inv == UndoFindsAfter /\ PageCaughtUp /\ InOrder

\* Q2, liveness: a stream that drops for ever reads nothing, so assume that the drops stop.
\* Then the stream ends open with nothing in flight, so PageCaughtUp gives the head.
DropsStop == <>[][~(conn /\ ~conn')]_vars
Settles == DropsStop => <>[](conn /\ queue = <<>>)
====
