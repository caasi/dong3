module quiverStore

-- The store of quiver step 2, as SQLite would hold it.
-- Question: which rules of a graph homomorphism can the SQL schema enforce
-- (primary keys, composite foreign keys), and which must the code check?

sig Graph {}
sig Node { ng: one Graph }
-- Each edge has its own id, so parallel edges and self-loops are rows like any other.
-- An edge is one fact, and it has a sort (#167). A directed edge goes from src to tgt. An undirected edge is
-- between src and tgt: the two columns hold its two ends, and their order has no meaning.
abstract sig Sort {}
one sig Directed, Undirected extends Sort {}
sig Edge { eg: one Graph, src: one Node, tgt: one Node, sort: one Sort }
-- hom_node(hom, from, to) and hom_edge(hom, from, to) with primary key (hom, from):
-- the primary key gives "lone", that is, a partial function.
sig Hom {
  dom: one Graph,
  cod: one Graph,
  nmap: Node -> lone Node,
  emap: Edge -> lone Edge
}

-- What a composite foreign key enforces: edge(graph, src) -> node(graph, id), the same for tgt,
-- hom_node(dom, from) -> node(graph, id), hom_node(cod, to) -> node(graph, id), and the same for hom_edge.
pred schema {
  all e: Edge | e.src.ng = e.eg and e.tgt.ng = e.eg
  all h: Hom {
    h.nmap.Node.ng in h.dom and Node.(h.nmap).ng in h.cod
    h.emap.Edge.eg in h.dom and Edge.(h.emap).eg in h.cod
  }
}

-- The rules of a homomorphism.
pred total[h: Hom] {
  all n: ng.(h.dom) | one n.(h.nmap)
  all e: eg.(h.dom) | one e.(h.emap)
}
-- The image f of the edge e keeps the sort, and its ends are the images of the ends of e. For an undirected edge,
-- the ends match in either order. An end with no image matches nothing: its image is the empty set, and f has one src.
pred keeps[h: Hom, e: Edge, f: Edge] {
  f.sort = e.sort
  (f.src = e.src.(h.nmap) and f.tgt = e.tgt.(h.nmap))
    or (e.sort = Undirected and f.src = e.tgt.(h.nmap) and f.tgt = e.src.(h.nmap))
}
pred preserves[h: Hom] {
  all e: eg.(h.dom) | some e.(h.emap) and keeps[h, e, e.(h.emap)]
}
pred inside[h: Hom] {
  h.nmap.Node.ng in h.dom and Node.(h.nmap).ng in h.cod
  h.emap.Edge.eg in h.dom and Edge.(h.emap).eg in h.cod
}
pred valid[h: Hom] { inside[h] and total[h] and preserves[h] }

-- What the schema gives, and what it does not give.
assert schemaGivesInside { schema implies all h: Hom | inside[h] }
check schemaGivesInside for 4 expect 0
assert schemaGivesTotal { schema implies all h: Hom | total[h] }
check schemaGivesTotal for 4 expect 1
assert schemaGivesPreserves { schema implies all h: Hom | preserves[h] }
check schemaGivesPreserves for 4 expect 1
-- The counterexample above is a map with no edge rows, that is, totality again. With totality:
assert schemaAndTotalGivePreserves { schema implies all h: Hom | total[h] implies preserves[h] }
check schemaAndTotalGivePreserves for 4 expect 1

-- Shapes that must be legal.
pred parallelAndLoop {
  schema
  some disj e1, e2: Edge | e1.src = e2.src and e1.tgt = e2.tgt and e1.eg = e2.eg
  some e: Edge | e.src = e.tgt
}
run parallelAndLoop for 4 expect 1

-- A quotient: two nodes go to one node, so an edge between them goes to a self-loop.
pred quotientMakesLoop {
  schema
  some h: Hom | valid[h] and h.dom != h.cod and some e: eg.(h.dom) | e.src != e.tgt and e.(h.emap).src = e.(h.emap).tgt
}
run quotientMakesLoop for 4 expect 1

-- A type graph: two parallel edges of G have the same edge type in T.
pred parallelSameType {
  schema
  some h: Hom | valid[h] and h.dom != h.cod and some disj e1, e2: eg.(h.dom) | e1.(h.emap) = e2.(h.emap)
}
run parallelSameType for 4 expect 1

-- A homomorphism from a graph to itself.
pred endo { schema and some h: Hom | valid[h] and h.dom = h.cod }
run endo for 3 expect 1

-- keeps, for the composite of two homs. The composite is a relation, so it has no Hom atom.
pred keepsBoth[h1, h2: Hom, e: Edge, f: Edge] {
  f.sort = e.sort
  (f.src = e.src.(h1.nmap).(h2.nmap) and f.tgt = e.tgt.(h1.nmap).(h2.nmap))
    or (e.sort = Undirected and f.src = e.tgt.(h1.nmap).(h2.nmap) and f.tgt = e.src.(h1.nmap).(h2.nmap))
}

-- A type graph of a type graph: G -> T and T -> TT give G -> TT.
-- The composite is a relation, so the check needs no third Hom atom.
assert composeIsHom {
  schema implies all h1, h2: Hom | valid[h1] and valid[h2] and h1.cod = h2.dom implies {
    all n: ng.(h1.dom) | one n.(h1.nmap).(h2.nmap) and n.(h1.nmap).(h2.nmap).ng = h2.cod
    all e: eg.(h1.dom) {
      one e.(h1.emap).(h2.emap)
      keepsBoth[h1, h2, e, e.(h1.emap).(h2.emap)]
    }
  }
}
-- The scope is small: with 5 of each, the run did not end in 3 minutes. With the sort (#167), 4 edges did not
-- end in 10 minutes, so the two checks of a composite have 3 edges: one for each of the three graphs.
-- The Lean model (tools/quiver/lean/QuiverModels/Store.lean) proves both checks for every size.
check composeIsHom for 4 but exactly 2 Hom, 3 Graph, 3 Edge expect 0

-- Node rows only: totality and preservation of the edge map follow from the node map
-- only when the domain has no edge. So the code checks the edge map too.
assert nodeMapIsEnough {
  schema implies all h: Hom | inside[h] and (all n: ng.(h.dom) | one n.(h.nmap)) implies preserves[h]
}
check nodeMapIsEnough for 4 expect 1

-- The user chose partial homomorphisms (2026-12-10): quiver loads a graph in parts, so a map can
-- miss nodes and edges. Preservation is always checked, for the part that is mapped.
pred partialPreserves[h: Hom] {
  all e: h.emap.Edge | keeps[h, e, e.(h.emap)]
}
-- The equations alone make the ends of a mapped edge mapped: an edge has one source, and an
-- unmapped node maps to none. In SQL, the check must not let a missing row (NULL) pass an equation.
assert mappedEdgeHasMappedEnds { all h: Hom | partialPreserves[h] implies all e: h.emap.Edge | one e.src.(h.nmap) and one e.tgt.(h.nmap) }
check mappedEdgeHasMappedEnds for 4 expect 0
pred partialValid[h: Hom] { inside[h] and partialPreserves[h] }

-- A map that misses a node is legal now.
pred partialNotTotal { schema and some h: Hom | partialValid[h] and not total[h] and some h.emap }
run partialNotTotal for 4 expect 1

-- A total partial homomorphism is a homomorphism.
assert totalPartialIsValid { schema implies all h: Hom | partialValid[h] and total[h] implies valid[h] }
check totalPartialIsValid for 4 expect 0

-- The composite of two partial homomorphisms preserves the edges on which it is defined.
assert composePartial {
  schema implies all h1, h2: Hom | partialValid[h1] and partialValid[h2] and h1.cod = h2.dom implies
    all e: (h1.emap).(h2.emap).Edge {
      one e.src.(h1.nmap).(h2.nmap) and one e.tgt.(h1.nmap).(h2.nmap)
      keepsBoth[h1, h2, e, e.(h1.emap).(h2.emap)]
    }
}
check composePartial for 4 but exactly 2 Hom, 3 Graph, 3 Edge expect 0

-- The sort of an edge (#167). The user decided: two sorts, the sort is on the edge, and a hom keeps the sort.

-- An undirected relation and two opposite directed facts between the same two nodes are different rows, and
-- one graph can hold both.
pred undirectedAndTwoFacts {
  schema
  some disj a, b: Node, disj u, x, y: Edge {
    u.sort = Undirected and u.src = a and u.tgt = b
    x.sort = Directed and x.src = a and x.tgt = b
    y.sort = Directed and y.src = b and y.tgt = a
  }
}
run undirectedAndTwoFacts for 4 expect 1

-- A hom can map an undirected edge onto an undirected edge with its ends in the other order.
pred undirectedSwaps {
  schema
  some h: Hom, e: h.emap.Edge | partialValid[h] and e.sort = Undirected and e.src != e.tgt
    and e.(h.emap).src = e.tgt.(h.nmap) and e.(h.emap).src != e.src.(h.nmap)
}
run undirectedSwaps for 4 expect 1

-- A directed edge keeps its order: the swap is for an undirected edge only.
assert directedKeepsOrder {
  all h: Hom | partialPreserves[h] implies all e: h.emap.Edge | e.sort = Directed implies
    (e.(h.emap).src = e.src.(h.nmap) and e.(h.emap).tgt = e.tgt.(h.nmap))
}
check directedKeepsOrder for 4 expect 0

-- A directed data edge cannot have an undirected kind, and an undirected data edge cannot have a directed kind.
assert homKeepsSort { all h: Hom | partialPreserves[h] implies all e: h.emap.Edge | e.(h.emap).sort = e.sort }
check homKeepsSort for 4 expect 0

-- The order of the two ends of an undirected edge has no meaning for a hom: the same map is valid when the
-- store holds the ends of an undirected edge in the other order. swapped[e, f]: f is e with its ends exchanged.
pred swapped[e, f: Edge] { f.eg = e.eg and f.sort = e.sort and f.src = e.tgt and f.tgt = e.src }
assert endOrderHasNoMeaning {
  all h: Hom, e, e2, f: Edge |
    (e.sort = Undirected and swapped[e, e2] and keeps[h, e, f]) implies keeps[h, e2, f]
}
check endOrderHasNoMeaning for 4 expect 0
