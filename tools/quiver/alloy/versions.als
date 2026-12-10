module quiverVersions

-- Immutable versions of quiver graphs, stored as rows with a validity interval.
-- Question 1: with which rules does every version read from the rows give a well-formed graph?
-- Question 2: which of these rules can SQLite enforce, and which must the code check?
-- Question 3: does a hom that is pinned to versions stay valid when its graphs get new versions?

open util/ordering[Ver] as V

sig Ver {}            -- a commit number: one counter for the whole store
sig Graph {}
sig Key {}            -- a node id
sig EKey {}           -- an edge id
sig Val {}            -- the labels and properties of a row

-- A row lives from its version "from" up to, but not including, "upto". No "upto": it is alive at the head.
abstract sig Row { g: one Graph, from: one Ver, upto: lone Ver, val: one Val }
sig NodeRow extends Row { key: one Key }
sig EdgeRow extends Row { ekey: one EKey, src: one Key, tgt: one Key }

pred aliveAt[r: Row, v: Ver] { lte[r.from, v] and (no r.upto or lt[v, r.upto]) }
fun nodesAt[gr: Graph, v: Ver]: set NodeRow { { r: NodeRow | r.g = gr and aliveAt[r, v] } }
fun edgesAt[gr: Graph, v: Ver]: set EdgeRow { { r: EdgeRow | r.g = gr and aliveAt[r, v] } }

-- What a CHECK constraint enforces on one row.
pred rowCheck { all r: Row | some r.upto implies lt[r.from, r.upto] }

-- Version content is well formed: one row for each id, and each edge has both ends.
pred oneRowEachId[v: Ver] {
  all gr: Graph {
    all disj a, b: nodesAt[gr, v] | a.key != b.key
    all disj a, b: edgesAt[gr, v] | a.ekey != b.ekey
  }
}
pred endsAlive[v: Ver] { all gr: Graph, e: edgesAt[gr, v] | e.src + e.tgt in nodesAt[gr, v].key }
pred wellFormed { all v: Ver | oneRowEachId[v] and endsAlive[v] }

-- The rule that the code keeps on every write: rows of one id never overlap in time.
pred noOverlap {
  all disj a, b: NodeRow | a.g = b.g and a.key = b.key implies no v: Ver | aliveAt[a, v] and aliveAt[b, v]
  all disj a, b: EdgeRow | a.g = b.g and a.ekey = b.ekey implies no v: Ver | aliveAt[a, v] and aliveAt[b, v]
}
-- The rule for edges: for each version of an edge row, its ends have a node row in that version.
pred edgeInsideEnds { all v: Ver, e: EdgeRow | aliveAt[e, v] implies e.src + e.tgt in nodesAt[e.g, v].key }

-- Q1: these two rules give well-formed versions, and neither one alone does.
assert rulesGiveWellFormed { rowCheck and noOverlap and edgeInsideEnds implies wellFormed }
check rulesGiveWellFormed for 4 expect 0
assert noOverlapAlone { rowCheck and noOverlap implies wellFormed }
check noOverlapAlone for 4 expect 1
assert edgeRuleAlone { rowCheck and edgeInsideEnds implies wellFormed }
check edgeRuleAlone for 4 expect 1

-- Q2: a UNIQUE (graph, key, from) index is what SQLite can give. It does not stop an overlap.
pred uniqueFrom { all disj a, b: NodeRow | a.g = b.g and a.key = b.key implies a.from != b.from }
assert uniqueGivesNoOverlap { rowCheck and uniqueFrom implies noOverlap }
check uniqueGivesNoOverlap for 4 expect 1
-- A partial UNIQUE index on (graph, key) WHERE upto IS NULL gives one head row for each id.
pred uniqueHead { all disj a, b: NodeRow | a.g = b.g and a.key = b.key implies some a.upto or some b.upto }
assert uniqueHeadGivesNoOverlap { rowCheck and uniqueHead implies noOverlap }
check uniqueHeadGivesNoOverlap for 4 expect 1

-- A hom is pinned to one version of each graph. Its rows map ids, so no foreign key can reach a version.
sig Hom { dom: one Graph, dv: one Ver, cod: one Graph, cv: one Ver, nmap: Key -> lone Key, emap: EKey -> lone EKey }

