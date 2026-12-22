-- The undirected edges of quiver (#167). The store keeps C: one row for each undirected fact, with two ends in
-- no order (store.als). The model of an undirected graph is B: a symmetric graph, which is a directed graph with an
-- involution rev on its edges. An edge of B is a dart: one of the two directions of a fact. g.darts gives the darts.
-- Question: is C the same model as B?
-- Answer: yes, when an undirected self-loop is one dart that is its own pair (loopsFixed). So the store has one
-- row for an undirected self-loop, g.darts gives one dart for it, and it counts 1 in a degree.
-- Only the symmetric part is modelled: rev is total here. Directed edges are the same in B and C.
-- A C fact is an orbit {e, e.rev}. A C hom is a map of orbits that keeps the unordered ends.
module bc

sig Node {}
sig Edge { src, tgt: one Node, rev: one Edge }
fact involution { all e: Edge | e.rev.rev = e and e.rev.src = e.tgt and e.rev.tgt = e.src }

-- one node map, two candidate B edge maps, one C map (a relation on darts, the same for both darts of an orbit)
one sig M { hn: Node -> lone Node, he, he2: Edge -> lone Edge, R: Edge -> Edge }

fun orb: Edge -> Edge { iden :> Edge + rev }

-- a partial B hom: keeps the ends in order, and keeps rev
pred bHom[h: Edge -> lone Edge] {
  all e: h.Edge | one e.src.(M.hn) and one e.tgt.(M.hn)
    and e.h.src = e.src.(M.hn) and e.h.tgt = e.tgt.(M.hn)
    and e.rev.h = e.h.rev
}
-- a partial C hom: one image orbit for each mapped orbit, and the set of ends is kept
pred cHom[r: Edge -> Edge] {
  r = orb.r.orb
  all e: r.Edge | (some f: Edge | e.r = f.orb)
    and one e.src.(M.hn) and one e.tgt.(M.hn)
    and (all f: e.r | f.src + f.tgt = (e.src + e.tgt).(M.hn))
}
-- from B to C: forget which dart; from C to B: take the dart whose ends are in the right order
fun toC[h: Edge -> lone Edge]: Edge -> Edge { orb.h.orb }
fun toB[r: Edge -> Edge]: Edge -> Edge { { e, f: Edge | e->f in r and f.src = e.src.(M.hn) and f.tgt = e.tgt.(M.hn) } }

-- B': an undirected self-loop has one encoding, the dart that is its own pair
pred loopsFixed { all e: Edge | e.src = e.tgt implies e.rev = e }

-- 1. every B hom gives a C hom (no restriction needed)
assert bGivesC { bHom[M.he] implies cHom[toC[M.he]] }
check bGivesC for 5 expect 0

-- 2. two B homs with the same node map and the same C hom are equal (the map B -> C loses nothing)
assert faithful { (bHom[M.he] and bHom[M.he2] and toC[M.he] = toC[M.he2]) implies M.he = M.he2 }
check faithful for 5 expect 1
assert faithfulWhenLoopsFixed { (loopsFixed and bHom[M.he] and bHom[M.he2] and toC[M.he] = toC[M.he2]) implies M.he = M.he2 }
check faithfulWhenLoopsFixed for 5 expect 0

-- 3. every C hom comes from a B hom: its lift is a function, a B hom, and gives the C hom back
pred liftOk { (all e: (M.R).Edge | one e.(toB[M.R])) and bHom[toB[M.R]] and toC[toB[M.R]] = M.R }
assert full { cHom[M.R] implies liftOk }
check full for 5 expect 1
assert fullWhenLoopsFixed { (loopsFixed and cHom[M.R]) implies liftOk }
check fullWhenLoopsFixed for 5 expect 0

-- 4. round trip from B
assert roundTrip { (loopsFixed and bHom[M.he]) implies toB[toC[M.he]] = M.he }
check roundTrip for 5 expect 0

-- 5. counting: B rows are darts, C rows are orbits. They differ as soon as one orbit has two darts.
assert rowsEqualFacts { all e: Edge | e.rev = e }
check rowsEqualFacts for 3 expect 1
-- With loopsFixed, a dart is its own pair exactly when it is a loop. So a fact between two different nodes has two
-- darts and a self-loop has one: darts = 2 * facts - self-loops, and that is the sum of the degrees.
assert selfPairedIffLoop { loopsFixed implies all e: Edge | e.rev = e iff e.src = e.tgt }
check selfPairedIffLoop for 5 expect 0
-- Without loopsFixed, a loop can have a pair that is another dart: the self-loop of two halves that C cannot store.
assert loopIsSelfPaired { all e: Edge | e.src = e.tgt implies e.rev = e }
check loopIsSelfPaired for 3 expect 1
