declare namespace g {
  function addGraph<P extends Path>(graph: Graph<P>): Op<void>
  function graphs(): Op<{ id: string; path: GraphPath }[]>
  function count<P extends Path>(graph: Graph<P>, o?: { version?: Version }): Op<{ nodes: number; edges: number }>
  function addNodes<P extends Path>(graph: Graph<P>, nodes: { id: string; labels?: string[]; props?: Props }[]): Op<void>
  function addEdges<P extends Path>(graph: Graph<P>, edges: ({ id: string; src: string; tgt: string; label?: string; props?: Props; ends?: never } | { id: string; ends: [string, string]; label?: string; props?: Props; src?: never; tgt?: never })[]): Op<void>  // {src, tgt}: a directed edge; {ends: [a, b]}: an undirected edge between a and b
  function removeNodes<P extends Path>(graph: Graph<P>, ids: string[]): Op<void>  // also their edges
  function removeEdges<P extends Path>(graph: Graph<P>, ids: string[]): Op<void>
  function setNodeProps<P extends Path>(graph: Graph<P>, patches: [id: string, patch: Patch][]): Op<void>
  function setEdgeProps<P extends Path>(graph: Graph<P>, patches: [id: string, patch: Patch][]): Op<void>
  function nodes<P extends Path>(graph: Graph<P>, o?: Read): Op<Node[]>
  function edges<P extends Path>(graph: Graph<P>, o?: Read): Op<Edge[]>
  function neighbors<P extends Path>(graph: Graph<P>, id: string, o?: Page): Op<Edge[]>  // the edges of the node, each once
  function darts<P extends Path>(graph: Graph<P>, o?: Read): Op<Dart[]>  // the darts of the edges that o selects; limit and offset count edges
  function addHom<H extends Path, D extends Path, C extends Path, F extends Path = never>(hom: Hom<H>, dom: Graph<D>, cod: Graph<C>, o?: { from?: Hom<F> }): Op<void>  // dom, cod: the graphs; from: copy the map of this hom
  function mapNodes<P extends Path>(hom: Hom<P>, pairs: [from: string, to: string][]): Op<void>
  function mapEdges<P extends Path>(hom: Hom<P>, pairs: [from: string, to: string][]): Op<void>
  function homs(): Op<{ id: string; path: HomPath; dom: string; cod: string }[]>  // dom, cod: graph ids
  function mapOf<P extends Path>(hom: Hom<P>): Op<{ nodes: [string, string][]; edges: [string, string][] }>
  function checkHom<P extends Path>(hom: Hom<P>): Op<{ unmappedNodes: number; unmappedEdges: number; broken: string[]; dom: Ends; cod: Ends }>
  function undo<P extends Path>(target?: Target<P>): Op<Option<string>>  // the name of the task taken back
  function history<P extends Path>(target?: Target<P>): Op<{ version: Version; name: string; undo: Option<Version>; undone: boolean }[]>
}
