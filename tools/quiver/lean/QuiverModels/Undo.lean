/-
Q1 of tools/quiver/tla/Versions.tla (`UndoFindsAfter`), proved for every number of graphs and values,
and for every length of the log. TLC checks it with 2 sessions, 2 graphs, 2 values and MaxLog = 4.

The model has no sessions, no writers and no page. In the TLA+ model, they only remove steps (MayWrite)
or change other variables. Thus a proof without them covers more runs than the TLA+ model, not fewer.
For the same reason, the "do" step has no condition that some graph changes.
-/

namespace Undo

variable {G V : Type}

inductive Kind where
  | do_
  | undo (target : Nat)

structure Entry (G V : Type) where
  kind : Kind
  scope : G → Bool
  before : G → V
  after : G → V

abbrev Log (G V : Type) := List (Entry G V)

abbrev Undone (l : Log G V) (i : Nat) : Prop := ∃ j : Nat, ∃ e : Entry G V, l[j]? = some e ∧ e.kind = .undo i
abbrev Live (l : Log G V) (i : Nat) : Prop := (∃ e : Entry G V, l[i]? = some e ∧ e.kind = .do_) ∧ ¬ Undone l i
/-- A live task that wrote graph g. -/
abbrev LiveOn (l : Log G V) (g : G) (i : Nat) : Prop := Live l i ∧ ∃ e : Entry G V, l[i]? = some e ∧ e.scope g = true
/-- `LatestOn(g) = c`, with c ≠ 0. -/
abbrev IsLatest (l : Log G V) (g : G) (c : Nat) : Prop := LiveOn l g c ∧ ∀ j, LiveOn l g j → j ≤ c

/-- The steps. `Guard` is a parameter, as in the TLA+ model. -/
inductive Reachable (v0 : V) (Guard : Prop) : Log G V → (G → V) → Prop where
  | init : Reachable v0 Guard [] (fun _ => v0)
  | do_ {l content} (sc : G → Bool) (v : G → V) :
      Reachable v0 Guard l content →
      Reachable v0 Guard (l ++ [⟨.do_, sc, content, v⟩]) (fun g => if sc g then v g else content g)
  | undo {l content} (g : G) (c : Nat) (ec : Entry G V) :
      Reachable v0 Guard l content → l[c]? = some ec → IsLatest l g c →
      (Guard → ∀ h, ec.scope h = true → IsLatest l h c) →
      Reachable v0 Guard (l ++ [⟨.undo c, ec.scope, content, ec.before⟩])
        (fun h => if ec.scope h then ec.before h else content h)

/-! Lookups in a log after an append. -/

theorem lt_of_get {l : Log G V} {i : Nat} {e : Entry G V} (h : l[i]? = some e) : i < l.length := by
  rcases Nat.lt_or_ge i l.length with hi | hi
  · exact hi
  · rw [List.getElem?_eq_none hi] at h; cases h

theorem get_snoc {l : Log G V} {e x : Entry G V} {i : Nat} :
    (l ++ [e])[i]? = some x ↔ l[i]? = some x ∨ (i = l.length ∧ x = e) := by
  rcases Nat.lt_trichotomy i l.length with hi | hi | hi
  · rw [List.getElem?_append_left hi]
    exact ⟨Or.inl, fun h => h.elim id (fun ⟨h1, _⟩ => absurd h1 (Nat.ne_of_lt hi))⟩
  · subst hi; simp [eq_comm]
  · have h1 : (l ++ [e])[i]? = none := List.getElem?_eq_none (by simp; omega)
    have h2 : l[i]? = none := List.getElem?_eq_none (by omega)
    rw [h1, h2]; simp; omega

/-! The invariant. -/

/-- W: each undo entry took back a "do" entry of the same scope, and found the content that it made (Q1). -/
abbrev W (l : Log G V) : Prop :=
  ∀ (j : Nat) (e : Entry G V) (t : Nat), l[j]? = some e → e.kind = .undo t →
    ∃ et : Entry G V, l[t]? = some et ∧ et.kind = .do_ ∧ et.scope = e.scope ∧ ∀ h, e.scope h = true → e.before h = et.after h

/-- A: the head content of each graph is what its latest live task made, or the start value. -/
abbrev A (v0 : V) (l : Log G V) (content : G → V) : Prop :=
  ∀ g, (∃ c, ∃ ec : Entry G V, IsLatest l g c ∧ l[c]? = some ec ∧ content g = ec.after g) ∨
       ((∀ j, ¬ LiveOn l g j) ∧ content g = v0)

