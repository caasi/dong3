declare namespace view {
  // at: the path of a view. A write makes a new view, and gives its id.
  //   '/g/G/main': the new view is of the newest version of the graph, and the name moves to it. Use this form by default.
  //   '/g/G/main/:12': the new view starts from view 12 and keeps its version (view.refresh: the newest), and the name moves to it, as git reset to 12 and a commit.
  //   '/g/G/:12': the same, and no name moves.
  // A read of '/g/G/main/:12' reads view 12.
  function make<P extends Path, F extends Path = never>(graph: Graph<P>, o?: { ids?: (string | NodeLook)[]; from?: View<F>; version?: Version; positions?: Position[]; edges?: EdgeLook[] }): Op<ViewId>
  function show<P extends Path>(at: View<P>, ids: (string | NodeLook)[], o?: { edges?: EdgeLook[] }): Op<ViewId>
  function add<P extends Path>(at: View<P>, ids: (string | NodeLook)[], o?: { edges?: EdgeLook[] }): Op<ViewId>
  function look<P extends Path>(at: View<P>, o: { nodes?: NodeLook[]; edges?: EdgeLook[] }): Op<ViewId>
  function remove<P extends Path>(at: View<P>, ids: string[]): Op<ViewId>
  function place<P extends Path>(at: View<P>, rows: Position[]): Op<ViewId>
  function layout<P extends Path>(at: View<P>, o?: { rounds?: number; keep?: 'none' | 'among' | 'beside'; seed?: number }): Op<ViewId>  // rounds: 200; keep: 'none'
  function refresh<P extends Path>(at: View<P>): Op<ViewId>
  function name<P extends Path>(at: NameAt<P>): Op<void>  // '/g/G/main/:12' moves the name main to view 12, or makes the name, and makes no view, as git branch -f
  function drop<P extends Path>(name: Name<P>): Op<void>
  function of<P extends Path>(name: Name<P>, o?: { version?: Version }): Op<Option<ViewId>>
  function names<P extends Path>(graph?: Graph<P>): Op<{ path: ViewPath; graph: string; name: string; view: ViewId }[]>  // path: '/g/<graph>/<name>'
  function get<P extends Path>(at: View<P>): Op<{ id: ViewId; graph: string; version: Version; made: Version; nodes: number }>
  function nodes<P extends Path>(at: View<P>, o?: Page): Op<[id: string, at: Option<{ x: number; y: number }>][]>
  function nodeLooks<P extends Path>(at: View<P>, o?: Page): Op<[id: string, look: { radius: number | None; color: Color | None; title: string | None }][]>  // the nodes that have a look; a field has the shape of NodeLook, so {id, ...look} writes it back
  function edgeLooks<P extends Path>(at: View<P>, o?: Page): Op<[id: string, look: { width: number | None; color: Color | None; title: string | None }][]>  // the edges that have a look; a field has the shape of EdgeLook
  function bounds<P extends Path>(at: View<P>, o?: { ids?: string[] }): Op<Option<Box>>  // the box of the nodes of the view that have a position, or of those of ids, with each disc whole; none when no such node is left
  function pages<P extends Path>(graph: Graph<P>): Op<{ path: PagePath; name: Option<string>; view: ViewId; newest: Option<ViewId>; pages: number }[]>  // one row for each place that has an open page; path: the place with its view id, for a cam op or a read (a write on it starts from that view, which can be behind: to write on the newest view, give the name with no view id); name: none for a page of one view; newest: none when the name was dropped, and for a page of one view the newest view that descends from its view
}
