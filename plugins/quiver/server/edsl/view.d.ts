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
  function pages(graph: string): Op<{ path: Place; name: Option<string>; view: ViewId; newest: Option<ViewId>; pages: number }[]>  // one row for each place that has an open page; path: the place, for a cam op; name: none for a page of one view; newest: none when the name was dropped, and for a page of one view the newest view that descends from its view
}
