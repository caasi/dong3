module quiverParent

-- quiver 0.11: a view records its parent view, as a git commit does. Ids are integers, so the view order is the id order.
-- Q1: is the shape legal for every op: at most one parent, of the same graph, with a smaller id, so no cycle?
-- Q2: for one name moved only by writes on the name, undos of those writes, a drop and its undo: is the head of
--     the name always the newest descendant (largest id) of every view that the name pointed to?
-- A trace is a list of steps. Each step is one committed task with one op. Code: store.mjs (nameView, revert,
-- copyView, makeView), ops.mjs (rewrite, view.make, view.name, view.drop).

open util/ordering[Step] as S
open util/ordering[View] as I

sig Graph {}
sig Name { ng: one Graph }
sig View { vg: one Graph, parent: lone View }

abstract sig Op {}
-- WName: a write on a name ref (view.show, add, remove, look, place, layout, refresh). Parent: the view of the name.
-- WId: a write on an id ref (detached). Parent: that id.  Make: view.make, with or without from. No parent.
-- Rename: view.name. No view.  Drop: view.drop. No view.  Data: a task that writes nodes or edges only.
-- Undo: g.undo(graph), revert in store.mjs. A copy for each name that it gives back; parent: the head it replaces,
--       or for a dropped name the view at which it was dropped.
-- Reset: the rule of the agent in the quiver instructions (as git reset does), in one task: a write on an older id (not the head), then
--         view.name to the new view. Parent: that id.
one sig Init, WName, WId, Make, Rename, Drop, Data, Undo, Reset extends Op {}

sig Step {
  op: one Op,
  nm: lone Name,          -- the name of WName, Rename, Drop
  gr: lone Graph,         -- the graph of Data, Undo, Make
  src: lone View,         -- the ref of WId, the target of Rename
  tgt: lone Step,         -- the task that Undo takes back
  out: set View,          -- the views that the step makes
  mk: Name -> lone View,  -- for Undo: the copy that each name gets
  head: Name -> lone View,    -- after the step: the view of each name
  rowAt: Name -> lone Step    -- after the step: the step that wrote the current row of each name
}

fun madeBy[w: View]: Step { out.w }
fun gOf[s: Step]: lone Graph { some s.nm => s.nm.ng else s.gr }
pred graphWrite[s: Step] { s.op in WName + Rename + Drop + Data + Reset }
-- A task is live at step s when no undo before s took it back (commits.undo, LIVE in store.mjs).
pred liveAt[c, s: Step] { graphWrite[c] and S/lt[c, s] and no u: Step | S/lt[u, s] and u.op = Undo and u.tgt = c }

pred unchangedNames[s: Step, p: Step] { s.head = p.head and s.rowAt = p.rowAt }
pred setName[s: Step, p: Step, n: Name, w: View] {
  s.head = p.head ++ n -> w and s.rowAt = p.rowAt ++ n -> s
}

fact trace {
  S/first.op = Init and no S/first.head and no S/first.rowAt and no S/first.out
  no S/first.nm and no S/first.gr and no S/first.src
  all s: Step - S/first | s.op != Init
  all w: View | one madeBy[w]
  -- ids grow with time: a view made later has a larger id.
  -- (one undo can make several copies in one step, in any id order among them)
  all disj a, b: View | S/lt[madeBy[a], madeBy[b]] implies I/lt[a, b]
  all s: Step | s.op != Undo implies no s.mk
  all s: Step | s.op = Undo implies s.out = Name.(s.mk) else lone s.out
  all s: Step | s.op != Undo implies no s.tgt
  all s: Step - S/first | let p = s.prev {
    -- a src view exists before the step
    some s.src implies S/lt[madeBy[s.src], s]
    s.op = WName implies {
      one s.nm and no s.gr and no s.src and one s.out
      s.out.vg = s.nm.ng and s.out.parent = p.head[s.nm]
      setName[s, p, s.nm, s.out]
    }
    s.op = WId implies {
      no s.nm and no s.gr and one s.src and one s.out
      s.out.vg = s.src.vg and s.out.parent = s.src
      unchangedNames[s, p]
    }
    s.op = Make implies { no s.nm and one s.gr and no s.src and one s.out and s.out.vg = s.gr and no s.out.parent and unchangedNames[s, p] }
    s.op = Rename implies {
      one s.nm and no s.gr and one s.src and no s.out
      s.src.vg = s.nm.ng           -- nameView: a name points only to a view of its own graph
      s.src != p.head[s.nm]        -- the net move: no move, no version
      setName[s, p, s.nm, s.src]
    }
    s.op = Drop implies {
      one s.nm and no s.gr and no s.src and no s.out and some p.head[s.nm]
      s.head = p.head - s.nm -> View and s.rowAt = p.rowAt - s.nm -> Step
    }
    s.op = Reset implies {
      one s.nm and no s.gr and one s.src and one s.out
      s.src.vg = s.nm.ng and s.src != p.head[s.nm]
      s.out.vg = s.src.vg and s.out.parent = s.src
      setName[s, p, s.nm, s.out]
    }
    s.op = Data implies { no s.nm and one s.gr and no s.src and no s.out and unchangedNames[s, p] }
    s.op = Undo implies {
      no s.nm and one s.gr and no s.src and one s.tgt
      let c = s.tgt, b = c.prev, g = s.gr {
        -- the latest live task of the graph (undo, latestLive)
        liveAt[c, s] and gOf[c] = g
        no d: Step | liveAt[d, s] and gOf[d] = g and S/lt[c, d]
        all n: Name {
          let reinsert = (n.ng = g and some b.head[n] and b.rowAt[n] != p.rowAt[n]),
              ended = (n.ng = g and some p.rowAt[n] and S/lte[c, p.rowAt[n]]) {
            reinsert implies {
              one s.mk[n] and s.mk[n].vg = b.head[n].vg
              s.mk[n].parent = (some p.head[n] => p.head[n] else b.head[n])
              s.head[n] = s.mk[n] and s.rowAt[n] = s
            }
            (ended and not reinsert) implies { no s.mk[n] and no s.head[n] and no s.rowAt[n] }
            (not reinsert and not ended) implies { no s.mk[n] and s.head[n] = p.head[n] and s.rowAt[n] = p.rowAt[n] }
          }
        }
      }
    }
  }
  -- one copy for each name: distinct names get distinct copies
  all s: Step, disj m, n: Name | some s.mk[m] implies s.mk[m] != s.mk[n]
}

