---- MODULE Ask ----
\* A request of the server to one page, and its answer (cam.snapshot and cam.render, #193, #230: the two ops use this one
\* protocol). They differ in what the page draws, and in the pages that get the request: cam.snapshot asks only the
\* streams of the one web session that the code names, and cam.render asks each page of the place that is at the view.
\* Question: does each request get one result, and is an "ok" result always the answer to that request? The page can
\* answer late, the stream can close and open again, and a request or an answer can be lost.
\* The model has one page and no picture: an answer is the id of the request that it answers. The server takes
\* the first answer of the pages that it asks: the answer of a second page is a late answer here (Receive with
\* wait = 0). The place of a page is in NavPage.tla.
EXTENDS Naturals

CONSTANTS MaxReq,   \* the requests of the run
          CheckId,  \* the server takes an answer only for the request that waits (the rule of quiver.mjs)
          HasLimit  \* a request that waits ends at its time limit (the rule of quiver.mjs)

Ids == 1..MaxReq

VARIABLES
  n,        \* the requests made so far
  wait,     \* the request that waits for its answer, or 0: a session runs one op at a time
  res,      \* the result of each request: "none", "ok", "timeout", "closed" or "noPage"
  got,      \* for an "ok" result: the request that the answer was for
  toPage,   \* the requests on their way to the page
  toSrv,    \* the answers on their way to the server
  up        \* the event stream of the page is open

vars == <<n, wait, res, got, toPage, toSrv, up>>

Init == n = 0 /\ wait = 0 /\ res = [i \in Ids |-> "none"] /\ got = [i \in Ids |-> 0]
        /\ toPage = {} /\ toSrv = {} /\ up = TRUE

\* The op starts. With no open stream it ends at once.
Ask == /\ wait = 0 /\ n < MaxReq /\ n' = n + 1
       /\ IF up THEN wait' = n + 1 /\ toPage' = toPage \cup {n + 1} /\ res' = res
                ELSE wait' = 0 /\ toPage' = toPage /\ res' = [res EXCEPT ![n + 1] = "noPage"]
       /\ UNCHANGED <<got, toSrv, up>>

\* The page draws and posts its answer, also after its stream closed and after the time limit.
Answer(i) == i \in toPage /\ toPage' = toPage \ {i} /\ toSrv' = toSrv \cup {i} /\ UNCHANGED <<n, wait, res, got, up>>
\* The tab closed before it read the request, or the POST failed.
LoseReq(i) == i \in toPage /\ toPage' = toPage \ {i} /\ UNCHANGED <<n, wait, res, got, toSrv, up>>
LoseAns(i) == i \in toSrv /\ toSrv' = toSrv \ {i} /\ UNCHANGED <<n, wait, res, got, toPage, up>>

\* The answer for request i arrives. Without CheckId, the server gives it to the request that waits.
Receive(i) == /\ i \in toSrv /\ toSrv' = toSrv \ {i}
              /\ IF wait # 0 /\ (i = wait \/ ~CheckId)
                 THEN res' = [res EXCEPT ![wait] = "ok"] /\ got' = [got EXCEPT ![wait] = i] /\ wait' = 0
                 ELSE UNCHANGED <<res, got, wait>>
              /\ UNCHANGED <<n, toPage, up>>

Limit == HasLimit /\ wait # 0 /\ res' = [res EXCEPT ![wait] = "timeout"] /\ wait' = 0 /\ UNCHANGED <<n, got, toPage, toSrv, up>>
\* The stream closes: a request that waits ends at once. The browser opens the stream again.
Close == /\ up /\ up' = FALSE
         /\ IF wait # 0 THEN res' = [res EXCEPT ![wait] = "closed"] /\ wait' = 0 ELSE UNCHANGED <<res, wait>>
         /\ UNCHANGED <<n, got, toPage, toSrv>>
Open == ~up /\ up' = TRUE /\ UNCHANGED <<n, wait, res, got, toPage, toSrv>>

Next == Ask \/ Limit \/ Close \/ Open \/ \E i \in Ids : Answer(i) \/ LoseReq(i) \/ LoseAns(i) \/ Receive(i)
Spec == Init /\ [][Next]_vars /\ WF_vars(Limit)

\* An "ok" result is the answer to its own request.
Match == \A i \in Ids : res[i] = "ok" => got[i] = i
\* A request that has a result does not wait, and a request that waits has no result.
OneResult == \A i \in Ids : (i <= n /\ i # wait) <=> res[i] # "none"
\* Each request gets a result.
Ends == \A i \in Ids : [](i <= n => <>(res[i] # "none"))
====
