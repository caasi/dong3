/-
The checks of tools/quiver/alloy/store.als that expect no counterexample, proved for every size:
`schemaGivesInside` (by the types, see below), `composeIsHom`, `mappedEdgeHasMappedEnds`,
`totalPartialIsValid` and `composePartial`. Of the runs, only `quotientMakesLoop` has a Lean instance.
Alloy checks `composeIsHom` and `composePartial` `for 4 but exactly 2 Hom, 3 Graph, 3 Edge`.

In Alloy, all nodes are in one universe, and `schema` keeps each map inside its two graphs.
Here a graph has its own types of nodes and edges, so `inside` holds by the types: a map cannot
name a node of another graph. A map row is an `Option`, because the primary key (hom, from) gives "lone".

An edge has a sort (#167). The checks of the sort that expect no counterexample are proved too:
`directedKeepsOrder`, `homKeepsSort` and `endOrderHasNoMeaning`. Of the runs of the sort, only
`undirectedSwaps` has a Lean instance.
-/

namespace Store

/-- The sort of an edge. An undirected edge is between `src` and `tgt`: their order has no meaning. -/
inductive EdgeSort where
  | directed
  | undirected
  deriving DecidableEq

structure Graph where
  V : Type
  E : Type
  src : E → V
  tgt : E → V
  sort : E → EdgeSort

structure Hom (G H : Graph) where
  nmap : G.V → Option H.V
  emap : G.E → Option H.E

namespace Hom

/-- `keeps`: the image `e'` of the edge `e` has the sort of `e`, and its ends are the images of the ends
of `e`. For an undirected edge, the ends match in either order. -/
def Keeps {G H : Graph} (h : Hom G H) (e : G.E) (e' : H.E) : Prop :=
  H.sort e' = G.sort e ∧
    ((h.nmap (G.src e) = some (H.src e') ∧ h.nmap (G.tgt e) = some (H.tgt e')) ∨
      (G.sort e = .undirected ∧ h.nmap (G.src e) = some (H.tgt e') ∧ h.nmap (G.tgt e) = some (H.src e')))

/-- `partialPreserves`: each mapped edge goes to an edge of its sort between the images of its ends. -/
def Preserves {G H : Graph} (h : Hom G H) : Prop :=
  ∀ e e', h.emap e = some e' → h.Keeps e e'

/-- `total`: every node and every edge of the domain is mapped. -/
def Total {G H : Graph} (h : Hom G H) : Prop :=
  (∀ v, (h.nmap v).isSome) ∧ (∀ e, (h.emap e).isSome)

/-- `preserves` of the total case, as Alloy writes it: each edge has an image, and the image keeps it. -/
def PreservesTotal {G H : Graph} (h : Hom G H) : Prop :=
  ∀ e, ∃ e', h.emap e = some e' ∧ h.Keeps e e'

def Valid {G H : Graph} (h : Hom G H) : Prop := h.Total ∧ h.PreservesTotal

/-- The composite is the relational join: Option.bind. -/
def comp {G H K : Graph} (h1 : Hom G H) (h2 : Hom H K) : Hom G K :=
  ⟨fun v => (h1.nmap v).bind h2.nmap, fun e => (h1.emap e).bind h2.emap⟩

def id (G : Graph) : Hom G G := ⟨some, some⟩

/-- `mappedEdgeHasMappedEnds`. -/
theorem mappedEdgeHasMappedEnds {G H : Graph} (h : Hom G H) (hp : h.Preserves)
    (e : G.E) (e' : H.E) (he : h.emap e = some e') :
    (h.nmap (G.src e)).isSome ∧ (h.nmap (G.tgt e)).isSome := by
  obtain ⟨_, ⟨hs, ht⟩ | ⟨_, hs, ht⟩⟩ := hp e e' he <;> simp [hs, ht]

/-- `homKeepsSort`: a directed edge has no undirected image, and an undirected edge has no directed image. -/
theorem homKeepsSort {G H : Graph} (h : Hom G H) (hp : h.Preserves)
    (e : G.E) (e' : H.E) (he : h.emap e = some e') : H.sort e' = G.sort e :=
  (hp e e' he).1

/-- `directedKeepsOrder`: the swap is for an undirected edge only. -/
theorem directedKeepsOrder {G H : Graph} (h : Hom G H) (hp : h.Preserves)
    (e : G.E) (e' : H.E) (he : h.emap e = some e') (d : G.sort e = .directed) :
    h.nmap (G.src e) = some (H.src e') ∧ h.nmap (G.tgt e) = some (H.tgt e') := by
  obtain ⟨_, hk | ⟨u, _⟩⟩ := hp e e' he
  · exact hk
  · rw [d] at u; cases u

/-- `endOrderHasNoMeaning`: the image that keeps an undirected edge also keeps the edge with its two ends
exchanged, so the store can hold either order. The conclusion is `Keeps` with `G.src e` and `G.tgt e`
exchanged, written out: when `Keeps` changes, change this statement with it. -/
theorem endOrderHasNoMeaning {G H : Graph} (h : Hom G H) (e : G.E) (e' : H.E)
    (u : G.sort e = .undirected) (hk : h.Keeps e e') :
    H.sort e' = G.sort e ∧
      ((h.nmap (G.tgt e) = some (H.src e') ∧ h.nmap (G.src e) = some (H.tgt e')) ∨
        (G.sort e = .undirected ∧ h.nmap (G.tgt e) = some (H.tgt e') ∧ h.nmap (G.src e) = some (H.src e'))) := by
  obtain ⟨hs, ⟨a, b⟩ | ⟨_, a, b⟩⟩ := hk
  · exact ⟨hs, Or.inr ⟨u, b, a⟩⟩
  · exact ⟨hs, Or.inl ⟨b, a⟩⟩

/-- `composePartial`. -/
theorem composePartial {G H K : Graph} (h1 : Hom G H) (h2 : Hom H K)
    (p1 : h1.Preserves) (p2 : h2.Preserves) : (h1.comp h2).Preserves := by
  intro e e'' he
  simp only [comp, Option.bind_eq_some_iff] at he
  obtain ⟨e', he1, he2⟩ := he
  obtain ⟨k1, o1⟩ := p1 e e' he1
  obtain ⟨k2, o2⟩ := p2 e' e'' he2
  refine ⟨k2.trans k1, ?_⟩
  simp only [comp, Option.bind_eq_some_iff]
  -- Each map keeps the order of the ends or exchanges it: four cases. An exchange needs an undirected edge.
  obtain ⟨s1, t1⟩ | ⟨u1, s1, t1⟩ := o1 <;> obtain ⟨s2, t2⟩ | ⟨u2, s2, t2⟩ := o2
  · exact Or.inl ⟨⟨_, s1, s2⟩, ⟨_, t1, t2⟩⟩
  · exact Or.inr ⟨k1 ▸ u2, ⟨_, s1, s2⟩, ⟨_, t1, t2⟩⟩
  · exact Or.inr ⟨u1, ⟨_, s1, t2⟩, ⟨_, t1, s2⟩⟩
  · exact Or.inl ⟨⟨_, s1, t2⟩, ⟨_, t1, s2⟩⟩

/-- `totalPartialIsValid`: a total partial homomorphism is a homomorphism. -/
theorem totalPartialIsValid {G H : Graph} (h : Hom G H) (p : h.Preserves) (t : h.Total) : h.Valid := by
  refine ⟨t, fun e => ?_⟩
  obtain ⟨e', he⟩ := Option.isSome_iff_exists.mp (t.2 e)
  exact ⟨e', he, p e e' he⟩

/-- The converse: a homomorphism preserves in the partial sense. -/
theorem validPreserves {G H : Graph} (h : Hom G H) (v : h.Valid) : h.Preserves := by
  intro e e' he
  obtain ⟨f, hf, k⟩ := v.2 e
  rw [he] at hf
  cases hf
  exact k

/-- `composeIsHom`, for every size. -/
theorem composeIsHom {G H K : Graph} (h1 : Hom G H) (h2 : Hom H K)
    (v1 : h1.Valid) (v2 : h2.Valid) : (h1.comp h2).Valid := by
  apply totalPartialIsValid _ (composePartial _ _ (validPreserves _ v1) (validPreserves _ v2))
  constructor
  · intro v
    obtain ⟨w, hw⟩ := Option.isSome_iff_exists.mp (v1.1.1 v)
    simp [comp, hw, v2.1.1 w]
  · intro e
    obtain ⟨w, hw⟩ := Option.isSome_iff_exists.mp (v1.1.2 e)
    simp [comp, hw, v2.1.2 w]

/-! Laws that the Alloy model does not check: graphs and partial homomorphisms form a category. -/

theorem comp_assoc {G H K L : Graph} (a : Hom G H) (b : Hom H K) (c : Hom K L) :
    (a.comp b).comp c = a.comp (b.comp c) := by
  simp only [comp, Option.bind_assoc]

theorem id_comp {G H : Graph} (h : Hom G H) : (id G).comp h = h := by
  cases h; simp [comp, id]

theorem comp_id {G H : Graph} (h : Hom G H) : h.comp (id H) = h := by
  cases h; simp [comp, id]

theorem id_valid (G : Graph) : (id G).Valid := by
  refine ⟨⟨fun _ => rfl, fun _ => rfl⟩, fun e => ⟨e, rfl, rfl, Or.inl ⟨rfl, rfl⟩⟩⟩

end Hom

/-! `quotientMakesLoop` (an Alloy `run`): Lean needs the instance written out, then checks it. -/

/-- Two nodes and one directed edge between them. -/
def Two : Graph := ⟨Bool, Unit, fun _ => false, fun _ => true, fun _ => .directed⟩
/-- One node and a directed loop. -/
def Loop : Graph := ⟨Unit, Unit, fun _ => (), fun _ => (), fun _ => .directed⟩
def quotient : Hom Two Loop := ⟨fun _ => some (), fun _ => some ()⟩

theorem quotientMakesLoop :
    quotient.Valid ∧ Two.src () ≠ Two.tgt () ∧ Loop.src () = Loop.tgt () := by
  refine ⟨⟨⟨fun _ => rfl, fun _ => rfl⟩, fun _ => ⟨(), rfl, rfl, Or.inl ⟨rfl, rfl⟩⟩⟩, Bool.false_ne_true, rfl⟩

/-! `undirectedSwaps` (an Alloy `run`): the map that exchanges the two nodes of an undirected edge is a
homomorphism, and it is not one when the edge is directed. -/

/-- Two nodes and one undirected edge between them. -/
def Pair : Graph := ⟨Bool, Unit, fun _ => false, fun _ => true, fun _ => .undirected⟩
def swapPair : Hom Pair Pair := ⟨fun (v : Bool) => some (!v), some⟩
def swapTwo : Hom Two Two := ⟨fun (v : Bool) => some (!v), some⟩

theorem undirectedSwaps : swapPair.Valid := by
  refine ⟨⟨fun _ => rfl, fun _ => rfl⟩, fun _ => ⟨(), rfl, rfl, Or.inr ⟨rfl, rfl, rfl⟩⟩⟩

theorem directedDoesNotSwap : ¬ swapTwo.Preserves := by
  intro p
  obtain ⟨_, ⟨s, _⟩ | ⟨u, _⟩⟩ := p () () rfl
  · cases s
  · cases u

end Store
