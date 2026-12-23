declare namespace cam {
  function go(from: Place, to: Place): Op<{ pages: number }>  // from: '/g/G/main' (each page of main, at any view), '/g/G/main/:12' or '/g/G/:12'; to: a place in any graph, '/g/H/main' is its newest view; pages: the pages that got it. Back returns
  function fly(at: Place, target: { node: string; zoom: number; ms?: number; x?: never; y?: never } | { x: number; y: number; zoom: number; ms?: number; node?: never }): Op<{ pages: number }>  // at selects pages as from of go; the target is absolute; ms: the time of the fly, 700 by default; pages 0: no page
  function viewport(at: Place): Op<Option<{ x: number; y: number; zoom: number; width: number; height: number }>>
  function snapshot(at: Place, o?: { box?: Box; px?: number }): Op<Snapshot>  // a PNG of box (default: the viewport of the page that answers), with px on its longer side (default 600, 16 to 2000). It shows the view of at, or the newest view of its name. The first open page at that view that answers draws it. Read the file at path
}
