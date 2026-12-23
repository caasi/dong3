declare namespace g {
  function addGraph(id: string): Op<void>
  function graphs(): Op<{ id: string }[]>
  function count(graph: string, o?: { version?: Version }): Op<{ nodes: number; edges: number }>
  function addNodes(graph: string, nodes: { id: string; labels?: string[]; props?: Props }[]): Op<void>
  function addEdges(graph: string, edges: ({ id: string; src: string; tgt: string; label?: string; props?: Props; ends?: never } | { id: string; ends: [string, string]; label?: string; props?: Props; src?: never; tgt?: never })[]): Op<void>  // {src, tgt}: a directed edge; {ends: [a, b]}: an undirected edge between a and b
  function removeNodes(graph: string, ids: string[]): Op<void>  // also their edges
  function removeEdges(graph: string, ids: string[]): Op<void>
  function setNodeProps(graph: string, patches: [id: string, patch: Patch][]): Op<void>
  function setEdgeProps(graph: string, patches: [id: string, patch: Patch][]): Op<void>
  function nodes(graph: string, o?: Read): Op<Node[]>
  function edges(graph: string, o?: Read): Op<Edge[]>
  function neighbors(graph: string, id: string, o?: Page): Op<Edge[]>  // the edges of the node, each once
  function darts(graph: string, o?: Read): Op<Dart[]>  // the darts of the edges that o selects; limit and offset count edges
  function addHom(id: string, dom: string, cod: string, o?: { from?: string }): Op<void>  // from: copy the map of this hom
  function mapNodes(hom: string, pairs: [from: string, to: string][]): Op<void>
  function mapEdges(hom: string, pairs: [from: string, to: string][]): Op<void>
  function homs(): Op<{ id: string; dom: string; cod: string }[]>
  function mapOf(hom: string): Op<{ nodes: [string, string][]; edges: [string, string][] }>
  function checkHom(hom: string): Op<{ unmappedNodes: number; unmappedEdges: number; broken: string[]; dom: Ends; cod: Ends }>
  function undo(target?: Target): Op<Option<string>>  // the name of the task taken back
  function history(target?: Target): Op<{ version: Version; name: string; undo: Option<Version>; undone: boolean }[]>
}
