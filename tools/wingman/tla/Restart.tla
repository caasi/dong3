---- MODULE Restart ----
\* The restart watcher of one backend of the wingman daemon (plugins/wingman/server/daemon.mjs: watch(),
\* restart(), the 1 s scan, ensureNow(), reload()) after a reload that started a backend which cannot bind its
\* port (#146). A reload apply with no change can come once more, at any time, and Regs session registers can come.
\* These parts of the code are modelled:
\*   watch()     makes a new watched object. It shares the restarts array of the object that it replaces,
\*               or gets a new empty array when no object is watched.
\*   the scan    calls restart(w) for the watched object w when its process group is gone. restart() puts
\*               a new copy of the array in w.restarts, then gives up (at MaxRestarts) or sets a timer.
\*   the timer   waits while a reload runs (rule 14), then calls counted(name, w).
\*   ensureNow() awaits answers(url), then, in one synchronous step, adopts a process with the same command
\*               line, or spawns one, and watches it.
\*   a register  ensure(): the wait of rule 14, then counted() without an owner. Nothing orders it against
\*               the ensure of a timer.
\*   reload()    waits until no ensure is in flight (rule 13), then calls counted(), which does not wait.
\* Guard selects where the timer checks that w is still watched[name], and where it pushes to w.restarts:
\*   "off"    no check; the push when the timer fires, before the wait of rule 14 (daemon.mjs version 8);
\*   "fire"   a check and the push when the timer fires, before the wait of rule 14;
\*   "start"  the check and the push after the wait of rule 14, before the await of answers() (version 9);
\*   "late"   the check after the await of answers(), in the same step as the adopt or the spawn, and the
\*            push only when the timer spawns: an adopt and an answering URL are not counted (rule 15, version 10);
\*   "adopt"  as "late", but the push also comes with an adopt and with an answering URL (the code before 23da2a1).
\*            A negative control for Counted.
\* Hands processes can be started by a person, with the command line of the backend. A timer adopts such a process.
\* Restart.cfg sets "late". test-restart-model.sh also checks that "off", "fire" and "start" break
\* NoStaleStart and Limit (with "start", a register can replace w during the await of answers()), and that
\* "adopt" breaks Counted.
\* Out of scope: two registers at the same time, the 5-minute window (all restarts are in it), the exit,
\* a program that is not ours on the port, and the line after the timer's ensure that deletes watched[name]
\* (with only processes of the backend's command line, the ensure always watches).
EXTENDS Naturals, Sequences
CONSTANTS Guard, MaxRestarts, MaxObjs, Regs, Hands

VARIABLES pg,       \* object -> the process group it watches (objects are 1..Len(pg))
          arr,      \* object -> the id of its restarts array
          cnt,      \* array id -> the number of pushes in it
          pending,  \* object -> restart() set its timer
          tst,      \* object -> its timer: "none", "wait", "hold", "probe", "resume", "done"
          tup,      \* object -> what answers(url) gave to the ensure of its timer
          watched,  \* the watched object, or 0
          nproc, cur, curOk,  \* processes 1..nproc; cur is the one that runs (0: none); curOk: it has the port
          held,     \* the port is still held (TIME_WAIT): a new process cannot bind it
          phase, rup,         \* the reload apply, and what answers(url) gave to its ensure
          rst, rgup, regsLeft, \* the register in flight ("idle", "probe", "resume"), what answers(url) gave it, registers left
          handsLeft,          \* the processes that a person can still start
          tspawns, budget, stale, \* ghost: the timer spawns, the spawns the limit permits, a stale timer spawned
          tpushes             \* ghost: the pushes by the timers
vars == <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, phase, rup, rst, rgup, regsLeft, handsLeft, tspawns, budget, stale, tpushes>>

\* The state after the first reload: it watches object 1, whose process 1 cannot bind the port.
Init == pg = <<1>> /\ arr = <<1>> /\ cnt = <<0>> /\ pending = <<FALSE>> /\ tst = <<"none">> /\ tup = <<FALSE>>
     /\ watched = 1 /\ nproc = 1 /\ cur = 1 /\ curOk = FALSE /\ held = TRUE
     /\ phase = "idle" /\ rup = FALSE /\ rst = "idle" /\ rgup = FALSE /\ regsLeft = Regs
     /\ handsLeft = Hands /\ tspawns = 0 /\ budget = MaxRestarts /\ stale = FALSE /\ tpushes = 0

Objs == 1..Len(pg)
Reloading == phase \in {"settle", "probe", "resume"}
InFlight == (\E o \in Objs : tst[o] \in {"probe", "resume"}) \/ phase \in {"probe", "resume"} \/ rst \in {"probe", "resume"}
Up == cur # 0 /\ curOk
Push(c, w) == [c EXCEPT ![arr[w]] = @ + 1]   \* w.restarts.push(Date.now())

\* The environment: TIME_WAIT ends once; a process that could not bind the port ends.
Free == held /\ held' = FALSE
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
Die ==
  /\ cur # 0 /\ ~curOk /\ cur' = 0
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, curOk, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>

\* A person starts the backend by hand, with its command line, while no process of it runs. Nothing watches it.
HandStart == handsLeft > 0 /\ cur = 0 /\ handsLeft' = handsLeft - 1 /\ nproc' = nproc + 1 /\ cur' = nproc + 1 /\ curOk' = ~held
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, tpushes>>

\* The 1 s scan: restart(w).
Scan(w) ==
  /\ watched = w /\ pg[w] # cur /\ ~pending[w]
  /\ IF cnt[arr[w]] >= MaxRestarts
     THEN watched' = 0 /\ UNCHANGED <<arr, cnt, pending, tst>>
     ELSE /\ cnt' = Append(cnt, cnt[arr[w]]) /\ arr' = [arr EXCEPT ![w] = Len(cnt) + 1]
          /\ pending' = [pending EXCEPT ![w] = TRUE] /\ tst' = [tst EXCEPT ![w] = "wait"] /\ UNCHANGED watched
  /\ UNCHANGED <<pg, tup, nproc, cur, curOk, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>

\* The timer of w after the wait of rule 14: "start" checks and pushes here; the others go on to the await.
Go(w) == IF Guard = "start"
         THEN IF watched # w THEN tst' = [tst EXCEPT ![w] = "done"] /\ UNCHANGED cnt
              ELSE tst' = [tst EXCEPT ![w] = "probe"] /\ cnt' = Push(cnt, w)
         ELSE tst' = [tst EXCEPT ![w] = "probe"] /\ UNCHANGED cnt
Fire(w) ==
  /\ tst[w] = "wait"
  /\ CASE Guard = "off"  -> cnt' = Push(cnt, w) /\ tst' = [tst EXCEPT ![w] = IF Reloading THEN "hold" ELSE "probe"]
       [] Guard = "fire" -> IF watched # w THEN tst' = [tst EXCEPT ![w] = "done"] /\ UNCHANGED cnt
                            ELSE cnt' = Push(cnt, w) /\ tst' = [tst EXCEPT ![w] = IF Reloading THEN "hold" ELSE "probe"]
       [] OTHER          -> IF Reloading THEN tst' = [tst EXCEPT ![w] = "hold"] /\ UNCHANGED cnt ELSE Go(w)
  /\ UNCHANGED <<pg, arr, pending, tup, watched, nproc, cur, curOk, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft>>
  /\ tpushes' = IF cnt' = cnt THEN tpushes ELSE tpushes + 1  \* in Fire and Hold, cnt changes only by a push
Hold(w) ==
  /\ tst[w] = "hold" /\ ~Reloading
  /\ IF Guard \in {"start", "late", "adopt"} THEN Go(w) ELSE tst' = [tst EXCEPT ![w] = "probe"] /\ UNCHANGED cnt
  /\ UNCHANGED <<pg, arr, pending, tup, watched, nproc, cur, curOk, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft>>
  /\ tpushes' = IF cnt' = cnt THEN tpushes ELSE tpushes + 1  \* in Fire and Hold, cnt changes only by a push

\* watch(name, p): a new object. t and c are the timer states and the arrays after this step, before watch().
Watch(p, src, t, c) ==
  /\ IF watched = 0
     THEN /\ cnt' = Append(c, 0) /\ arr' = Append(arr, Len(c) + 1)
          /\ budget' = IF src \in {"reload", "register"} THEN budget + MaxRestarts ELSE budget  \* a new chain
     ELSE /\ arr' = Append(arr, arr[watched]) /\ cnt' = c /\ UNCHANGED budget
  /\ pg' = Append(pg, p) /\ pending' = Append(pending, FALSE) /\ tst' = Append(t, "none") /\ tup' = Append(tup, FALSE)
  /\ watched' = Len(pg) + 1

\* The part of ensureNow() after `await answers(url)`: adopt the running process, or spawn one.
\* c: the arrays for an adopt or an answering URL; cs: the arrays for a spawn.
Ensure(up, src, w, t, c, cs) ==
  IF cur # 0 THEN Watch(cur, src, t, c) /\ UNCHANGED <<nproc, cur, curOk, tspawns, stale>>
  ELSE IF up THEN tst' = t /\ cnt' = c /\ UNCHANGED <<pg, arr, pending, tup, watched, nproc, cur, curOk, budget, tspawns, stale>>
  ELSE /\ nproc' = nproc + 1 /\ cur' = nproc + 1 /\ curOk' = ~held /\ Watch(nproc + 1, src, t, cs)
       /\ tspawns' = IF src = "timer" THEN tspawns + 1 ELSE tspawns
       /\ stale' = (stale \/ (src = "timer" /\ watched # w))

ProbeT(w) == tst[w] = "probe" /\ tst' = [tst EXCEPT ![w] = "resume"] /\ tup' = [tup EXCEPT ![w] = Up]
  /\ UNCHANGED <<pg, arr, cnt, pending, watched, nproc, cur, curOk, held, phase, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
\* "late": the check of rule 15 comes here, in the same step as the adopt or the spawn; the push only with a spawn.
\* tpushes follows the arrays: a push changes an entry of cnt. A Watch with no watched object appends a new
\* array, which is a new chain and not a push, so the length of cnt must stay the same.
ResumeT(w) ==
  /\ tst[w] = "resume"
  /\ IF Guard \in {"late", "adopt"} /\ watched # w
     THEN tst' = [tst EXCEPT ![w] = "done"] /\ UNCHANGED <<pg, arr, cnt, pending, tup, watched, nproc, cur, curOk, budget, tspawns, stale>>
     ELSE Ensure(tup[w], "timer", w, [tst EXCEPT ![w] = "done"], IF Guard = "adopt" THEN Push(cnt, w) ELSE cnt,
                 IF Guard \in {"late", "adopt"} THEN Push(cnt, w) ELSE cnt)
  /\ tpushes' = IF Len(cnt') = Len(cnt) /\ cnt' # cnt THEN tpushes + 1 ELSE tpushes
  /\ UNCHANGED <<held, phase, rup, rst, rgup, regsLeft, handsLeft>>

\* A session register: ensureAll() -> ensure(name): the wait of rule 14, then counted() -> ensureNow().
RegStart == rst = "idle" /\ regsLeft > 0 /\ ~Reloading /\ rst' = "probe" /\ regsLeft' = regsLeft - 1
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, phase, rup, rgup, tspawns, budget, stale, handsLeft, tpushes>>
RegProbe == rst = "probe" /\ rst' = "resume" /\ rgup' = Up
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, phase, rup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
RegResume == rst = "resume" /\ rst' = "idle" /\ Ensure(rgup, "register", 0, tst, cnt, cnt)
  /\ UNCHANGED <<held, phase, rup, rgup, regsLeft, handsLeft, tpushes>>

\* The reload apply with no change: no stop, no delete of watched[name]; then counted(name).
RStart == phase = "idle" /\ phase' = "settle"
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
RSettle == phase = "settle" /\ ~InFlight /\ phase' = "probe"  \* rule 13
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, rup, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
RProbe == phase = "probe" /\ phase' = "resume" /\ rup' = Up
  /\ UNCHANGED <<pg, arr, cnt, pending, tst, tup, watched, nproc, cur, curOk, held, rst, rgup, regsLeft, tspawns, budget, stale, handsLeft, tpushes>>
RResume == phase = "resume" /\ phase' = "done" /\ Ensure(rup, "reload", 0, tst, cnt, cnt)
  /\ UNCHANGED <<held, rup, rst, rgup, regsLeft, handsLeft, tpushes>>

Next == Free \/ Die \/ HandStart \/ RStart \/ RSettle \/ RProbe \/ RResume \/ RegStart \/ RegProbe \/ RegResume
     \/ \E w \in Objs : Scan(w) \/ Fire(w) \/ Hold(w) \/ ProbeT(w) \/ ResumeT(w)
Spec == Init /\ [][Next]_vars

Bound == Len(pg) <= MaxObjs

\* Each start of a backend belongs to the chain of the watched object.
NoStaleStart == ~stale
\* The timers spawn at most MaxRestarts processes for each chain that a reload or a register starts.
\* A start by a reload or a register is not counted: it is not a timer spawn.
Limit == tspawns <= budget
\* Expected to be violated: the timers can spawn MaxRestarts processes. A guard that blocks every timer
\* spawn keeps NoStaleStart and Limit, so test-restart-model.sh checks this too.
TimersBlocked == tspawns < MaxRestarts
\* The count of the restarts is the number of timer spawns: an adopt or an answering URL does not count.
\* Without it, a timer that adopts a process started by hand pushes, and the daemon gives up too early.
Counted == tpushes = tspawns
====
