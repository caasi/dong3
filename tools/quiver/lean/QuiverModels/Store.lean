/-
The checks of tools/quiver/alloy/store.als that expect no counterexample, proved for every size:
`schemaGivesInside` (by the types, see below), `composeIsHom`, `mappedEdgeHasMappedEnds`,
`totalPartialIsValid` and `composePartial`. Of the runs, only `quotientMakesLoop` has a Lean instance.
Alloy checks `composeIsHom` and `composePartial` `for 4 but exactly 2 Hom, 3 Graph`.

In Alloy, all nodes are in one universe, and `schema` keeps each map inside its two graphs.
Here a graph has its own types of nodes and edges, so `inside` holds by the types: a map cannot
name a node of another graph. A map row is an `Option`, because the primary key (hom, from) gives "lone".
-/

namespace Store

structure Graph where
  V : Type
  E : Type
  src : E → V
  tgt : E → V

structure Hom (G H : Graph) where
  nmap : G.V → Option H.V
  emap : G.E → Option H.E

namespace Hom

/-- `partialPreserves`: each mapped edge goes to an edge between the images of its ends. -/
def Preserves {G H : Graph} (h : Hom G H) : Prop :=
  ∀ e e', h.emap e = some e' → h.nmap (G.src e) = some (H.src e') ∧ h.nmap (G.tgt e) = some (H.tgt e')

/-- `total`: every node and every edge of the domain is mapped. -/
def Total {G H : Graph} (h : Hom G H) : Prop :=
  (∀ v, (h.nmap v).isSome) ∧ (∀ e, (h.emap e).isSome)

/-- `preserves` of the total case, as Alloy writes it: e.(emap).src = e.src.(nmap). -/
def PreservesTotal {G H : Graph} (h : Hom G H) : Prop :=
  ∀ e, (h.emap e).map H.src = h.nmap (G.src e) ∧ (h.emap e).map H.tgt = h.nmap (G.tgt e)

def Valid {G H : Graph} (h : Hom G H) : Prop := h.Total ∧ h.PreservesTotal

/-- The composite is the relational join: Option.bind. -/
def comp {G H K : Graph} (h1 : Hom G H) (h2 : Hom H K) : Hom G K :=
  ⟨fun v => (h1.nmap v).bind h2.nmap, fun e => (h1.emap e).bind h2.emap⟩

def id (G : Graph) : Hom G G := ⟨some, some⟩

/-- `mappedEdgeHasMappedEnds`. -/
theorem mappedEdgeHasMappedEnds {G H : Graph} (h : Hom G H) (hp : h.Preserves)
    (e : G.E) (e' : H.E) (he : h.emap e = some e') :
    (h.nmap (G.src e)).isSome ∧ (h.nmap (G.tgt e)).isSome := by
  obtain ⟨hs, ht⟩ := hp e e' he
  simp [hs, ht]

/-- `composePartial`. -/
theorem composePartial {G H K : Graph} (h1 : Hom G H) (h2 : Hom H K)
    (p1 : h1.Preserves) (p2 : h2.Preserves) : (h1.comp h2).Preserves := by
  intro e e'' he
  simp only [comp, Option.bind_eq_some_iff] at he ⊢
  obtain ⟨e', he1, he2⟩ := he
  obtain ⟨s1, t1⟩ := p1 e e' he1
  obtain ⟨s2, t2⟩ := p2 e' e'' he2
  exact ⟨⟨_, s1, s2⟩, ⟨_, t1, t2⟩⟩

/-- `totalPartialIsValid`: a total partial homomorphism is a homomorphism. -/
theorem totalPartialIsValid {G H : Graph} (h : Hom G H) (p : h.Preserves) (t : h.Total) : h.Valid := by
  refine ⟨t, fun e => ?_⟩
  obtain ⟨e', he⟩ := Option.isSome_iff_exists.mp (t.2 e)
  obtain ⟨s, tg⟩ := p e e' he
  simp [he, s, tg]

/-- The converse: a homomorphism preserves in the partial sense. -/
theorem validPreserves {G H : Graph} (h : Hom G H) (v : h.Valid) : h.Preserves := by
  intro e e' he
  obtain ⟨s, t⟩ := v.2 e
  rw [he] at s t
  exact ⟨s.symm, t.symm⟩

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
  refine ⟨⟨fun _ => rfl, fun _ => rfl⟩, fun _ => ⟨rfl, rfl⟩⟩

end Hom

/-! `quotientMakesLoop` (an Alloy `run`): Lean needs the instance written out, then checks it. -/

/-- Two nodes and one edge between them. -/
def Two : Graph := ⟨Bool, Unit, fun _ => false, fun _ => true⟩
/-- One node and a loop. -/
def Loop : Graph := ⟨Unit, Unit, fun _ => (), fun _ => ()⟩
def quotient : Hom Two Loop := ⟨fun _ => some (), fun _ => some ()⟩

theorem quotientMakesLoop :
    quotient.Valid ∧ Two.src () ≠ Two.tgt () ∧ Loop.src () = Loop.tgt () := by
  refine ⟨⟨⟨fun _ => rfl, fun _ => rfl⟩, fun _ => ⟨rfl, rfl⟩⟩, Bool.false_ne_true, rfl⟩

end Store
