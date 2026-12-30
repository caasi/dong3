// Graph s of the browser tests, and the helpers of a selection. sel(h) makes the graph in a started harness.
import { sleep, until, urlOf } from '../harness.mjs'

export const at = (x, y) => [640 + x, 360 - y]
export const selOf = page => page.evaluate(() => window.__quiver.selection)
export const none = { nodes: [], edges: [] }
export const selIs = (page, want) => page.waitForFunction(w => JSON.stringify(window.__quiver.selection) === w, JSON.stringify(want), { timeout: 8000 })
// The event of a click replaces what the page shows, so a second click that comes before the event of the first can
// lose it (a known limit). The wait is the time of a human between two clicks.
export const clickAt = async (page, x, y) => { await page.mouse.click(...at(x, y)); await sleep(150) }
export async function shiftClick(page, x, y) { await page.keyboard.down('Shift'); await clickAt(page, x, y); await page.keyboard.up('Shift') }
export const panelText = page => page.locator('#panel').innerText()

/** h is the result of start() of harness.mjs. */
export async function sel({ call, run, newPage }) {
  // The camera of the tests is at (0, 0) with zoom 1, so a world point (x, y) is at (640 + x, 360 - y).
  await run(`yield* task('sel', function* () {
    yield g.addGraph('/g/s')
    yield g.addNodes('/g/s', [{ id: 'a', labels: ['Person'], props: { age: 3, note: '<b>x</b>' } }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }])
    yield g.addEdges('/g/s', [{ id: 'ab', src: 'a', tgt: 'b', label: 'knows' }, { id: 'loop', src: 'c', tgt: 'c' }, { id: 'de', src: 'd', tgt: 'e' }])
    yield view.show('/g/s/main', ['a', 'b', 'c', { id: 'd', title: 'Dee' }, 'e'], { edges: [{ id: 'de', width: 60 }] })
    yield view.place('/g/s/main', [['a', -200, 0], ['b', 200, 0], ['c', 0, 150], ['d', -200, -200], ['e', 200, -200]])
  })`)
  const url = urlOf(await call('view', { graph: 's', name: 'main' }))
  async function openSel(options = {}) {
    const { ctx, page } = await newPage({ viewport: { width: 1280, height: 720 }, ...options })
    await page.goto(url)
    await page.waitForFunction(() => ['view', 'dropped'].includes(window.__quiver?.head.head) && window.__quiver.G.ids.length > 0, null, { timeout: 15000 })
    // The first fit comes with the first draw, so the camera of the test comes after it.
    await sleep(200)
    await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
    await sleep(200)
    return { ctx, page }
  }
  // The tabs that earlier tests closed have rows too, with page 'away'. These tests read the open pages.
  const openSelection = async path => (await run(`return yield cam.selection('${path}')`)).filter(r => r.page === 'open')
  const serverSel = async () => (await openSelection('/g/s/main')).map(({ nodes, edges }) => ({ nodes, edges }))
  const serverIs = (...want) => until(`the server has ${JSON.stringify(want)}`, async () => JSON.stringify(await serverSel()) === JSON.stringify(want))
  return { openSel, openSelection, serverSel, serverIs }
}
