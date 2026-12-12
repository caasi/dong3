/-
Q3 of tools/quiver/alloy/versions.als (`pinnedStaysValid`), proved for every size.
Alloy checks it `for 4`. This proof holds for any number of graphs, keys, rows and versions.
Q1 and `undoKeepsHomsOfTarget` of versions.als have no proof here.

Versions are Nat (Alloy: util/ordering[Ver]). A set of rows is a predicate on a row type.
A "lone" relation is an `Option`. A quantifier over rows names its set of rows: a `∀ r` over the
row type also covers rows that do not exist, and then a write rule can be impossible to satisfy.
`writeSatisfiable` shows that the hypotheses of `pinnedStaysValid` hold together for a store.

The proof of Q3 does not use two clauses of `write`: `frm < n` for an old row, and `u < n` for the
old end of an old row. Alloy agrees: without the two clauses, `check pinnedStaysValid for 6` finds no
counterexample. The model keeps the two clauses, as versions.als does.
-/

namespace Versions

variable {G K E : Type}   -- graphs, node ids (Key), edge ids (EKey)

/-- `id` gives the row an identity, as an Alloy atom has: two rows can agree on every other field. -/
structure NodeRow (G K : Type) where
  id : Nat
  g : G
  frm : Nat
  key : K

structure EdgeRow (G K E : Type) where
  id : Nat
  g : G
  frm : Nat
  ekey : E
  src : K
  tgt : K

/-- `alive[r, up, v]`: from ≤ v, and no end or v < end. -/
def alive (frm : Nat) (up : Option Nat) (v : Nat) : Prop :=
  frm ≤ v ∧ ∀ u, up = some u → v < u

/-- A view of the store as a reader sees it: which rows exist, and the end of each one. -/
structure Rows (G K E : Type) where
  memN : NodeRow G K → Prop
  memE : EdgeRow G K E → Prop
  upN  : NodeRow G K → Option Nat
  upE  : EdgeRow G K E → Option Nat

/-- `nodes[rs, up, gr, v]` and `edges[rs, up, gr, v]`. -/
def Rows.nodes (rs : Rows G K E) (gr : G) (v : Nat) (r : NodeRow G K) : Prop :=
  rs.memN r ∧ r.g = gr ∧ alive r.frm (rs.upN r) v
def Rows.edges (rs : Rows G K E) (gr : G) (v : Nat) (r : EdgeRow G K E) : Prop :=
  rs.memE r ∧ r.g = gr ∧ alive r.frm (rs.upE r) v

structure Hom (G K E : Type) where
  dom : G
  dv  : Nat
  cod : G
  cv  : Nat
  nmap : K → Option K
  emap : E → Option E

