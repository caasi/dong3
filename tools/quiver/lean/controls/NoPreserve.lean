/-
Must fail: the statement of composePartial needs the second map to preserve the edges. Here it gets
the proof for the first map. This control checks the statement only, not whether the proof uses it.
-/
import QuiverModels
example {G H K : Store.Graph} (h1 : Store.Hom G H) (h2 : Store.Hom H K) (p1 : h1.Preserves) :
    (h1.comp h2).Preserves := Store.Hom.composePartial h1 h2 p1 p1