/-- B: a live task found, on each graph it wrote, what the latest live task before it made, or the start value. -/
abbrev B (v0 : V) (l : Log G V) : Prop :=
  ∀ (d : Nat) (ed : Entry G V) (g : G), Live l d → l[d]? = some ed → ed.scope g = true →
    (∃ c, ∃ ec : Entry G V, LiveOn l g c ∧ c < d ∧ (∀ j, LiveOn l g j → j < d → j ≤ c) ∧ l[c]? = some ec ∧ ed.before g = ec.after g) ∨
    ((∀ j, LiveOn l g j → ¬ j < d) ∧ ed.before g = v0)

theorem undone_lt {l : Log G V} (w : W l) {i : Nat} (h : Undone l i) : i < l.length := by
  obtain ⟨j, e, hj, hk⟩ := h
  obtain ⟨et, ht, -⟩ := w j e i hj hk
  exact lt_of_get ht

theorem undone_snoc {l : Log G V} {e : Entry G V} {i : Nat} :
    Undone (l ++ [e]) i ↔ Undone l i ∨ e.kind = .undo i := by
  constructor
  · intro ⟨j, x, hj, hk⟩
    rcases get_snoc.mp hj with h | ⟨-, rfl⟩
    · exact Or.inl ⟨j, x, h, hk⟩
    · exact Or.inr hk
  · intro h
    rcases h with ⟨j, x, hj, hk⟩ | hk
    · exact ⟨j, x, get_snoc.mpr (Or.inl hj), hk⟩
    · exact ⟨l.length, e, get_snoc.mpr (Or.inr ⟨rfl, rfl⟩), hk⟩

theorem writes_snoc {l : Log G V} {e : Entry G V} {i : Nat} {g : G} :
    (∃ x : Entry G V, (l ++ [e])[i]? = some x ∧ x.scope g = true) ↔
      (∃ x : Entry G V, l[i]? = some x ∧ x.scope g = true) ∨ (i = l.length ∧ e.scope g = true) := by
  constructor
  · intro ⟨x, hx, hs⟩
    rcases get_snoc.mp hx with h | ⟨hi, rfl⟩
    · exact Or.inl ⟨x, h, hs⟩
    · exact Or.inr ⟨hi, hs⟩
  · intro h
    rcases h with ⟨x, hx, hs⟩ | ⟨hi, hs⟩
    · exact ⟨x, get_snoc.mpr (Or.inl hx), hs⟩
    · exact ⟨e, get_snoc.mpr (Or.inr ⟨hi, rfl⟩), hs⟩

/-- After a "do": the live tasks are the old ones and the new one. -/
theorem live_do {l : Log G V} (w : W l) {sc : G → Bool} {b a : G → V} {i : Nat} :
    Live (l ++ [⟨.do_, sc, b, a⟩]) i ↔ Live l i ∨ i = l.length := by
  unfold Live
  rw [undone_snoc]
  constructor
  · intro ⟨⟨x, hx, hk⟩, hu⟩
    rcases get_snoc.mp hx with h | ⟨hi, -⟩
    · exact Or.inl ⟨⟨x, h, hk⟩, fun hu' => hu (Or.inl hu')⟩
    · exact Or.inr hi
  · intro h
    rcases h with ⟨⟨x, hx, hk⟩, hu⟩ | hi
    · exact ⟨⟨x, get_snoc.mpr (Or.inl hx), hk⟩, fun h => h.elim hu (fun h => nomatch h)⟩
    · refine ⟨⟨_, get_snoc.mpr (Or.inr ⟨hi, rfl⟩), rfl⟩, fun h => h.elim (fun hu => ?_) (fun h => nomatch h)⟩
      have := undone_lt w hu; omega

theorem liveOn_do {l : Log G V} (w : W l) {sc : G → Bool} {b a : G → V} {g : G} {i : Nat} :
    LiveOn (l ++ [⟨.do_, sc, b, a⟩]) g i ↔ LiveOn l g i ∨ (i = l.length ∧ sc g = true) := by
  unfold LiveOn
  rw [live_do w, writes_snoc]
  constructor
  · intro ⟨hl, hw⟩
    rcases hw with hw | hw
    · rcases hl with hl | hi
      · exact Or.inl ⟨hl, hw⟩
      · obtain ⟨x, hx, -⟩ := hw; have := lt_of_get hx; omega
    · exact Or.inr hw
  · intro h
    rcases h with ⟨hl, hw⟩ | ⟨hi, hs⟩
    · exact ⟨Or.inl hl, Or.inl hw⟩
    · exact ⟨Or.inr hi, Or.inr ⟨hi, hs⟩⟩