/-- `mapValid[h, rs, up, d, c]`, clause by clause. -/
def mapValid (h : Hom G K E) (rs : Rows G K E) (d c : Nat) : Prop :=
  (∀ k k', h.nmap k = some k' →
      (∃ r, rs.nodes h.dom d r ∧ r.key = k) ∧ (∃ r, rs.nodes h.cod c r ∧ r.key = k')) ∧
  (∀ k k', h.emap k = some k' →
      (∃ r, rs.edges h.dom d r ∧ r.ekey = k) ∧ (∃ r, rs.edges h.cod c r ∧ r.ekey = k')) ∧
  (∀ x y, rs.edges h.dom d x → rs.edges h.cod c y → h.emap x.ekey = some y.ekey →
      h.nmap x.src = some y.src ∧ h.nmap x.tgt = some y.tgt)

/-- `write[old, up0, n]` for one row: `isOld` says whether it is in `old`. -/
def writeRow (isOld : Prop) (frm : Nat) (up0 upto : Option Nat) (n : Nat) : Prop :=
  (isOld → frm < n ∧ (upto = up0 ∨ (up0 = none ∧ upto = some n))) ∧
  (isOld → ∀ u, up0 = some u → u < n) ∧
  (¬ isOld → frm = n)

/-- The key step: before n, a row is alive after the write iff it was an old row alive before. -/
theorem alive_write {isOld : Prop} {frm n v : Nat} {up0 upto : Option Nat}
    (hw : writeRow isOld frm up0 upto n) (hv : v < n) :
    alive frm upto v ↔ (isOld ∧ alive frm up0 v) := by
  obtain ⟨hOld, -, hNew⟩ := hw
  constructor
  · intro ⟨hf, hu⟩
    by_cases ho : isOld
    · refine ⟨ho, hf, ?_⟩
      rcases (hOld ho).2 with h | ⟨h0, -⟩
      · exact h ▸ hu
      · simp [h0]
    · have := hNew ho; omega
  · intro ⟨ho, hf, hu⟩
    refine ⟨hf, ?_⟩
    rcases (hOld ho).2 with h | ⟨-, h⟩
    · exact h ▸ hu
    · intro u hu'; rw [h] at hu'; cases hu'; exact hv

/-- `write[old, up0, n]` for the rows that exist after the write (Alloy: `Row`), with `old ⊆ Row`.
`old` gives the rows before the write and their ends (up0). `new` gives all rows and their ends (upto). -/
structure Write (old new : Rows G K E) (n : Nat) : Prop where
  subN : ∀ r, old.memN r → new.memN r
  subE : ∀ r, old.memE r → new.memE r
  wN : ∀ r, new.memN r → writeRow (old.memN r) r.frm (old.upN r) (new.upN r) n
  wE : ∀ r, new.memE r → writeRow (old.memE r) r.frm (old.upE r) (new.upE r) n

/-- Before n, a write leaves the node rows of a read the same. -/
theorem nodes_write {old new : Rows G K E} {n : Nat} (w : Write old new n) (gr : G) {v : Nat} (hv : v < n) :
    new.nodes gr v = old.nodes gr v := by
  funext r
  apply propext
  constructor
  · rintro ⟨hm, hg, ha⟩
    obtain ⟨ho, ha'⟩ := (alive_write (w.wN r hm) hv).mp ha
    exact ⟨ho, hg, ha'⟩
  · rintro ⟨ho, hg, ha⟩
    exact ⟨w.subN r ho, hg, (alive_write (w.wN r (w.subN r ho)) hv).mpr ⟨ho, ha⟩⟩

/-- Before n, a write leaves the edge rows of a read the same. -/
theorem edges_write {old new : Rows G K E} {n : Nat} (w : Write old new n) (gr : G) {v : Nat} (hv : v < n) :
    new.edges gr v = old.edges gr v := by
  funext r
  apply propext
  constructor
  · rintro ⟨hm, hg, ha⟩
    obtain ⟨ho, ha'⟩ := (alive_write (w.wE r hm) hv).mp ha
    exact ⟨ho, hg, ha'⟩
  · rintro ⟨ho, hg, ha⟩
    exact ⟨w.subE r ho, hg, (alive_write (w.wE r (w.subE r ho)) hv).mpr ⟨ho, ha⟩⟩

/-- `pinnedStaysValid`, for every size. -/
theorem pinnedStaysValid (h : Hom G K E) (old new : Rows G K E) (n : Nat) (w : Write old new n)
    (hd : h.dv < n) (hc : h.cv < n) (valid : mapValid h old h.dv h.cv) :
    mapValid h new h.dv h.cv := by
  unfold mapValid at *
  rw [nodes_write w _ hd, nodes_write w _ hc, edges_write w _ hd, edges_write w _ hc]
  exact valid

/-- The hypotheses of `pinnedStaysValid` hold together: one graph with a node a and a loop e on it,
and the identity hom at version 0. The write at version 1 ends a and e, and adds a node b and a loop
f on b. Each set names its rows by id, so it does not hold every value of the row type. -/
theorem writeSatisfiable : ∃ (h : Hom Unit Nat Nat) (old new : Rows Unit Nat Nat),
    Write old new 1 ∧ h.dv < 1 ∧ h.cv < 1 ∧ mapValid h old h.dv h.cv ∧
    (∃ r, new.memN r ∧ ¬ old.memN r) ∧ (∃ r, new.memE r ∧ ¬ old.memE r) := by
  let a : NodeRow Unit Nat := ⟨0, (), 0, 0⟩
  let b : NodeRow Unit Nat := ⟨1, (), 1, 1⟩
  let e : EdgeRow Unit Nat Nat := ⟨0, (), 0, 0, 0, 0⟩
  let f : EdgeRow Unit Nat Nat := ⟨1, (), 1, 1, 1, 1⟩
  let old : Rows Unit Nat Nat := ⟨(· = a), (· = e), fun _ => none, fun _ => none⟩
  let new : Rows Unit Nat Nat :=
    ⟨fun r => r = a ∨ r = b, fun r => r = e ∨ r = f,
     fun r => if r.id = 0 then some 1 else none, fun r => if r.id = 0 then some 1 else none⟩
  let h : Hom Unit Nat Nat := ⟨(), 0, (), 0, fun k => if k = 0 then some 0 else none,
    fun k => if k = 0 then some 0 else none⟩
  refine ⟨h, old, new, ⟨?_, ?_, ?_, ?_⟩, Nat.zero_lt_one, Nat.zero_lt_one, ?_, ⟨b, Or.inr rfl, ?_⟩,
    ⟨f, Or.inr rfl, ?_⟩⟩
  · intro r hr; exact Or.inl hr
  · intro r hr; exact Or.inl hr
  · rintro r (rfl | rfl) <;> simp [writeRow, old, new, a, b]
  · rintro r (rfl | rfl) <;> simp [writeRow, old, new, e, f]
  · refine ⟨?_, ?_, ?_⟩
    · intro k k' hk
      by_cases h0 : k = 0
      · subst h0; simp [h] at hk; subst hk
        exact ⟨⟨a, ⟨rfl, rfl, Nat.le_refl 0, by simp [old]⟩, rfl⟩, ⟨a, ⟨rfl, rfl, Nat.le_refl 0, by simp [old]⟩, rfl⟩⟩
      · simp [h, h0] at hk
    · intro k k' hk
      by_cases h0 : k = 0
      · subst h0; simp [h] at hk; subst hk
        exact ⟨⟨e, ⟨rfl, rfl, Nat.le_refl 0, by simp [old]⟩, rfl⟩, ⟨e, ⟨rfl, rfl, Nat.le_refl 0, by simp [old]⟩, rfl⟩⟩
      · simp [h, h0] at hk
    · rintro x y ⟨rfl, -⟩ ⟨rfl, -⟩ -
      simp [h, e]
  · simp [old, a, b]
  · simp [old, e, f]

end Versions
