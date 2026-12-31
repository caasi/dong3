// The helpers of the selection tests of the daemon: the selection events of a stream, and the selection of a web session.
import { until } from '../harness.mjs'
import { closeAll, sub } from './harness.mjs'

export const sels = ev => ev.all().filter(e => e.kind === 'selection').map(({ kind, ...sel }) => sel)
export const picked = (nodes = [], edges = []) => ({ nodes, edges })
export const by = (tab, nodes, edges) => ({ session: `websession-${tab}`, ...picked(nodes, edges) })
export const last = ev => sels(ev).at(-1)

/** The helpers that read the world of g1(): w is its result. */
export function selection({ a, request, events, runOk, newestOf, placeUrl }) {
  const postSel = (url, o) => request(sub(url, 'selection'), { method: 'POST', body: typeof o === 'string' ? o : JSON.stringify(o) })
  const selectionOf = async (path, who = a) => runOk(`return yield cam.selection(${JSON.stringify(path)})`, who)
  const selectAt = async (path, tab, o, who = a) => runOk(`return yield cam.select(${JSON.stringify(path)}, ${JSON.stringify({ session: `websession-${tab}`, ...o })})`, who)
  const viewUrl = (graph, view) => placeUrl(graph, `:${view}`)
  async function pageAt(url, tab) {
    const ev = events(`${sub(url, 'events')}&s=websession-${tab}`)
    await until('the selection of a new stream', () => sels(ev).length)
    return ev
  }
  // The server sees the end of a stream after the client ends it: this waits until no page is at the place.
  const openRows = async (path, who) => (await selectionOf(path, who)).filter(r => r.page === 'open')
  const closed = async (path, ...evs) => { await closeAll(...evs); await until('the end of the streams', async () => !(await openRows(path)).length) }
  async function chain(graph) {
    await runOk(`yield* task('make', function* () {
      yield g.addGraph('/g/${graph}')
      yield g.addNodes('/g/${graph}', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
      yield g.addEdges('/g/${graph}', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'bc', src: 'b', tgt: 'c' }])
      yield view.show('/g/${graph}/main', ['a', 'b', 'c'])
    })`)
    const all = await newestOf(graph, 'main')
    await runOk(`yield* task('less', function* () { yield view.remove('/g/${graph}/main', ['c']) })`)
    const less = await newestOf(graph, 'main')
    await runOk(`yield* task('again', function* () { yield view.add('/g/${graph}/main', ['c']) })`)
    return { all, less, again: await newestOf(graph, 'main') }
  }
  return { postSel, selectionOf, selectAt, viewUrl, pageAt, openRows, closed, chain }
}
