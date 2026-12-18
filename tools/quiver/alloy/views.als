module quiverViews

-- Immutable views of quiver graphs, and view names that move.
-- Question 1: a view is pinned to a version of its graph. With which rules does every view give a
--   well-formed picture (its nodes, its positions, and the edges between its nodes), also after later
--   writes to the graph?
-- Question 2: a view name is a row with a validity interval, like a node row. With which rules does a
--   name, at every version, point to exactly one view of its own graph, and does an undo of a move, which
--   points the name to a copy of its older view, keep that true?
-- Question 3: view.refresh makes a view at a newer version from the ids of an older view. Which ids
--   can it keep?

open util/ordering[Ver] as V

sig Ver {}
sig Graph {}
sig Key {}
sig EKey {}
sig Pos {}
sig Name {}

-- Node and edge rows, as in versions.als (values left out: a view does not read them).
abstract sig Row { g: one Graph, from: one Ver, upto: lone Ver }
sig NodeRow extends Row { key: one Key }
sig EdgeRow extends Row { ekey: one EKey, src: one Key, tgt: one Key }

pred aliveAt[r: Row, v: Ver] { lte[r.from, v] and (no r.upto or lt[v, r.upto]) }
fun keysAt[gr: Graph, v: Ver]: set Key { { r: NodeRow | r.g = gr and aliveAt[r, v] }.key }
fun edgesAt[gr: Graph, v: Ver]: set EdgeRow { { r: EdgeRow | r.g = gr and aliveAt[r, v] } }

-- The rules of versions.als that make each version well formed.
pred rowsWellFormed {
  all r: Row | some r.upto implies lt[r.from, r.upto]
  all disj a, b: NodeRow | a.g = b.g and a.key = b.key implies no v: Ver | aliveAt[a, v] and aliveAt[b, v]
  all v: Ver, e: EdgeRow | aliveAt[e, v] implies e.src + e.tgt in keysAt[e.g, v]
}

-- A view: made by the commit "made", pinned to version "at" of its graph. It is never changed or removed.
sig View { vg: one Graph, at: one Ver, made: one Ver, ids: set Key, pos: Key -> lone Pos }
-- The edges that a view shows: the edges of its version whose two ends are in the view.
fun viewEdges[w: View]: set EdgeRow { { e: edgesAt[w.vg, w.at] | e.src + e.tgt in w.ids } }

pred viewRules {
  all w: View | lte[w.at, w.made]          -- a view cannot be pinned to a version that does not exist yet
  all w: View | w.ids in keysAt[w.vg, w.at] -- its ids are nodes of that version
  all w: View | w.pos.Pos in w.ids         -- positions only for its own nodes; a node can have none
}

-- Q1a: the picture of a view is well formed: each edge has both ends among the nodes of the view.
assert viewWellFormed { rowsWellFormed and viewRules implies all w: View, e: viewEdges[w] | e.src + e.tgt in w.ids }
check viewWellFormed for 4 expect 0

-- Q1b: a later write does not change the picture of a view. A write makes version n, starts new rows
-- at n, and may only end a head row at n (as in versions.als).
pred write[old: set Row, up0: Row -> lone Ver, n: Ver] {
  all r: old | lt[r.from, n] and (r.upto = r.up0 or (no r.up0 and r.upto = n))
  all r: old | some r.up0 implies lt[r.up0, n]
  all r: Row - old | r.from = n
}
pred aliveIn[r: Row, up: Row -> lone Ver, v: Ver] { lte[r.from, v] and (no r.up or lt[v, r.up]) }
fun keysIn[rs: set Row, up: Row -> lone Ver, gr: Graph, v: Ver]: set Key { { r: rs & NodeRow | r.g = gr and aliveIn[r, up, v] }.key }
assert writeKeepsView {
  all old: set Row, up0: Row -> lone Ver, n: Ver, w: View |
    (write[old, up0, n] and lt[w.at, n]) implies keysIn[old, up0, w.vg, w.at] = keysAt[w.vg, w.at]
}
check writeKeepsView for 4 expect 0

-- Q1c: without the rule "ids in keysAt", a view can name a node that its version does not have.
assert idsRuleNeeded { (rowsWellFormed and (all w: View | lte[w.at, w.made] and w.pos.Pos in w.ids)) implies all w: View | w.ids in keysAt[w.vg, w.at] }
check idsRuleNeeded for 4 expect 1

-- A view name of a graph is a row: from the commit that moved it there, up to the next move.
sig NameRow { ng: one Graph, name: one Name, view: one View, nfrom: one Ver, nupto: lone Ver }
pred nameAliveAt[r: NameRow, v: Ver] { lte[r.nfrom, v] and (no r.nupto or lt[v, r.nupto]) }

