// The types of the eDSL. REFERENCE (ops.mjs) gives this file to the agent, and a run with lang 'ts' is checked against it.
type Json = string | number | boolean | Json[] | { [k: string]: Json }
type Scalar = string | number | boolean
type Props = { [k: string]: Json }
type Some<T> = { tag: 'some'; value: T }
type None = { tag: 'none' }
type Option<T> = Some<T> | None
declare function some<T>(value: T): Some<T>
declare const none: None
interface Op<T> { op: string; args: Json[]; [Symbol.iterator](): Generator<Op<T>, T, unknown> }
type ViewId = number & { readonly __view: unique symbol }  // only an op gives one
type Version = number
type Node = { id: string; labels: string[]; props: Props }
type Edge = { id: string; src: string; tgt: string; label: Option<string>; props: Props }
type Page = { limit?: number; offset?: number }  // no limit: up to 1000 rows, and more rows throw
type Read = Page & { label?: string; where?: { [k: string]: Scalar }; version?: Version }
type Patch = { set?: Props; remove?: string[] }
type Target = string | { hom: string }  // a graph id, or a hom
type Ends = { graph: string; version: Version; head: Version }
type Position = [id: string, x: number, y: number]
type Ref = string | ViewId  // a view name, or a view id
type Place = `/g/${string}`  // the path of a page URL after the session id, without the token: '/g/G/main', '/g/G/main/:12' or '/g/G/:12'. Build one with a template literal in the call, or in a const of type Place: + gives a string
type Color = string  // a hex color: #rgb, #rrggbb or #rrggbbaa
// The look of a node or an edge in a view. A field that you leave out keeps its value; none removes it, and the page uses its default.
type NodeLook = { id: string; radius?: number | None; color?: Color | None; title?: string | None }  // radius: in the units of the view
type EdgeLook = { id: string; width?: number | None; color?: Color | None; title?: string | None }  // width: in the units of the view
declare namespace g {
  function addGraph(id: string): Op<void>
  function graphs(): Op<{ id: string }[]>
  function count(graph: string, o?: { version?: Version }): Op<{ nodes: number; edges: number }>
  function addNodes(graph: string, nodes: { id: string; labels?: string[]; props?: Props }[]): Op<void>
  function addEdges(graph: string, edges: { id: string; src: string; tgt: string; label?: string; props?: Props }[]): Op<void>
  function removeNodes(graph: string, ids: string[]): Op<void>  // also their edges
  function removeEdges(graph: string, ids: string[]): Op<void>
  function setNodeProps(graph: string, patches: [id: string, patch: Patch][]): Op<void>
  function setEdgeProps(graph: string, patches: [id: string, patch: Patch][]): Op<void>
  function nodes(graph: string, o?: Read): Op<Node[]>
  function edges(graph: string, o?: Read): Op<Edge[]>
  function neighbors(graph: string, id: string, o?: Page): Op<Edge[]>
  function addHom(id: string, dom: string, cod: string, o?: { from?: string }): Op<void>  // from: copy the map of this hom
  function mapNodes(hom: string, pairs: [from: string, to: string][]): Op<void>
  function mapEdges(hom: string, pairs: [from: string, to: string][]): Op<void>
  function homs(): Op<{ id: string; dom: string; cod: string }[]>
  function mapOf(hom: string): Op<{ nodes: [string, string][]; edges: [string, string][] }>
  function checkHom(hom: string): Op<{ unmappedNodes: number; unmappedEdges: number; broken: string[]; dom: Ends; cod: Ends }>
  function undo(target?: Target): Op<Option<string>>  // the name of the task taken back
  function history(target?: Target): Op<{ version: Version; name: string; undo: Option<Version>; undone: boolean }[]>
}
declare namespace view {
  // ref: a view name, or a view id. A write on a name makes a view of the newest version and moves the name to it;
  // a write on an id keeps its version (view.refresh: the newest) and moves no name. Each write gives the id of the new view.
  function make(graph: string, o?: { ids?: (string | NodeLook)[]; from?: ViewId; version?: Version; positions?: Position[]; edges?: EdgeLook[] }): Op<ViewId>
  function show(graph: string, ref: Ref, ids: (string | NodeLook)[], o?: { edges?: EdgeLook[] }): Op<ViewId>
  function add(graph: string, ref: Ref, ids: (string | NodeLook)[], o?: { edges?: EdgeLook[] }): Op<ViewId>
  function look(graph: string, ref: Ref, o: { nodes?: NodeLook[]; edges?: EdgeLook[] }): Op<ViewId>
  function remove(graph: string, ref: Ref, ids: string[]): Op<ViewId>
  function place(graph: string, ref: Ref, rows: Position[]): Op<ViewId>
  function layout(graph: string, ref: Ref, o?: { rounds?: number; keep?: boolean; seed?: number }): Op<ViewId>  // rounds: 200
  function refresh(graph: string, ref: Ref): Op<ViewId>
  function name(graph: string, name: string, view: ViewId): Op<void>
  function drop(graph: string, name: string): Op<void>
  function of(graph: string, name: string, o?: { version?: Version }): Op<Option<ViewId>>
  function names(graph?: string): Op<{ graph: string; name: string; view: ViewId }[]>
  function get(graph: string, ref: Ref): Op<{ id: ViewId; graph: string; version: Version; made: Version; nodes: number }>
  function nodes(graph: string, ref: Ref, o?: Page): Op<[id: string, at: Option<{ x: number; y: number }>][]>
  function nodeLooks(graph: string, ref: Ref, o?: Page): Op<[id: string, look: { radius: number | None; color: Color | None; title: string | None }][]>  // the nodes that have a look; a field has the shape of NodeLook, so {id, ...look} writes it back
  function edgeLooks(graph: string, ref: Ref, o?: Page): Op<[id: string, look: { width: number | None; color: Color | None; title: string | None }][]>  // the edges that have a look; a field has the shape of EdgeLook
  function pages(graph: string): Op<{ path: Place; name: Option<string>; view: ViewId; newest: Option<ViewId>; pages: number }[]>  // one row for each place that has an open page; path: the place, for a cam op; name: none for a page of one view; newest: none when the name was dropped
}
declare namespace io {
  function readCsv(path: string, o?: Page & { ragged?: boolean }): Op<{ [column: string]: string }[]>  // no limit: every row
  function importCsv(graph: string, o: { nodes?: { path: string; id?: string; label?: string; ragged?: boolean }; edges?: { path: string; src?: string; tgt?: string; id?: string; label?: string; ragged?: boolean } }): Op<{ nodes: number; edges: number }>  // columns: id, src, tgt
}
declare namespace cam {
  function go(from: Place, to: Place): Op<{ pages: number }>  // from: '/g/G/main' (each page of main, at any view), '/g/G/main/:12' or '/g/G/:12'; to: a place in any graph, '/g/H/main' is its newest view; pages: the pages that got it. Back returns
  function fly(at: Place, target: { node: string; zoom: number; ms?: number; x?: never; y?: never } | { x: number; y: number; zoom: number; ms?: number; node?: never }): Op<{ pages: number }>  // at selects pages as from of go; the target is absolute; ms: the time of the fly, 700 by default; pages 0: no page
  function viewport(at: Place): Op<Option<{ x: number; y: number; zoom: number; width: number; height: number }>>
}
declare function task<T>(name: string, body: () => Generator<Op<unknown>, T, unknown>): Generator<Op<unknown>, T, unknown>
declare function log(...values: unknown[]): void
