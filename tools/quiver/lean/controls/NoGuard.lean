/-
Must fail: the statement of undoFindsAfter needs the guard of undo (Guard = True). Here the log comes
from steps without the guard, as in NoGuard.cfg. Undo.noGuardBreaks shows that the guard is necessary.
-/
import QuiverModels
example (l : Undo.Log Bool Nat) (c : Bool → Nat) (r : Undo.Reachable 0 False l c) :=
  Undo.undoFindsAfter 0 r
