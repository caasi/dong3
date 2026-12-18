/-
The checks of tools/quiver/alloy/views.als that expect no counterexample, proved for every size:
`viewWellFormed`, `writeKeepsView`, `namesWellFormed`, `undoCopyIsLegal` (with `copyViewRules`) and
`refreshFollowsRules`.
The checks that expect a counterexample have no Lean counterpart. The rows and the write come from Versions:
`Versions.writeSatisfiable` shows that the write hypothesis of Q1b can hold.
-/
import QuiverModels.Versions

namespace Views
open Versions

variable {G K E P N W : Type}   -- graphs, node ids, edge ids, positions, names, view ids

/-- `keysIn[rs, up, gr, v]`: the node ids of graph gr at version v. -/
def keys (rs : Rows G K E) (gr : G) (v : Nat) (k : K) : Prop := ∃ r, rs.nodes gr v r ∧ r.key = k

/-- A view: made by the commit `made`, pinned to version `ver` (Alloy: at) of graph `vg`. -/
structure View (G K P : Type) where
  vg : G
  ver : Nat
  made : Nat
  ids : K → Prop
  pos : K → Option P

def viewRules (rs : Rows G K E) (w : View G K P) : Prop :=
  w.ver ≤ w.made ∧ (∀ k, w.ids k → keys rs w.vg w.ver k) ∧ (∀ k p, w.pos k = some p → w.ids k)

/-- The edges of its version whose two ends are in the view. -/
def viewEdges (rs : Rows G K E) (w : View G K P) (e : EdgeRow G K E) : Prop :=
  rs.edges w.vg w.ver e ∧ w.ids e.src ∧ w.ids e.tgt

/-- Q1a `viewWellFormed`: true by the definition of viewEdges, with no rule at all. -/
theorem viewWellFormed (rs : Rows G K E) (w : View G K P) (e : EdgeRow G K E) (he : viewEdges rs w e) :
    w.ids e.src ∧ w.ids e.tgt := he.2

/-- Q1b `writeKeepsView`: a later write does not change the node ids of a view's version. -/
theorem writeKeepsView (old new : Rows G K E) (n : Nat) (wr : Write old new n) (w : View G K P) (hw : w.ver < n) :
    keys new w.vg w.ver = keys old w.vg w.ver := by
  unfold keys; rw [nodes_write wr _ hw]

/-- The edges of a view do not change either (Alloy does not check this one). -/
theorem writeKeepsViewEdges (old new : Rows G K E) (n : Nat) (wr : Write old new n) (w : View G K P)
    (hw : w.ver < n) :
    viewEdges new w = viewEdges old w := by
  unfold viewEdges; rw [edges_write wr _ hw]

/-- A name row: from the commit that moved it there, up to the next move. -/
structure NameRow (G N W : Type) where
  ng : G
  name : N
  view : W
  nfrom : Nat
  nupto : Option Nat

/-- What the store knows of a view id: its graph and the commit that made it. -/
structure ViewInfo (G W : Type) where
  vg : W → G
  made : W → Nat

def rowRules (vi : ViewInfo G W) (r : NameRow G N W) : Prop :=
  (∀ u, r.nupto = some u → r.nfrom < u) ∧ vi.vg r.view = r.ng ∧ vi.made r.view ≤ r.nfrom

def noOverlap (mem : NameRow G N W → Prop) : Prop :=
  ∀ a b, mem a → mem b → a ≠ b → a.ng = b.ng → a.name = b.name →
    ¬ ∃ v, alive a.nfrom a.nupto v ∧ alive b.nfrom b.nupto v

/-- Q2a `namesWellFormed`: at each version a name has at most one row, and its view is of its graph and exists. -/
theorem namesWellFormed (vi : ViewInfo G W) (mem : NameRow G N W → Prop)
    (rules : ∀ r, mem r → rowRules vi r) (no : noOverlap mem) (v : Nat) :
    (∀ a b, mem a → mem b → a.ng = b.ng → a.name = b.name →
        alive a.nfrom a.nupto v → alive b.nfrom b.nupto v → a = b) ∧
    (∀ r, mem r → alive r.nfrom r.nupto v → vi.vg r.view = r.ng ∧ vi.made r.view ≤ v) := by
  constructor
  · intro a b ma mb hg hn va vb
    exact Classical.byContradiction fun hne => no a b ma mb hne hg hn ⟨v, va, vb⟩
  · intro r mr ha; have hf := ha.1
    obtain ⟨-, hg, hm⟩ := rules r mr
    exact ⟨hg, Nat.le_trans hm hf⟩

/-- Q2b `undoCopyIsLegal`, the name row: the copied row points to a new view id of the same graph, made by the
undo at u (#190). The Alloy check also has the time t < u at which the old row was alive: the copied view is
made at u, so the row needs no t. The view needs it: `copyViewRules` has `w.made ≤ u`. -/
theorem undoCopyIsLegal (vi : ViewInfo G W) (old copy : NameRow G N W) (u : Nat)
    (ro : rowRules vi old) (hf : copy.nfrom = u) (hvg : vi.vg copy.view = vi.vg old.view) (hm : vi.made copy.view = u)
    (hg : copy.ng = old.ng) :
    vi.vg copy.view = copy.ng ∧ vi.made copy.view ≤ copy.nfrom := by
  obtain ⟨-, sg, -⟩ := ro
  exact ⟨by rw [hvg, hg]; exact sg, by rw [hm, hf]; exact Nat.le_refl u⟩

/-- Q2b `undoCopyIsLegal`, the copied view: the old view with only `made` new keeps the view rules when the
old view was made before the undo. -/
theorem copyViewRules (rs : Rows G K E) (w : View G K P) (u : Nat) (hw : viewRules rs w) (hu : w.made ≤ u) :
    viewRules rs { w with made := u } := by
  obtain ⟨hv, hk, hp⟩ := hw
  exact ⟨Nat.le_trans hv hu, hk, hp⟩

/-- `refresh[old, new]`, with the domain restriction of pos written out. -/
def refresh (rs : Rows G K E) (old new : View G K P) : Prop :=
  new.vg = old.vg ∧ old.ver < new.ver ∧
  (∀ k, new.ids k ↔ old.ids k ∧ keys rs new.vg new.ver k) ∧
  (∀ k, new.ids k → new.pos k = old.pos k) ∧ (∀ k, ¬ new.ids k → new.pos k = none)

/-- Q3 `refreshFollowsRules`: it needs no rule of the old view, nor rowsWellFormed. -/
theorem refreshFollowsRules (rs : Rows G K E) (old new : View G K P) (h : refresh rs old new) :
    (∀ k, new.ids k → keys rs new.vg new.ver k) ∧ (∀ k p, new.pos k = some p → new.ids k) := by
  obtain ⟨-, -, hids, -, hnone⟩ := h
  refine ⟨fun k hk => ((hids k).mp hk).2, fun k p hp => ?_⟩
  exact Classical.byContradiction fun hn => by rw [hnone k hn] at hp; cases hp

end Views
