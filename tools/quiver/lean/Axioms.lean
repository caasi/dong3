/-
Lists each theorem of the QuiverModels modules with `sorryAx`, the axiom of `sorry`, in its proof.
tools/quiver/test-lean.sh reads the result. The command walks the environment, so a new theorem is
checked with no change to this file.
-/
import QuiverModels
import Lean
open Lean Elab Command

#eval show CommandElabM Unit from do
  let env ← getEnv
  let mut count : Nat := 0
  let mut withSorry : Array Name := #[]
  for (name, info) in env.constants.toList do
    let some idx := env.getModuleIdxFor? name | continue
    let some mod := env.header.moduleNames[idx.toNat]? | continue
    unless (`QuiverModels).isPrefixOf mod do continue
    let .thmInfo _ := info | continue
    count := count + 1
    let axioms ← liftCoreM (collectAxioms name)
    if axioms.contains ``sorryAx then withSorry := withSorry.push name
  logInfo m!"theorems: {count}, with sorry: {withSorry.toList}"

-- The witness that the write hypothesis of pinnedStaysValid can hold. Without it, a change that makes the
-- hypothesis impossible again goes unseen, so this file fails when the witness is gone.
#check @Versions.writeSatisfiable
