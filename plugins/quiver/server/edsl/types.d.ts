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
// An edge is one fact: a directed edge from src to tgt, or an undirected edge between its two ends, whose order has no meaning. 'ends' in e tells the two apart.
type Edge = { id: string; src: string; tgt: string; label: Option<string>; props: Props; ends?: never } | { id: string; ends: [string, string]; label: Option<string>; props: Props; src?: never; tgt?: never }
type Dart = { edge: string; half: 0 | 1; src: string; tgt: string; rev: Option<0 | 1> }  // one direction of an edge, from src to tgt. rev: the half of the dart of the same edge that goes the other way
type Page = { limit?: number; offset?: number }  // no limit: up to 1000 rows, and more rows throw
type Read = Page & { label?: string; where?: { [k: string]: Scalar }; version?: Version; ids?: string[] }  // ids: only the nodes (g.nodes) or the edges (g.edges, g.darts) with one of these ids, at most 10000
type Patch = { set?: Props; remove?: string[] }
type Ends = { graph: string; version: Version; head: Version }
type Position = [id: string, x: number, y: number]
// An op names a graph, a view or a hom with a path. The path of a view is the path of its page URL after the session id, without the token. A graph id, a view name and a hom id are 1 to 64 letters, digits, "_" or "-".
//   '/g/G' the graph G; '/h/H' the hom H; '/g/G/main' the view name main of G; '/g/G/main/:12' the name main at view 12; '/g/G/:12' view 12 with no name
// Write a path as a string or a template literal in the call (`/g/${id}/main`), or keep it in a const with as const: + and let give a string, which an op refuses.
type Path = `/${string}`
type GraphPath = `/g/${string}`  // the path of a row of g.graphs
type ViewPath = `/g/${string}/${string}`  // the path of a row of view.names
type PagePath = `/g/${string}/:${number}` | `/g/${string}/${string}/:${number}`  // the path of a row of view.pages or behind: it has a view id
type HomPath = `/h/${string}`  // the path of a row of g.homs
// The checks of a path in a param: each gives P, or an error with the form to give. Each member of a union must pass.
// A check tests the kind of the path (its prefix and the number of its parts), not each character: the run refuses
// an id with a character that is not permitted, and a view id that is not a positive integer (':0', ':-1', ':1.5'). The host checks each path again, also the characters of an id.
type Give<Form extends string> = { error: Form }  // an error: P is not a path of the form to give
type Seg<S extends string> = S extends '' | `${string}/${string}` | `:${string}` | `${string}?${string}` ? never : S  // one part of a path
type IsGraph<P> = P extends `/g/${infer G}` ? (G extends Seg<G> ? P : never) : never
type IsHom<P> = P extends `/h/${infer H}` ? (H extends Seg<H> ? P : never) : never
type IsName<P> = P extends `/g/${infer G}/${infer M}` ? (G extends Seg<G> ? (M extends Seg<M> ? P : never) : never) : never
type IsNameAt<P> = P extends `/g/${infer G}/${infer M}/:${infer N}` ? (G extends Seg<G> ? (M extends Seg<M> ? (N extends `${number}` ? P : never) : never) : never) : never
type IsId<P> = P extends `/g/${infer G}/:${infer N}` ? (G extends Seg<G> ? (N extends `${number}` ? P : never) : never) : never
type Graph<P extends Path> = [Exclude<P, IsGraph<P>>] extends [never] ? P : Give<'/g/<graph>'>
type Hom<P extends Path> = [Exclude<P, IsHom<P>>] extends [never] ? P : Give<'/h/<hom>'>
type Target<P extends Path> = [Exclude<P, IsGraph<P> | IsHom<P>>] extends [never] ? P : Give<'/g/<graph> or /h/<hom>'>  // a graph, or a hom
type Name<P extends Path> = [Exclude<P, IsName<P>>] extends [never] ? P : Give<'/g/<graph>/<name>'>  // a view name, with no view id
type NameAt<P extends Path> = [Exclude<P, IsNameAt<P>>] extends [never] ? P : Give<'/g/<graph>/<name>/:<id>'>  // a view name at a view id
type View<P extends Path> = [Exclude<P, IsName<P> | IsNameAt<P> | IsId<P>>] extends [never] ? P : Give<'/g/<graph>/<name>, /g/<graph>/<name>/:<id> or /g/<graph>/:<id>'>  // a view: a name, a name at a view id, or a view id
type Color = string  // a hex color: #rgb, #rrggbb or #rrggbbaa
// The look of a node or an edge in a view. A field that you leave out keeps its value; none removes it, and the page uses its default.
type NodeLook = { id: string; radius?: number | None; color?: Color | None; title?: string | None }  // radius: in the units of the view
type EdgeLook = { id: string; width?: number | None; color?: Color | None; title?: string | None }  // width: in the units of the view
type SelectionRow = { session: string; view: number; page: 'open' | 'away'; nodes: string[]; edges: string[] }  // one browser tab: session is its id; each list of ids is sorted. away: the page has no open stream for the graph (in the background, closed, or at another graph), and view is its last view
type Box = { x0: number; y0: number; x1: number; y1: number }  // a part of the plane of a view: two corners in world units, with x0 <= x1 and y0 <= y1. The union of two boxes is the min of each x0 and y0 and the max of each x1 and y1
type Picture = {
  path: string  // a PNG file, kept until the session stops
  width: number; height: number
  box: Box      // the part of the plane that the picture shows
  zoom: number  // px of the picture for each world unit
  view: number  // the view that the picture shows
  names: { kind: 'drawn' } | { kind: 'tooMany' } | { kind: 'tooLarge' }  // whether the names of the nodes, the titles of the edges and the texts of the marks are drawn: for a render, at zoom; for a snapshot, as the window shows them at that moment (the zoom of the window is zoom / scale). tooMany: the zoom of the drawing is too far for them, or the drawing, or the 200 px beside it, holds too many nodes for its size
  marks: number   // the pairs of nodes whose edges show as a mark, in the whole view: for a render, at zoom; for a snapshot, as the window shows them at that moment
}
type Snapshot =  // session: the web session of the call
  | ({ kind: 'ok'; session: string; scale: number } & Picture)  // scale: the scale of the picture, smaller than the scale of the call when the longer side would be above 2000 px
  | { kind: 'noPage'; session: string }    // this web session has no open page at the place
  | { kind: 'timeout'; session: string }   // the page did not answer in 5 s: a page in a background tab, or on a phone whose screen is off, can be slow or stopped. Ask the user to bring the page to the front, then try one more time
  | { kind: 'closed'; session: string }    // the stream of the page ended before an answer: the page closed, Back or Forward, or a network fault. Try one more time
type Render =
  | ({ kind: 'ok' } & Picture)
  | { kind: 'noPage' }   // no open page of the place is at the view
  | { kind: 'timeout' }  // as timeout of Snapshot: no page answered
  | { kind: 'closed' }   // the stream of each page ended before an answer: the page closed, Back or Forward, or a network fault. Try one more time
