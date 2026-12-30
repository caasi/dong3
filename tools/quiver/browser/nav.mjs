// Graph g of the browser tests, and the helpers of a page of it. nav() starts the harness and makes the graph.
import { urlOf } from '../harness.mjs'
import { start } from './harness.mjs'

export const nodesOf = page => page.evaluate(() => [...window.__quiver.G.ids].sort())
export const segOf = page => page.evaluate(() => location.pathname.replace(/^.*\/g\/g\//, ''))
export const hintOf = page => page.evaluate(() => window.__quiver.hint)
export const segIs = (page, seg) => page.waitForFunction(s => location.pathname.endsWith(`/g/g/${s}`), seg, { timeout: 8000 })
export const drawnIs = (page, ids) => page.waitForFunction(w => JSON.stringify([...window.__quiver.G.ids].sort()) === w, JSON.stringify(ids), { timeout: 8000 })
export const hintIs = (page, text) => page.waitForFunction(t => window.__quiver.hint === t, text, { timeout: 8000 })

export async function nav() {
  const h = await start(), { call, run, newPage } = h
  // Graph g: names a, b, c with different views, and a view id.
  await run(`yield* task('make', function* () {
    yield* g.addGraph('/g/g')
    yield* g.addNodes('/g/g', ['n1', 'n2', 'n3', 'n4', 'n5'].map(id => ({ id, labels: ['L'] })))
    yield* g.addEdges('/g/g', [{ id: 'e1', src: 'n1', tgt: 'n2' }, { id: 'e2', src: 'n2', tgt: 'n3' }, { id: 'e3', src: 'n3', tgt: 'n4' }])
    yield* view.show('/g/g/a', ['n1', 'n2'])
    yield* view.place('/g/g/a', [['n1', 0, 0], ['n2', 5, 0]])
    yield* view.show('/g/g/b', ['n2', 'n3', 'n4'])
    yield* view.place('/g/g/b', [['n2', 0, 0], ['n3', 5, 0], ['n4', 10, 0]])
    yield* view.show('/g/g/c', ['n1', 'n5'])
    yield* view.place('/g/g/c', [['n1', 0, 0], ['n5', 5, 5]])
  })`)
  const idOf = async name => (await run(`return (yield* view.of('/g/g/${name}')).value`))
  const A = await idOf('a'), B = await idOf('b'), C = await idOf('c')
  const url = urlOf(await call('view', { graph: 'g', name: 'a' }))
  const withRef = seg => url.replace('/g/g/a?', `/g/g/${seg}?`)
  async function open(u = url) {
    const { ctx, page } = await newPage()
    await page.goto(u)
    await page.waitForFunction(() => ['view', 'dropped'].includes(window.__quiver?.head.head) && window.__quiver.G.ids.length > 0, null, { timeout: 15000 })
    return { ctx, page }
  }
  const pagesOf = async () => (await run(`return yield view.pages('/g/g')`)).map(p => [p.name.tag === 'some' ? p.name.value : null, p.view, p.newest.tag === 'some' ? p.newest.value : null, p.pages]).sort()
  const refresh = name => run(`return yield* task('refresh ${name}', function* () { return yield view.refresh('/g/g/${name}') })`)
  return { ...h, idOf, A, B, C, url, withRef, open, pagesOf, refresh }
}
