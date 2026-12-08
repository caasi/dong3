---- MODULE Reload ----
\* One backend of the wingman daemon (plugins/wingman/server/daemon.mjs, reload()) during an apply that
\* changes its command from "Old" to "New" (#125). ensure(), the watcher and stopBackends() are modelled
\* at their await points. The three guards are constants, so that a config can turn each one off:
\*   WaitEns  rule 13: the apply waits until each ensure in flight ends (settled()).
\*   Hold     rule 14: while a reload runs, a register or a restart timer starts no ensure.
\*   Unwatch  the apply deletes watched[name] before it stops the old backend. Not required by the model.
\* Reload.cfg sets them as daemon.mjs does. test-reload-model.sh also checks that the model fails
\* with WaitEns or Hold off: without either rule, an ensure that read the old command before the switch
\* starts the old backend again, and the new one cannot bind the port.
\* Out of scope: more than one backend, the session side, errors in a step of the apply.
EXTENDS Naturals, FiniteSets
CONSTANTS WaitEns, Unwatch, Hold, MaxRestarts
Ids == 1..3
Cmds == {"Old", "New"}
Free == [st |-> "free", src |-> "none", cmd |-> "Old", up |-> FALSE]

VARIABLES cfg,      \* the command in the daemon's cfg
          procs,    \* the backend processes that run (one per command line: two cannot share the port)
          watched,  \* the command of the watched process group, or "none"
          pending,  \* the current watched object has a restart scheduled
          timers,   \* restart timers that will still fire
          restarts, gaveUp,
          ens,      \* ensure() calls in flight: Ids -> record
          regsLeft, crashLeft,
          phase, killing
vars == <<cfg, procs, watched, pending, timers, restarts, gaveUp, ens, regsLeft, crashLeft, phase, killing>>

Init == cfg = "Old" /\ procs = {"Old"} /\ watched = "Old" /\ pending = FALSE /\ timers = 0
     /\ restarts = 0 /\ gaveUp = FALSE /\ ens = [i \in Ids |-> Free]
     /\ regsLeft = 2 /\ crashLeft = 1 /\ phase = "idle" /\ killing = {}

Reloading == phase \notin {"idle", "done"}
FreeId == {i \in Ids : ens[i].st = "free"}

\* ensure(name): `args` is read from cfg before the await (daemon.mjs, ensure)
Start(src) == \E i \in FreeId : ens' = [ens EXCEPT ![i] = [st |-> "start", src |-> src, cmd |-> cfg, up |-> FALSE]]

Register == regsLeft > 0 /\ (Hold => ~Reloading) /\ Start("register") /\ regsLeft' = regsLeft - 1
            /\ UNCHANGED <<cfg, procs, watched, pending, timers, restarts, gaveUp, crashLeft, phase, killing>>

Probe(i) == ens[i].st = "start"   \* await answers(url): any process on the port answers
            /\ ens' = [ens EXCEPT ![i].st = "probed", ![i].up = (procs # {})]
            /\ UNCHANGED <<cfg, procs, watched, pending, timers, restarts, gaveUp, regsLeft, crashLeft, phase, killing>>

Resume(i) == LET e == ens[i] IN e.st = "probed" /\ ens' = [ens EXCEPT ![i] = Free]
  /\ (IF e.cmd \in procs THEN watched' = e.cmd /\ pending' = FALSE /\ UNCHANGED <<procs, restarts>>   \* adopt
     ELSE IF e.up THEN   \* another program answers: not ours to start
            IF e.src = "watcher" /\ pending   \* `if (watched[name] === w) delete watched[name]`
            THEN watched' = "none" /\ pending' = FALSE /\ restarts' = 0 /\ UNCHANGED procs
            ELSE UNCHANGED <<procs, watched, pending, restarts>>
     ELSE /\ watched' = e.cmd /\ pending' = FALSE /\ UNCHANGED restarts
          /\ procs' = IF procs = {} THEN {e.cmd} ELSE procs)   \* the port is taken: the new process exits
  /\ UNCHANGED <<cfg, timers, gaveUp, regsLeft, crashLeft, phase, killing>>

\* the 1 s scan: a watched group that ended gets a restart after a wait, at most MaxRestarts times
WatchDead == watched # "none" /\ watched \notin procs /\ ~pending /\ ~gaveUp
  /\ (IF restarts >= MaxRestarts
      THEN watched' = "none" /\ gaveUp' = TRUE /\ UNCHANGED <<pending, timers, restarts>>
      ELSE pending' = TRUE /\ timers' = timers + 1 /\ restarts' = restarts + 1 /\ UNCHANGED <<watched, gaveUp>>)
  /\ UNCHANGED <<cfg, procs, ens, regsLeft, crashLeft, phase, killing>>

TimerFire == timers > 0 /\ (Hold => ~Reloading) /\ Start("watcher") /\ timers' = timers - 1
  /\ UNCHANGED <<cfg, procs, watched, pending, restarts, gaveUp, regsLeft, crashLeft, phase, killing>>

Crash == crashLeft > 0 /\ procs # {} /\ procs' = {} /\ crashLeft' = crashLeft - 1
  /\ UNCHANGED <<cfg, watched, pending, timers, restarts, gaveUp, ens, regsLeft, phase, killing>>

\* The reload. Naive: stopBackends() with the current cfg, then switch cfg, then ensure.
\* Fix: wait for every ensure in flight, stop watching, and hold registers and restart timers until done.
RKill == phase = "idle" /\ (WaitEns => FreeId = Ids)
  /\ killing' = procs \cap {cfg} /\ phase' = "dying"
  /\ (IF Unwatch THEN watched' = "none" /\ pending' = FALSE /\ restarts' = 0 ELSE UNCHANGED <<watched, pending, restarts>>)
  /\ UNCHANGED <<cfg, procs, timers, gaveUp, ens, regsLeft, crashLeft>>
Die(c) == c \in killing /\ killing' = killing \ {c} /\ procs' = procs \ {c}
  /\ UNCHANGED <<cfg, watched, pending, timers, restarts, gaveUp, ens, regsLeft, crashLeft, phase>>
RSwitch == phase = "dying" /\ killing = {} /\ cfg' = "New" /\ phase' = "switched"
  /\ UNCHANGED <<procs, watched, pending, timers, restarts, gaveUp, ens, regsLeft, crashLeft, killing>>
REnsure == phase = "switched" /\ Start("reload") /\ phase' = "done"
  /\ UNCHANGED <<cfg, procs, watched, pending, timers, restarts, gaveUp, regsLeft, crashLeft, killing>>

System == (\E i \in Ids : Probe(i) \/ Resume(i)) \/ WatchDead \/ TimerFire \/ RKill \/ (\E c \in Cmds : Die(c)) \/ RSwitch \/ REnsure
Next == System \/ Register \/ Crash
Spec == Init /\ [][Next]_vars /\ WF_vars(System)
        /\ \A i \in Ids : WF_vars(Probe(i)) /\ WF_vars(Resume(i))
        /\ WF_vars(WatchDead) /\ WF_vars(TimerFire) /\ WF_vars(RKill) /\ WF_vars(RSwitch) /\ WF_vars(REnsure)
        /\ \A c \in Cmds : WF_vars(Die(c))

NoGiveUp == ~gaveUp
\* After the reload, the running backend is the one of cfg, and the daemon watches it.
Settles == <>[](procs = {cfg} /\ watched = cfg)
====