-- Q1: the shape.
assert parentShape {
  all w: View | some w.parent implies (w.parent.vg = w.vg and I/lt[w.parent, w])
  no w: View | w in w.^parent
}
check parentShape for 6 but 8 Step expect 0

-- The newest descendant of x among the views made up to step s: the largest id.
fun desc[x: View, s: Step]: set View { { w: x.*~parent | S/lte[madeBy[w], s] } }
fun newest[x: View, s: Step]: View { I/max[desc[x, s]] }
pred headIsNewest[n: Name] {
  all s: Step, x: View | (some s.head[n] and some t: Step | S/lte[t, s] and x = t.head[n]) implies s.head[n] = newest[x, s]
}

-- The restricted ops of Q2: one name, writes on it, a drop, and undos. A write on the name with no view (create)
-- only when the name never had a view.
pred restricted {
  one Name
  all s: Step - S/first | s.op in WName + Drop + Undo
  all s: Step - S/first | s.op = WName and no s.prev.head[s.nm] implies no t: Step | S/lt[t, s] and some t.head[s.nm]
}
assert q2 { restricted implies all n: Name | headIsNewest[n] }
check q2 for 6 but 8 Step expect 0
-- In the restricted ops the chain is a line: no view has two children.
assert q2Line { restricted implies all w: View | lone parent.w }
check q2Line for 6 but 8 Step expect 0

-- Variants: the restricted ops plus one more thing. Each gives a counterexample to q2, read in the solution files.
pred base[extra: set Op] {
  one Name
  all s: Step - S/first | s.op in WName + Drop + Undo + extra
  all s: Step - S/first | s.op = WName and no s.prev.head[s.nm] implies no t: Step | S/lt[t, s] and some t.head[s.nm]
}
-- (a) view.name to a view that view.make made: unrelated to the chain.
assert withRenameToMade { (base[Rename + Make] and all s: Step | s.op = Rename implies no s.src.parent and no parent.(s.src)) implies all n: Name | headIsNewest[n] }
check withRenameToMade for 6 but 8 Step expect 1
-- (b) view.name back to an older view of the chain of the name.
assert withRenameBack { (base[Rename] and all s: Step | s.op = Rename implies some t: Step | S/lt[t, s] and s.src = t.head[s.nm]) implies all n: Name | headIsNewest[n] }
check withRenameBack for 6 but 8 Step expect 1
-- (c) a detached write on an id: a fork.
assert withDetached { base[WId] implies all n: Name | headIsNewest[n] }
check withDetached for 6 but 8 Step expect 1
-- (d) the rule of the agent in the quiver instructions ("as git reset does"): a write on an older id, then view.name to it.
assert withResetRule { base[Reset] implies all n: Name | headIsNewest[n] }
check withResetRule for 6 but 8 Step expect 1
-- (e) a write on the name after a drop (the name is made again, with no parent).
assert withRecreate { (one Name and all s: Step - S/first | s.op in WName + Drop + Undo) implies all n: Name | headIsNewest[n] }
check withRecreate for 6 but 8 Step expect 1
-- (f) a task that writes nodes only, and its undo.
assert withData { base[Data] implies all n: Name | headIsNewest[n] }
check withData for 6 but 8 Step expect 0
-- (g) two names that share a view: view.name gives the second name the view of the first.
assert twoNames { (#Name = 2 and all s: Step - S/first | s.op in WName + Drop + Undo + Rename
  and (s.op = WName and no s.prev.head[s.nm] implies no t: Step | S/lt[t, s] and some t.head[s.nm])
  and (s.op = Rename implies s.src in s.prev.head[Name - s.nm])) implies all n: Name | headIsNewest[n] }
check twoNames for 6 but 8 Step expect 1
-- Q2 is not vacuous: the restricted ops can undo a write and undo a drop in one trace.
pred q2Rich { restricted and some u: Step | u.op = Undo and u.tgt.op = WName and some u.out
  and some u2: Step | u2.op = Undo and u2.tgt.op = Drop and some u2.out }
run q2Rich for 6 but 8 Step expect 1

-- Shapes that must be legal.
pred fork { some w: View | #parent.w > 1 }
run fork for 6 but 8 Step expect 1
-- an undo of a drop: the copy is a child of the view at which the name was dropped
pred undoDrop { some s: Step | s.op = Undo and s.tgt.op = Drop and some s.mk[Name] }
run undoDrop for 6 but 8 Step expect 1
-- one undo that gives back two names (a later task that moved a second name was undone first)
pred undoTwoCopies { some s: Step | s.op = Undo and #s.out = 2 }
run undoTwoCopies for 8 but 8 Step expect 1