/-- After an undo of c: the live tasks are the old ones without c. -/
theorem live_undo {l : Log G V} {c : Nat} {sc : G → Bool} {b a : G → V} {i : Nat} :
    Live (l ++ [⟨.undo c, sc, b, a⟩]) i ↔ Live l i ∧ i ≠ c := by
  unfold Live
  rw [undone_snoc]
  constructor
  · intro ⟨⟨x, hx, hk⟩, hu⟩
    rcases get_snoc.mp hx with h | ⟨-, rfl⟩
    · refine ⟨⟨⟨x, h, hk⟩, fun hu' => hu (Or.inl hu')⟩, fun hic => hu (Or.inr ?_)⟩
      rw [hic]
    · cases hk
  · intro ⟨⟨⟨x, hx, hk⟩, hu⟩, hic⟩
    refine ⟨⟨x, get_snoc.mpr (Or.inl hx), hk⟩, fun h => h.elim hu (fun h => ?_)⟩
    cases h; exact hic rfl

theorem liveOn_undo {l : Log G V} {c : Nat} {sc : G → Bool} {b a : G → V} {g : G} {i : Nat} :
    LiveOn (l ++ [⟨.undo c, sc, b, a⟩]) g i ↔ LiveOn l g i ∧ i ≠ c := by
  unfold LiveOn
  rw [live_undo, writes_snoc]
  constructor
  · intro ⟨⟨hl, hic⟩, hw⟩
    rcases hw with hw | ⟨hi, -⟩
    · exact ⟨⟨hl, hw⟩, hic⟩
    · obtain ⟨⟨x, hx, -⟩, -⟩ := hl; have := lt_of_get hx; omega
  · intro ⟨⟨hl, hw⟩, hic⟩
    exact ⟨⟨hl, hic⟩, Or.inl hw⟩