-- The rows that a reader sees: "rs" is the set of rows, "up" gives the end of each one.
pred alive[r: Row, up: Row -> lone Ver, v: Ver] { lte[r.from, v] and (no r.up or lt[v, r.up]) }
fun nodes[rs: set Row, up: Row -> lone Ver, gr: Graph, v: Ver]: set NodeRow { { r: rs & NodeRow | r.g = gr and alive[r, up, v] } }
fun edges[rs: set Row, up: Row -> lone Ver, gr: Graph, v: Ver]: set EdgeRow { { r: rs & EdgeRow | r.g = gr and alive[r, up, v] } }
-- The map of h, read on version d of its domain and version c of its codomain.
pred mapValid[h: Hom, rs: set Row, up: Row -> lone Ver, d, c: Ver] {
  let dn = nodes[rs, up, h.dom, d], cn = nodes[rs, up, h.cod, c], de = edges[rs, up, h.dom, d], ce = edges[rs, up, h.cod, c] {
    h.nmap.Key in dn.key and Key.(h.nmap) in cn.key
    h.emap.EKey in de.ekey and EKey.(h.emap) in ce.ekey
    all x: de, y: ce | y.ekey = x.ekey.(h.emap) implies (y.src = x.src.(h.nmap) and y.tgt = x.tgt.(h.nmap))
  }
}
pred homValid[h: Hom] { mapValid[h, Row, upto, h.dv, h.cv] }

-- Q3. A write at the head makes version n. Before it, the rows are "old" and their ends are "up0".
-- The write starts new rows at n, and it may only end an old head row at n.
pred write[old: set Row, up0: Row -> lone Ver, n: Ver] {
  all r: old | lt[r.from, n] and (r.upto = r.up0 or (no r.up0 and r.upto = n))
  all r: old | some r.up0 implies lt[r.up0, n]
  all r: Row - old | r.from = n
}
-- A hom pinned to versions before n reads the same rows after the write.
assert pinnedStaysValid {
  all old: set Row, up0: Row -> lone Ver, n: Ver, h: Hom |
    (write[old, up0, n] and lt[h.dv, n] and lt[h.cv, n] and mapValid[h, old, up0, h.dv, h.cv]) implies homValid[h]
}
check pinnedStaysValid for 4 expect 0

-- Moving a hom to the head can fail: the new version removed a node that the hom maps.
pred moveFails {
  rowCheck and noOverlap and edgeInsideEnds
  some h: Hom, v: Ver | homValid[h] and lt[h.dv, v] and h.cv = h.dv and h.cod = h.dom and not mapValid[h, Row, upto, v, v]
}
run moveFails for 4 expect 1

-- An undo at version n gives the content of an older version t: the same ids with the same values.
-- It ends the head rows that t does not have, and starts copies of the rows of t that the head lacks.
pred sameContent[gr: Graph, a, b: Ver] {
  nodesAt[gr, a].key = nodesAt[gr, b].key
  all x: nodesAt[gr, a], y: nodesAt[gr, b] | x.key = y.key implies x.val = y.val
  edgesAt[gr, a].ekey = edgesAt[gr, b].ekey
  all x: edgesAt[gr, a], y: edgesAt[gr, b] | x.ekey = y.ekey implies (x.val = y.val and x.src = y.src and x.tgt = y.tgt)
}
-- A hom on version t of its domain is valid on version n too, when n has the same content as t.
assert undoKeepsHomsOfTarget {
  all h: Hom, n: Ver | (rowCheck and noOverlap and homValid[h] and sameContent[h.dom, h.dv, n]) implies mapValid[h, Row, upto, n, h.cv]
}
check undoKeepsHomsOfTarget for 4 expect 0

-- Shapes that must be legal: a node removed and added again, and an undo that copies rows of an older version.
pred removeAndAddAgain {
  rowCheck and noOverlap and edgeInsideEnds
  some disj a, b: NodeRow | a.g = b.g and a.key = b.key and some a.upto and lte[a.upto, b.from]
}
run removeAndAddAgain for 4 expect 1
pred undoCopies {
  rowCheck and noOverlap and edgeInsideEnds
  some gr: Graph, disj t, m, n: Ver | lt[t, m] and lt[m, n] and sameContent[gr, t, n] and not sameContent[gr, t, m]
}
run undoCopies for 4 expect 1
