module quiverStore

-- The store of quiver step 2, as SQLite would hold it.
-- Question: which rules of a graph homomorphism can the SQL schema enforce
-- (primary keys, composite foreign keys), and which must the code check?

sig Graph {}
sig Node { ng: one Graph }
-- Each edge has its own id, so parallel edges and self-loops are rows like any other.
sig Edge { eg: one Graph, src: one Node, tgt: one Node }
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
pred preserves[h: Hom] {
  all e: eg.(h.dom) | e.(h.emap).src = e.src.(h.nmap) and e.(h.emap).tgt = e.tgt.(h.nmap)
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

-- A type graph of a type graph: G -> T and T -> TT give G -> TT.
-- The composite is a relation, so the check needs no third Hom atom.
assert composeIsHom {
  schema implies all h1, h2: Hom | valid[h1] and valid[h2] and h1.cod = h2.dom implies {
    all n: ng.(h1.dom) | one n.(h1.nmap).(h2.nmap) and n.(h1.nmap).(h2.nmap).ng = h2.cod
    all e: eg.(h1.dom) {
      one e.(h1.emap).(h2.emap)
      e.(h1.emap).(h2.emap).src = e.src.(h1.nmap).(h2.nmap)
      e.(h1.emap).(h2.emap).tgt = e.tgt.(h1.nmap).(h2.nmap)
    }
  }
}
-- The scope is small: with 5 of each, the run did not end in 3 minutes.
check composeIsHom for 4 but exactly 2 Hom, 3 Graph expect 0

-- Node rows only: totality and preservation of the edge map follow from the node map
-- only when the domain has no edge. So the code checks the edge map too.
assert nodeMapIsEnough {
  schema implies all h: Hom | inside[h] and (all n: ng.(h.dom) | one n.(h.nmap)) implies preserves[h]
}
check nodeMapIsEnough for 4 expect 1

-- The user chose partial homomorphisms (2026-12-10): quiver loads a graph in parts, so a map can
-- miss nodes and edges. Preservation is always checked, for the part that is mapped.
pred partialPreserves[h: Hom] {
  all e: h.emap.Edge | e.(h.emap).src = e.src.(h.nmap) and e.(h.emap).tgt = e.tgt.(h.nmap)
}
-- The equation alone makes the ends of a mapped edge mapped: an edge has one source, and an
-- unmapped node maps to none. In SQL, the check must not let a missing row (NULL) pass the equation.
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
      e.(h1.emap).(h2.emap).src = e.src.(h1.nmap).(h2.nmap)
      e.(h1.emap).(h2.emap).tgt = e.tgt.(h1.nmap).(h2.nmap)
    }
}
check composePartial for 4 but exactly 2 Hom, 3 Graph expect 0