theorem latest_unique {l : Log G V} {g : G} {c c' : Nat} (h : IsLatest l g c) (h' : IsLatest l g c') : c = c' :=
  Nat.le_antisymm (h'.2 c h.1) (h.2 c' h'.1)

/-- The invariant holds in each state that the steps reach, with the guard. -/
theorem inv (v0 : V) {l : Log G V} {content : G → V} (r : Reachable v0 True l content) :
    W l ∧ A v0 l content ∧ B v0 l := by
  induction r with
  | init =>
    refine ⟨fun j e t h => by simp at h, fun g => Or.inr ⟨fun j hj => ?_, rfl⟩, fun d ed g hd => ?_⟩
    · obtain ⟨⟨⟨x, hx, _⟩, _⟩, _⟩ := hj; simp at hx
    · obtain ⟨⟨x, hx, _⟩, _⟩ := hd; simp at hx
  | @do_ l content sc v _ ih =>
    obtain ⟨w, a, b⟩ := ih
    refine ⟨?_, ?_, ?_⟩
    · -- W: the new entry is not an undo; old entries keep their lookups.
      intro j e t hj hk
      rcases get_snoc.mp hj with hj | ⟨-, rfl⟩
      · obtain ⟨et, ht, h1, h2, h3⟩ := w j e t hj hk
        exact ⟨et, get_snoc.mpr (Or.inl ht), h1, h2, h3⟩
      · cases hk
    · -- A
      intro g
      by_cases hs : sc g = true
      · refine Or.inl ⟨l.length, _, ⟨liveOn_do w |>.mpr (Or.inr ⟨rfl, hs⟩), fun j hj => ?_⟩,
          get_snoc.mpr (Or.inr ⟨rfl, rfl⟩), by simp [hs]⟩
        rcases (liveOn_do w).mp hj with ⟨⟨⟨x, hx, -⟩, -⟩, -⟩ | ⟨hj, -⟩
        · exact Nat.le_of_lt (lt_of_get hx)
        · exact Nat.le_of_eq hj
      · have hc : (fun g => if sc g then v g else content g) g = content g := by simp [hs]
        rcases a g with ⟨c, ec, ⟨hl, hm⟩, hec, hv⟩ | ⟨hn, hv⟩
        · refine Or.inl ⟨c, ec, ⟨(liveOn_do w).mpr (Or.inl hl), fun j hj => ?_⟩,
            get_snoc.mpr (Or.inl hec), hc.trans hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨-, hs'⟩
          · exact hm j hj
          · exact absurd hs' hs
        · refine Or.inr ⟨fun j hj => ?_, hc.trans hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨-, hs'⟩
          · exact hn j hj
          · exact hs hs'
    · -- B
      intro d ed g hd hed hs
      rcases get_snoc.mp hed with hed | ⟨hdl, rfl⟩
      · have hdlt := lt_of_get hed
        have hd' : Live l d := ((live_do w).mp hd).resolve_right (by omega)
        rcases b d ed g hd' hed hs with ⟨c, ec, hc, hcd, hm, hec, hv⟩ | ⟨hn, hv⟩
        · refine Or.inl ⟨c, ec, (liveOn_do w).mpr (Or.inl hc), hcd, fun j hj hjd => ?_,
            get_snoc.mpr (Or.inl hec), hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨hj, -⟩
          · exact hm j hj hjd
          · omega
        · refine Or.inr ⟨fun j hj hjd => ?_, hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨hj, -⟩
          · exact hn j hj hjd
          · omega
      · -- the new task found the head content
        subst hdl
        rcases a g with ⟨c, ec, ⟨hl, hm⟩, hec, hv⟩ | ⟨hn, hv⟩
        · refine Or.inl ⟨c, ec, (liveOn_do w).mpr (Or.inl hl), lt_of_get hec, fun j hj hjd => ?_,
            get_snoc.mpr (Or.inl hec), hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨hj, -⟩
          · exact hm j hj
          · omega
        · refine Or.inr ⟨fun j hj hjd => ?_, hv⟩
          rcases (liveOn_do w).mp hj with hj | ⟨hj, -⟩
          · exact hn j hj
          · omega
  | @undo l content g0 c ec _ hec hlat guard ih =>
    obtain ⟨w, a, b⟩ := ih
    have guard := guard trivial
    have hclt := lt_of_get hec
    have hcdo : ec.kind = .do_ := by
      obtain ⟨⟨⟨x, hx, hk⟩, -⟩, -⟩ := hlat.1
      rw [hec] at hx; cases hx; exact hk
    have hlive : Live l c := hlat.1.1
    refine ⟨?_, ?_, ?_⟩
    · -- W, and with it Q1 for the new entry
      intro j e t hj hk
      rcases get_snoc.mp hj with hj | ⟨-, rfl⟩
      · obtain ⟨et, ht, h1, h2, h3⟩ := w j e t hj hk
        exact ⟨et, get_snoc.mpr (Or.inl ht), h1, h2, h3⟩
      · cases hk
        refine ⟨ec, get_snoc.mpr (Or.inl hec), hcdo, rfl, fun h hs => ?_⟩
        rcases a h with ⟨c', ec', hl', hec', hv⟩ | ⟨hn, -⟩
        · have := latest_unique hl' (guard h hs); subst this
          rw [hec] at hec'; cases hec'; exact hv
        · exact absurd (guard h hs).1 (hn c)
    · -- A
      intro g
      by_cases hs : ec.scope g = true
      · have hc : (fun h => if ec.scope h then ec.before h else content h) g = ec.before g := by simp [hs]
        have hlg := guard g hs
        rcases b c ec g hlive hec hs with ⟨c0, ec0, hc0, hc0c, hm, hec0, hv⟩ | ⟨hn, hv⟩
        · refine Or.inl ⟨c0, ec0, ⟨liveOn_undo.mpr ⟨hc0, by omega⟩, fun j hj => ?_⟩,
            get_snoc.mpr (Or.inl hec0), hc.trans hv⟩
          obtain ⟨hj, hjc⟩ := liveOn_undo.mp hj
          exact hm j hj (Nat.lt_of_le_of_ne (hlg.2 j hj) hjc)
        · refine Or.inr ⟨fun j hj => ?_, hc.trans hv⟩
          obtain ⟨hj, hjc⟩ := liveOn_undo.mp hj
          exact hn j hj (Nat.lt_of_le_of_ne (hlg.2 j hj) hjc)
      · have hc : (fun h => if ec.scope h then ec.before h else content h) g = content g := by simp [hs]
        rcases a g with ⟨c', ec', ⟨hl, hm⟩, hec', hv⟩ | ⟨hn, hv⟩
        · have hne : c' ≠ c := by
            rintro rfl
            obtain ⟨-, x, hx, hxs⟩ := hl
            rw [hec] at hx; cases hx; exact hs hxs
          refine Or.inl ⟨c', ec', ⟨liveOn_undo.mpr ⟨hl, hne⟩, fun j hj => hm j (liveOn_undo.mp hj).1⟩,
            get_snoc.mpr (Or.inl hec'), hc.trans hv⟩
        · exact Or.inr ⟨fun j hj => hn j (liveOn_undo.mp hj).1, hc.trans hv⟩
    · -- B
      intro d ed g hd hed hs
      obtain ⟨hd', hdc⟩ := live_undo.mp hd
      rcases get_snoc.mp hed with hedl | ⟨hdl, rfl⟩
      · rcases b d ed g hd' hedl hs with ⟨c0, ec0, hc0, hc0d, hm, hec0, hv⟩ | ⟨hn, hv⟩
        · have hne : c0 ≠ c := by
            rintro rfl
            -- c wrote g and is older than d, which also wrote g: then c is not the latest on g.
            obtain ⟨-, x, hx, hxs⟩ := hc0
            rw [hec] at hx; cases hx
            have := (guard g hxs).2 d ⟨hd', ed, hedl, hs⟩
            omega
          exact Or.inl ⟨c0, ec0, liveOn_undo.mpr ⟨hc0, hne⟩, hc0d,
            fun j hj hjd => hm j (liveOn_undo.mp hj).1 hjd, get_snoc.mpr (Or.inl hec0), hv⟩
        · exact Or.inr ⟨fun j hj => hn j (liveOn_undo.mp hj).1, hv⟩
      · obtain ⟨⟨x, hx, hk⟩, -⟩ := hd
        rcases get_snoc.mp hx with hx | ⟨-, rfl⟩
        · have := lt_of_get hx; omega
        · cases hk

/-- Q1 `UndoFindsAfter`, for every size: an undo found the content that its task made. -/
theorem undoFindsAfter (v0 : V) {l : Log G V} {content : G → V} (r : Reachable v0 True l content)
    (i t : Nat) (e : Entry G V) (hi : l[i]? = some e) (hk : e.kind = .undo t) :
    ∃ et : Entry G V, l[t]? = some et ∧ ∀ h, e.scope h = true → e.before h = et.after h := by
  obtain ⟨et, ht, -, -, h⟩ := (inv v0 r).1 i e t hi hk
  exact ⟨et, ht, h⟩

end Undo

namespace Undo

/-! NoGuard.cfg: without the guard, an undo can miss. Graphs G = false, H = true; values Nat.
Task 0 writes both graphs to 1. Task 1 writes G to 2. An undo of H takes task 0, which is not the
latest task on G, so it finds 2 on G where task 0 made 1. -/

def t0 : Entry Bool Nat := ⟨.do_, fun _ => true, fun _ => 0, fun _ => 1⟩
def c1 : Bool → Nat := fun g => if (fun _ => true : Bool → Bool) g then (fun _ => 1 : Bool → Nat) g else 0
def t1 : Entry Bool Nat := ⟨.do_, fun g => !g, c1, fun _ => 2⟩
def c2 : Bool → Nat := fun g => if (fun g => !g : Bool → Bool) g then 2 else c1 g

theorem noGuardBreaks : ∃ (l : Log Bool Nat) (content : Bool → Nat),
    Reachable 0 False l content ∧
    ∃ (i t : Nat) (e : Entry Bool Nat), l[i]? = some e ∧ e.kind = .undo t ∧
      ∀ et : Entry Bool Nat, l[t]? = some et → ¬ ∀ h, e.scope h = true → e.before h = et.after h := by
  have r0 : Reachable 0 False ([] : Log Bool Nat) (fun _ => 0) := .init
  have r1 := Reachable.do_ (fun _ => true) (fun _ => 1) r0
  have r2 := Reachable.do_ (fun g => !g) (fun _ => 2) r1
  -- In the log [t0, t1], task 0 is the latest live task on H (true).
  have hlat : IsLatest ([t0, t1] : Log Bool Nat) true 0 := by
    refine ⟨⟨⟨⟨t0, rfl, rfl⟩, ?_⟩, t0, rfl, rfl⟩, ?_⟩
    · rintro ⟨j, e, hj, hk⟩
      match j, hj with
      | 0, hj => cases hj; cases hk
      | 1, hj => cases hj; cases hk
    · rintro j ⟨-, e, hj, hs⟩
      match j, hj with
      | 0, _ => exact Nat.le_refl 0
      | 1, hj => cases hj; cases hs
  have r3 := Reachable.undo (Guard := False) true 0 t0 r2 rfl hlat (fun f => f.elim)
  refine ⟨_, _, r3, 2, 0, _, rfl, rfl, fun et ht hall => ?_⟩
  cases ht
  have := hall false rfl
  simp [t0, c1] at this

end Undo
