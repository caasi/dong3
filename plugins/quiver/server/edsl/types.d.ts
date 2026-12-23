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
