/-
The Lean oracle of tools/quiver/test-oracle.mjs. It reads cases as JSON on stdin. For each case, it
writes whether the map preserves the edges (then a task with the map commits), and the two unmapped
counts of checkHom. `preserves` is a copy of `Store.Hom.Preserves` for finite graphs, written by hand:
no theorem connects the two, so a change to one needs the same change to the other.
-/
import Lean.Data.Json
open Lean

structure G where
  nodes : List String
  edges : List (String × String × String × Bool)   -- id, src, tgt, undirected

structure Case where
  dom : G
  cod : G
  nmap : List (String × String)
  emap : List (String × String)

def lookup (m : List (String × String)) (k : String) : Option String := (m.find? (·.1 == k)).map (·.2)
def ends (g : G) (e : String) : Option (String × String × Bool) := (g.edges.find? (·.1 == e)).map (·.2)

/-- Store.Hom.Preserves on finite graphs: each mapped edge goes to an edge of its sort between the images of
its ends. For an undirected edge, the ends match in either order (Store.Hom.Keeps). -/
def preserves (c : Case) : Bool :=
  c.emap.all fun (e, f) =>
    match ends c.dom e, ends c.cod f with
    | some (s, t, u), some (s', t', u') =>
      u' == u && ((lookup c.nmap s == some s' && lookup c.nmap t == some t') ||
        (u && lookup c.nmap s == some t' && lookup c.nmap t == some s'))
    | _, _ => false

def unmappedNodes (c : Case) : Nat := (c.dom.nodes.filter fun n => (lookup c.nmap n).isNone).length
def unmappedEdges (c : Case) : Nat := (c.dom.edges.filter fun (e, _) => (lookup c.emap e).isNone).length

def pair (j : Json) : Except String (String × String) := do
  let a ← j.getArrVal? 0 >>= (·.getStr?); let b ← j.getArrVal? 1 >>= (·.getStr?); pure (a, b)
def graph (j : Json) : Except String G := do
  let ns ← (← j.getObjVal? "nodes").getArr?
  let es ← (← j.getObjVal? "edges").getArr?
  let nodes ← ns.toList.mapM (·.getStr?)
  let edges ← es.toList.mapM fun e => do
    let i ← e.getArrVal? 0 >>= (·.getStr?); let s ← e.getArrVal? 1 >>= (·.getStr?); let t ← e.getArrVal? 2 >>= (·.getStr?)
    let u ← e.getArrVal? 3 >>= (·.getBool?)
    pure (i, s, t, u)
  pure ⟨nodes, edges⟩
def parseCase (j : Json) : Except String Case := do
  pure ⟨← graph (← j.getObjVal? "dom"), ← graph (← j.getObjVal? "cod"),
    ← (← (← j.getObjVal? "nmap").getArr?).toList.mapM pair, ← (← (← j.getObjVal? "emap").getArr?).toList.mapM pair⟩

def main : IO UInt32 := do
  let input ← (← IO.getStdin).readToEnd
  match Json.parse input >>= (·.getArr?) >>= (·.toList.mapM parseCase) with
  | .error e => IO.eprintln e; pure 1
  | .ok cs =>
    let out := cs.map fun c => Json.mkObj
      [("accept", preserves c), ("unmappedNodes", unmappedNodes c), ("unmappedEdges", unmappedEdges c)]
    IO.println (Json.arr out.toArray).compress
    pure 0
