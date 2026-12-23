---- MODULE Versions ----
\* Versions and undo of quiver, for two sessions.
\* Question 1: if an undo takes the latest task that is not undone, does it always find the content
\*   that this task made (so the undo restores the content from before the task)? Also across sessions,
\*   and when a task wrote two graphs.
\* The page of #190 and its stream are in NavPage.tla.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Sessions, Graphs, Vals, MaxLog, Guard

None == "none"
Scopes == (SUBSET Graphs) \ {{}}

VARIABLES
  log,      \* the commits, oldest first: [kind, ses, scope, before, after, target]; the index is the version
  content,  \* the head content of each graph
  alive,    \* the sessions that run
  writer    \* the session that may write each graph, or None

vars == <<log, content, alive, writer>>

Init ==
  /\ log = <<>>
  /\ content = [g \in Graphs |-> 0]
  /\ alive = Sessions
  /\ writer = [g \in Graphs |-> None]

Undone == { log[i].target : i \in {j \in 1..Len(log) : log[j].kind = "undo"} }
Live(i) == log[i].kind = "do" /\ i \notin Undone
\* The latest live task that wrote graph g, or 0.
LatestOn(g) == LET c == {i \in 1..Len(log) : Live(i) /\ g \in log[i].scope}
               IN IF c = {} THEN 0 ELSE CHOOSE i \in c : \A j \in c : j <= i
\* A session may write a graph when nobody holds it, it holds it, or its holder ended.
MayWrite(s, sc) == \A g \in sc : writer[g] \in {None, s} \/ writer[g] \notin alive

Do(s, sc, v) ==
  /\ Len(log) < MaxLog /\ s \in alive /\ MayWrite(s, sc)
  /\ \E g \in sc : content[g] # v[g]
  /\ log' = Append(log, [kind |-> "do", ses |-> s, scope |-> sc,
                         before |-> [g \in sc |-> content[g]], after |-> [g \in sc |-> v[g]], target |-> 0])
  /\ content' = [g \in Graphs |-> IF g \in sc THEN v[g] ELSE content[g]]
  /\ writer' = [g \in Graphs |-> IF g \in sc THEN s ELSE writer[g]]
  /\ UNCHANGED alive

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
  /\ UNCHANGED alive

End(s) == /\ s \in alive /\ alive' = alive \ {s} /\ UNCHANGED <<log, content, writer>>
Start(s) == /\ s \notin alive /\ alive' = alive \cup {s} /\ UNCHANGED <<log, content, writer>>


Next ==
  \/ \E s \in Sessions, sc \in Scopes, v \in [Graphs -> Vals] : Do(s, sc, v)
  \/ \E s \in Sessions, g \in Graphs : Undo(s, g)
  \/ \E s \in Sessions : End(s) \/ Start(s)

Spec == Init /\ [][Next]_vars

\* Q1: an undo found the content that its task made.
UndoFindsAfter == \A i \in 1..Len(log) : log[i].kind = "undo" => log[i].before = log[log[i].target].after
Inv == UndoFindsAfter
====