pred interval[r: NameRow] { some r.nupto implies lt[r.nfrom, r.nupto] }
pred sameGraph[r: NameRow] { r.view.vg = r.ng }               -- a name points only to a view of its own graph
pred viewExists[r: NameRow] { lte[r.view.made, r.nfrom] }      -- the view exists when the name moves to it
pred rowRules[r: NameRow] { interval[r] and sameGraph[r] and viewExists[r] }
pred noOverlap { all disj a, b: NameRow | a.ng = b.ng and a.name = b.name implies no v: Ver | nameAliveAt[a, v] and nameAliveAt[b, v] }
pred nameRules { (all r: NameRow | rowRules[r]) and noOverlap }
-- Q2a: at each version, a name of a graph points to at most one view, of that graph, and that view exists.
assert namesWellFormed {
  nameRules implies all v: Ver, gr: Graph, n: Name |
    lone { r: NameRow | r.ng = gr and r.name = n and nameAliveAt[r, v] }
    and (all r: NameRow | nameAliveAt[r, v] implies (r.view.vg = r.ng and lte[r.view.made, v]))
}
check namesWellFormed for 4 expect 0

-- The code keeps sameGraph and viewExists itself: without either one, a name can break namesWellFormed.
check sameGraphNeeded { ((all r: NameRow | interval[r] and viewExists[r]) and noOverlap) implies all r: NameRow | sameGraph[r] } for 4 expect 1
check viewExistsNeeded { ((all r: NameRow | interval[r] and sameGraph[r]) and noOverlap) implies all r: NameRow | viewExists[r] } for 4 expect 1

-- Q2b: an undo of a move at version u copies back the row that was alive at version t < u. The copy
-- starts at u and points to a copy of the old view: a new view, made at u, with the graph, the version, the
-- ids and the positions of the old view (#190: an old id never becomes the head of a name again). The rules
-- hold for every row but the copy, and for every view but the copied view: are the copy and its view legal?
pred copyOf[cw, w: View, u: Ver] { cw.vg = w.vg and cw.at = w.at and cw.ids = w.ids and cw.pos = w.pos and cw.made = u }
assert undoCopyIsLegal {
  all disj old, copy: NameRow, t, u: Ver |
    ((all r: NameRow - copy | rowRules[r]) and nameAliveAt[old, t] and lt[t, u] and copy.nfrom = u
      and copy.view != old.view and copyOf[copy.view, old.view, u] and copy.ng = old.ng
      and lte[old.view.at, old.view.made] and old.view.ids in keysAt[old.view.vg, old.view.at] and old.view.pos.Pos in old.view.ids)
      implies (sameGraph[copy] and viewExists[copy] and lte[copy.view.at, copy.view.made]
        and copy.view.ids in keysAt[copy.view.vg, copy.view.at] and copy.view.pos.Pos in copy.view.ids)
}
check undoCopyIsLegal for 4 expect 0

-- Q3: view.refresh keeps the ids of the old view that the newer version still has, with their positions.
pred refresh[old, new: View] {
  new.vg = old.vg and lt[old.at, new.at]
  new.ids = old.ids & keysAt[new.vg, new.at]
  new.pos = new.ids <: old.pos
}
assert refreshFollowsRules { all old, new: View | (rowsWellFormed and viewRules and refresh[old, new]) implies (new.ids in keysAt[new.vg, new.at] and new.pos.Pos in new.ids) }
check refreshFollowsRules for 4 expect 0

-- Shapes that must be legal.
-- A view of a node that a later version removed: the view still shows it.
pred viewOfRemovedNode {
  rowsWellFormed and viewRules
  some w: View, k: w.ids, v: Ver | lt[w.at, v] and k not in keysAt[w.vg, v]
}
run viewOfRemovedNode for 4 expect 1
-- A name that moves to a newer view, then to a copy of the older view (an undo), in three versions.
pred nameMovesBack {
  rowsWellFormed and viewRules and nameRules
  some disj a, b, c: NameRow | a.ng = b.ng and b.ng = c.ng and a.name = b.name and b.name = c.name
    and a.nupto = b.nfrom and b.nupto = c.nfrom and b.view != a.view
    and c.view != a.view and c.view != b.view and copyOf[c.view, a.view, c.nfrom]
}
run nameMovesBack for 4 expect 1
-- Two views of the same ids with different positions (two layouts of one set of nodes).
pred twoLayouts {
  rowsWellFormed and viewRules
  some disj w1, w2: View | w1.vg = w2.vg and w1.at = w2.at and w1.ids = w2.ids and some w1.ids and w1.pos != w2.pos
}
run twoLayouts for 4 expect 1
