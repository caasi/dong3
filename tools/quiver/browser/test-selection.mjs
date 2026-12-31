// Browser tests of the quiver page (#158): a click, a tap and the agent select nodes and edges, and what takes a click.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { end, sleep, until } from '../harness.mjs'
import { start, closed, sessionOf } from './harness.mjs'
import { sel, at, selOf, none, selIs, clickAt, shiftClick, panelText } from './sel.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let call, run, openSel, openSelection, serverIs
before(async () => {
  const h = await start()
  ;({ call, run } = h)
  ;({ openSel, openSelection, serverIs } = await sel(h))
  // Two pairs of discs whose edges are too short to show, so each pair has a mark. h1, h2: radius 10, centers 28 px
  // apart, so the tick is at x = 13 to 15 and y = -4 to 4, and the line of each hidden edge is at x = 12 to 16. d1, d2:
  // radius 30, centers 66 px apart, 150 px lower, so the minimum area of its tick goes past the two discs. e1, e2: as h1
  // and h2, 150 px higher, with one edge, so its line is straight: two parallel edges bend off y = 0.
  await run(`yield* task('hidden', function* () {
    yield g.addGraph('/g/hidden')
    yield g.addNodes('/g/hidden', ['d1', 'd2', 'e1', 'e2', 'h1', 'h2'].map(id => ({ id })))
    yield g.addEdges('/g/hidden', [{ id: 'd', src: 'd1', tgt: 'd2' }, { id: 'one', src: 'e1', tgt: 'e2' }, { id: 'h', src: 'h1', tgt: 'h2' }, { id: 'back', src: 'h2', tgt: 'h1' }])
    // No names: a name lies over a mark that is this close to its node.
    yield view.show('/g/hidden/main', [['d1', 30], ['d2', 30], ['h1', 10], ['h2', 10], ['e1', 10], ['e2', 10]].map(([id, radius]) => ({ id, radius, title: '' })))
    yield view.place('/g/hidden/main', [['h1', 0, 0], ['h2', 28, 0], ['d1', 0, -150], ['d2', 66, -150], ['e1', 0, 150], ['e2', 28, 150]])
  })`)
})
after(end)

test('a click selects a node or an edge: the hit areas, node over edge, and the server has the selection', async () => {
  const { ctx, page } = await openSel()
  for (const [x, y, want, why] of [
    [-200, 0, { nodes: ['a'], edges: [] }, 'the center of a node'],
    [-200, 22, { nodes: ['a'], edges: [] }, 'the edge of the 44 px target'],
    [-200, 24, none, '2 px outside'],
    [0, 12, { nodes: [], edges: ['ab'] }, 'the edge of the 24 px band'],
    [0, -14, none, '2 px outside the band'],
    [-190, 0, { nodes: [], edges: ['ab'] }, 'on the line of an edge and near a node: the drawn shape wins over the minimum area'],
    [-190, 3, { nodes: ['a'], edges: [] }, 'off the line, in both minimum areas: the node wins'],
    [22, 172, { nodes: [], edges: ['loop'] }, 'the far side of a loop'],
    [0, -172, { nodes: [], edges: ['de'] }, 'a wide edge takes a click up to half its width'],
    [0, -166, none, 'and no farther'],
    [80, -155, { nodes: [], edges: ['de'] }, 'the arrow head of a wide edge, 45 px from its center line'],
    [80, -143, none, 'and not past the head'],
  ]) {
    await clickAt(page, x, y)
    assert.deepEqual(await selOf(page), want, `${why} (${x}, ${y})`)
    await serverIs(want)
  }
  await closed(ctx)
})

test('Shift-click adds and removes, a click on nothing ends the selection, a drag pans and selects nothing', async () => {
  const { ctx, page } = await openSel()
  await clickAt(page, -200, 0)
  await shiftClick(page, 200, 0)
  await shiftClick(page, 0, 0)
  assert.deepEqual(await selOf(page), { nodes: ['a', 'b'], edges: ['ab'] })
  await shiftClick(page, -200, 0)
  assert.deepEqual(await selOf(page), { nodes: ['b'], edges: ['ab'] })
  await shiftClick(page, 0, 80)
  assert.deepEqual(await selOf(page), { nodes: ['b'], edges: ['ab'] }, 'Shift-click on nothing changes nothing')
  await serverIs({ nodes: ['b'], edges: ['ab'] })
  await clickAt(page, 200, 0)
  assert.deepEqual(await selOf(page), { nodes: ['b'], edges: [] }, 'a click selects only its item')
  await clickAt(page, 0, 80)
  assert.deepEqual(await selOf(page), none)
  await serverIs(none)
  await page.mouse.move(...at(-200, 0)); await page.mouse.down(); await page.mouse.move(...at(-140, 30), { steps: 5 }); await page.mouse.up()
  assert.deepEqual(await selOf(page), none, 'a drag from a node selects nothing')
  assert.deepEqual(await page.evaluate(() => [window.__quiver.cam.x, window.__quiver.cam.y]), [-60, -30], 'it pans')
  await page.mouse.move(...at(-140, 30)); await page.mouse.down(); await page.mouse.move(at(-140, 30)[0] + 3, at(-140, 30)[1] + 3); await page.mouse.up()
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] })
  assert.deepEqual(await page.evaluate(() => [window.__quiver.cam.x, window.__quiver.cam.y]), [-60, -30], 'it does not pan')
  await page.mouse.move(...at(-140, 30))
  await page.waitForFunction(() => document.getElementById('gl').style.cursor === 'pointer')
  await closed(ctx)
})

test('the agent sets the selection of each page, two tabs do not share one, a view change cuts it, and a reload keeps it', async () => {
  const { ctx, page } = await openSel()
  const two = await openSel()
  const all = { nodes: ['a', 'e'], edges: ['ab'] }, less = { nodes: ['a'], edges: ['ab'] }, b = { nodes: ['b'], edges: [] }
  await run(`for (const session of ${JSON.stringify([await sessionOf(page), await sessionOf(two.page)])}) yield cam.select('/g/s/main', { session, nodes: ['a', 'e'], edges: ['ab'] })`)
  await selIs(page, all)
  await selIs(two.page, all)
  assert.match(await panelText(page), /3 items/)
  const whole = JSON.parse((await call('run', { code: `return yield g.count('/g/s')` })).content[0].text)
  assert.deepEqual(whole.selection.filter(r => r.page === 'open').map(({ nodes, edges }) => ({ nodes, edges })), [all, all].map(s => ({ nodes: s.nodes.length, edges: s.edges.length })))
  await clickAt(two.page, 200, 0)
  await selIs(two.page, b)
  await serverIs(all, b)
  assert.deepEqual(await selOf(page), all, 'the other tab keeps its own')
  await closed(two.ctx)
  await run(`yield* task('rm', function* () { yield view.remove('/g/s/main', ['e']) })`)
  await selIs(page, less)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 4)
  await page.goBack()
  await page.waitForFunction(() => window.__quiver.G.ids.length === 5, null, { timeout: 8000 })
  await selIs(page, less)
  await page.reload()
  await page.waitForFunction(() => window.__quiver?.G.ids.length === 5, null, { timeout: 15000 })
  await selIs(page, less)
  assert.match(await panelText(page), /2 items/)
  await run(`yield* task('back', function* () { yield view.add('/g/s/main', ['e']); yield view.place('/g/s/main', [['e', 200, -200]]) })`)
  await closed(ctx)
})

test('a late POST is refused and the page shows what the server has, and Back to another graph shows the selection of that graph', async () => {
  await run(`yield* task('other', function* () { yield g.addGraph('/g/o'); yield g.addNodes('/g/o', [{ id: 'a' }, { id: 'z' }]); yield view.show('/g/o/main', ['a', 'z']) })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await clickAt(page, -200, 0)
  await serverIs({ nodes: ['a'], edges: [] })
  const held = []
  await page.route('**/selection?*', route => held.push(route))
  await clickAt(page, 200, 0)
  assert.deepEqual(await selOf(page), { nodes: ['b'], edges: [] }, 'the page shows the click at once')
  await run(`yield* task('rm', function* () { yield view.remove('/g/s/main', ['e']) })`)
  await selIs(page, { nodes: ['a'], edges: [] })
  const answer = page.waitForResponse(r => r.url().includes('/selection?'))
  await held[0].continue()
  assert.equal((await answer).status(), 409)
  await serverIs({ nodes: ['a'], edges: [] })
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] })
  await page.unroute('**/selection?*')
  await run(`yield cam.go('/g/s/main', '/g/o/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await selIs(page, none)
  await run(`yield cam.select('/g/o/main', { session: '${session}', nodes: ['z'] })`)
  await selIs(page, { nodes: ['z'], edges: [] })
  await page.goBack()
  await page.waitForFunction(() => window.__quiver.G.ids.length === 4, null, { timeout: 8000 })
  await selIs(page, { nodes: ['a'], edges: [] })
  await page.goForward()
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2, null, { timeout: 8000 })
  await selIs(page, { nodes: ['z'], edges: [] })
  await run(`yield* task('back', function* () { yield view.add('/g/s/main', ['e']); yield view.place('/g/s/main', [['e', 200, -200]]) })`)
  await closed(ctx)
})

test('a phone: a tap selects, a long press adds and removes, and the panel is at the bottom with a limit', async () => {
  const { ctx, page } = await openSel({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  // At zoom 0.5, the nodes a and b are at 95 and 295 of the 390 px of the screen.
  await page.evaluate(() => { window.__quiver.cam.k = 0.5; dispatchEvent(new Event('resize')) })
  const cdp = await ctx.newCDPSession(page)
  const touch = async (x, y, ms) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await sleep(ms)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await sleep(100)
  }
  await touch(95, 422, 50)
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] })
  await touch(295, 422, 800)
  assert.deepEqual(await selOf(page), { nodes: ['a', 'b'], edges: [] }, 'a long press adds, and its release does nothing')
  await touch(295, 422, 800)
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] })
  await touch(195, 300, 800)
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] }, 'a long press on nothing changes nothing')
  const box = await page.locator('#panel').boundingBox()
  assert.equal(await page.locator('#mini').isVisible(), false, 'the minimap does not show through the panel')
  assert.ok(box.x === 0 && box.width === 390 && Math.abs(box.y + box.height - 844) < 1 && box.height <= 0.45 * 844 + 1, JSON.stringify(box))
  await closed(ctx)
})

test('a drawn shape wins over a minimum area: a click inside a large disc takes it, not a point node near it', async () => {
  await run(`yield* task('hit', function* () {
    yield g.addGraph('/g/hit')
    yield g.addNodes('/g/hit', [{ id: 'disc' }, { id: 'point' }])
    yield view.show('/g/hit/main', [{ id: 'disc', radius: 60 }, 'point'])
    yield view.place('/g/hit/main', [['disc', 0, 0], ['point', 75, 0]])
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/hit/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await clickAt(page, 55, 0)
  assert.deepEqual(await selOf(page), { nodes: ['disc'], edges: [] }, '5 px inside the disc and 20 px from the point')
  await clickAt(page, 65, 0)
  assert.deepEqual(await selOf(page), { nodes: ['point'], edges: [] }, 'outside the disc')
  await closed(ctx)
})

test('a large disc takes a click in its whole size, a drawing of cam.render has no selection, the panel stays above the minimap, and a failed read says so and is read again', async () => {
  await run(`yield* task('big', function* () {
    yield g.addGraph('/g/big')
    yield g.addNodes('/g/big', [{ id: 'n', props: Object.fromEntries(Array.from({ length: 60 }, (_, i) => ['p' + i, i])) }, { id: 'm' }])
    yield view.show('/g/big/main', [{ id: 'n', radius: 60 }, 'm'])
    yield view.place('/g/big/main', [['n', 0, 0], ['m', 300, 0]])
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/big/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await page.route('**/node?*', r => r.abort())
  await clickAt(page, 58, 0)
  assert.deepEqual(await selOf(page), { nodes: ['n'], edges: [] }, '58 px from the center of a disc of radius 60')
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('The details did not load.'))
  assert.equal((await panelText(page)).includes('PROPERTIES'), false)
  await clickAt(page, 0, -64)
  assert.deepEqual(await selOf(page), none, '4 px outside the disc')
  await page.unroute('**/node?*')
  const shot = async () => fs.readFileSync((await run(`return yield cam.render('/g/big/main', { box: { x0: -200, y0: -150, x1: 200, y1: 150 }, px: 400 })`)).path)
  const plain = await shot()
  await clickAt(page, 0, 0)
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
  assert.ok((await shot()).equals(plain), 'the picture of the agent is the same with a selection')
  const panel = await page.locator('#panel').boundingBox(), mini = await page.locator('#mini').boundingBox()
  assert.ok(panel.y + panel.height <= mini.y, `a long panel ends above the minimap: ${JSON.stringify({ panel, mini })}`)
  await closed(ctx)
})

test('while the drawing is not the view of the URL, a click and a long press do nothing and no hand cursor shows', async () => {
  await run(`yield* task('twin', function* () {
    yield g.addGraph('/g/twin')
    yield g.addNodes('/g/twin', [{ id: 'a' }, { id: 'b' }])
    yield view.show('/g/twin/main', ['a', 'b'])
    yield view.show('/g/s/other', ['a', 'b'])
  })`)
  for (const to of ['/g/twin/main', '/g/s/other']) {
    const { ctx, page } = await openSel({ hasTouch: true }), session = await sessionOf(page)
    const cdp = await ctx.newCDPSession(page)
    const longPress = async (x, y) => {
      const [sx, sy] = at(x, y)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy }] })
      await sleep(800)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await sleep(150)
    }
    const cursor = () => page.evaluate(() => document.getElementById('gl').style.cursor)
    await clickAt(page, 200, 0)
    await serverIs({ nodes: ['b'], edges: [] })
    await page.mouse.move(...at(-200, 0))
    await page.waitForFunction(() => document.getElementById('gl').style.cursor === 'pointer')
    const held = [], posts = []
    await page.route(u => u.pathname.endsWith('/data'), r => held.push(r))
    page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/selection?')) posts.push(r.url()) })
    await run(`yield cam.go('/g/s/main', '${to}', { session: '${session}' })`)
    await until('the load of the new view is held', () => held.length === 1)
    // The stream gives the selection of the new place: empty in another graph, b in another view of the graph.
    const want = to === '/g/s/other' ? { nodes: ['b'], edges: [] } : none
    await selIs(page, want)
    assert.equal(await cursor(), '', `${to}: the hand cursor goes with the move`)
    await page.mouse.move(at(-200, 0)[0] + 1, at(-200, 0)[1])
    assert.equal(await cursor(), '', `${to}: no hand cursor over the old drawing`)
    await clickAt(page, -200, 0)
    await clickAt(page, 0, 80)
    await longPress(-200, 0)
    assert.deepEqual(await selOf(page), want, `${to}: the selection does not change`)
    assert.deepEqual(posts, [], `${to}: no POST`)
    await held[0].continue()
    await page.waitForFunction(() => !window.__quiver.loading && window.__quiver.G.ids.length === 2)
    await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
    const [x, y] = await page.evaluate(() => { const g = window.__quiver.G, i = g.ids.indexOf('a'); return [g.x[i], g.y[i]] })
    await clickAt(page, x, y)
    assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] }, `${to}: a click works again after the draw`)
    assert.equal(posts.length, 1)
    await closed(ctx)
  }
})

test('a POST of a selection that fails: the page shows again the last value that the server sent', async () => {
  const { ctx, page } = await openSel()
  await clickAt(page, -200, 0)
  await serverIs({ nodes: ['a'], edges: [] })
  const a = { nodes: ['a'], edges: [] }
  for (const [why, fail] of [['refused', r => r.fulfill({ status: 413, body: 'too large' })], ['a failed fetch', r => r.abort()]]) {
    const held = []
    await page.route('**/selection?*', r => held.push(r))
    await shiftClick(page, 200, 0)
    assert.deepEqual(await selOf(page), { nodes: ['a', 'b'], edges: [] }, `${why}: the page shows the click at once`)
    await fail(held[0])
    await selIs(page, a)
    assert.equal(await page.locator('#panel h1').textContent(), 'a', `${why}: the panel has the one item, not a list`)
    await serverIs(a)
    await page.unroute('**/selection?*')
  }
  await closed(ctx)
})

async function openHidden() {
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/hidden/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 6 && !window.__quiver.loading)
  await sleep(200)
  return { ctx, page }
}
const onlyEdges = (...edges) => ({ nodes: [], edges })
const hiddenIs = want => until(`the server has ${JSON.stringify(want)}`, async () => JSON.stringify((await openSelection('/g/hidden/main')).map(({ nodes, edges }) => ({ nodes, edges }))) === JSON.stringify([want]))
test('a hidden edge takes no click: its line, off the mark, gives the node near it', async () => {
  const { ctx, page } = await openHidden()
  await clickAt(page, 12, 150)
  assert.deepEqual(await selOf(page), { nodes: ['e1'], edges: [] })
  await closed(ctx)
})

test('a click on a mark selects all its hidden edges, and a node wins on its disc and between minimum areas', async () => {
  const { ctx, page } = await openHidden(), session = await sessionOf(page)
  for (const [x, y, want, why] of [
    [14, 0, onlyEdges('back', 'h'), 'the middle of the tick'],
    [14, -4, onlyEdges('back', 'h'), 'the end of the tick'],
    [9, 0, { nodes: ['h1'], edges: [] }, 'a disc beside the tick'],
    [14, -16, { nodes: ['h1'], edges: [] }, 'in the minimum areas of the mark and of two nodes'],
    [33, -160, onlyEdges('d'), 'in the minimum area of the mark alone'],
    [33, -172, none, 'and not farther than 12 px from the tick'],
  ]) {
    await clickAt(page, x, y)
    assert.deepEqual(await selOf(page), want, `${why} (${x}, ${y})`)
    await hiddenIs(want)
  }
  await page.mouse.move(...at(14, 0))
  await page.waitForFunction(() => document.getElementById('gl').style.cursor === 'pointer')
  await clickAt(page, 0, 0)
  await shiftClick(page, 14, 0)
  await hiddenIs({ nodes: ['h1'], edges: ['back', 'h'] })
  await shiftClick(page, 14, 0)
  await hiddenIs({ nodes: ['h1'], edges: [] })
  // Only some of the edges of the mark are selected: a Shift-click adds the others.
  await run(`yield cam.select('/g/hidden/main', { session: '${session}', edges: ['h'] })`)
  await selIs(page, onlyEdges('h'))
  await shiftClick(page, 14, 0)
  await hiddenIs(onlyEdges('back', 'h'))
  await closed(ctx)
})

test('a selected edge or its mark keeps its own color at full strength inside a band, and the rest is dim', async () => {
  const { ctx, page } = await openHidden(), session = await sessionOf(page)
  const pixel = async (x, y) => (await page.evaluate(([x, y]) => window.__quiver.pixel(x, y), [x, y])).slice(0, 3)
  const near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 8)
  const own = (await page.evaluate(() => window.__quiver.G.colors[0])).slice(0, 3)
  const isOwn = async (x, y) => near(await pixel(x, y), own), isBand = async (x, y) => near(await pixel(x, y), [0x84, 0xb9, 0xcb])
  const other = at(33, -153), disc = at(0, 150), background = [0x0e, 0x0f, 0x12]
  const before = { other: await pixel(...other), disc: await pixel(...disc) }
  const dim = c => c.map((v, i) => background[i] + 0.4 * (v - background[i]))
  assert.equal(near(dim(before.disc), before.disc), false, 'a dim disc differs from a disc')
  assert.equal(await isBand(...at(19, 0)), false)
  await run(`yield cam.select('/g/hidden/main', { session: '${session}', edges: ['h'] })`)
  await selIs(page, onlyEdges('h'))
  assert.equal(await isOwn(...at(14, -3)), true, 'the mark of h has its own color')
  // The mark is at x = 13 to 15, and the band is 3 to 5 px from it.
  assert.equal(await isBand(...at(18.5, 0)), true, 'a band goes around the mark of h')
  assert.equal(near(await pixel(...other), dim(before.other)), true, 'the other mark is dim')
  assert.equal(near(await pixel(...disc), dim(before.disc)), true, 'a disc that is not selected is dim')
  // At 5 px for each world unit, the edge d shows as a line and has no mark. Its line, 1 px wide, is on the row 360 of px.
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 33, y: -149.9, k: 5 }); dispatchEvent(new Event('resize')) })
  await sleep(200)
  await clickAt(page, -33, 150)
  assert.deepEqual(await selOf(page), none, 'nothing is at the old place of the mark in this zoom')
  await page.mouse.click(640, 360)
  await hiddenIs(onlyEdges('d'))
  assert.equal(await isOwn(632, 360), true, 'the line of d has its own color')
  for (const y of [356, 364]) assert.equal(await isBand(632, y), true, `a band is 4 px from the line of d, at ${y}`)
  for (const y of [358, 362, 352, 368]) assert.equal(await isBand(632, y), false, `no band 2 px or 8 px from the line of d, at ${y}`)
  // The head is at d2, right of the middle, and it is wider than the line.
  assert.equal(await isOwn(641, 358), true, 'the head of the arrow has its own color')
  assert.equal(await isBand(640, 352), true, 'the band goes around the head')
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
  await run(`yield cam.select('/g/hidden/main', { session: '${session}' })`)
  await selIs(page, none)
  assert.deepEqual({ other: await pixel(...other), disc: await pixel(...disc) }, before, 'with no selection, nothing is dim')
  await closed(ctx)
})

test('a page whose view did not load takes no click and no long press and shows no hand cursor', async () => {
  await run(`yield* task('unread', function* () {
    yield g.addGraph('/g/unread')
    yield g.addNodes('/g/unread', [{ id: 'a' }, { id: 'b' }])
    yield view.show('/g/unread/main', ['a', 'b'])
    yield view.place('/g/unread/main', [['a', -200, 0], ['b', 200, 0]])
  })`)
  const server = async () => (await openSelection('/g/unread/main')).map(({ nodes, edges }) => ({ nodes, edges }))
  const { ctx, page } = await openSel({ hasTouch: true }), session = await sessionOf(page)
  const cdp = await ctx.newCDPSession(page)
  await run(`yield cam.go('/g/s/main', '/g/unread/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2 && !window.__quiver.loading)
  await sleep(200)
  await clickAt(page, -200, 0)
  const a = [{ nodes: ['a'], edges: [] }]
  await until('the server has a', async () => JSON.stringify(await server()) === JSON.stringify(a))
  await page.route(u => u.pathname.endsWith('/data'), r => r.abort())
  const posts = []
  page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/selection?')) posts.push(r.url()) })
  await run(`yield* task('move', function* () { yield view.place('/g/unread/main', [['a', -200, 10]]) })`)
  await page.waitForFunction(() => window.__quiver.hint?.startsWith('could not read view'))
  await clickAt(page, -200, 0)
  await clickAt(page, 0, 80)
  const [x, y] = at(-200, 0)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
  await sleep(800)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.mouse.move(...at(-199, 0))
  await sleep(150)
  assert.deepEqual(posts, [], 'no POST')
  assert.deepEqual(await selOf(page), a[0])
  assert.deepEqual(await server(), a)
  assert.equal(await page.evaluate(() => document.getElementById('gl').style.cursor), '')
  await closed(ctx)
})

test('a mark inside the discs of its nodes takes no click at any zoom, and cam.select selects its edge', async () => {
  // Discs of radius 10 with centers 16 px apart: they overlap, and at zoom 1 the tick at x = 8 is inside them.
  await run(`yield* task('inside', function* () {
    yield g.addGraph('/g/inside')
    yield g.addNodes('/g/inside', [{ id: 'i1' }, { id: 'i2' }])
    yield g.addEdges('/g/inside', [{ id: 'i', src: 'i1', tgt: 'i2' }])
    yield view.show('/g/inside/main', ['i1', 'i2'].map(id => ({ id, radius: 10, title: '' })))
    yield view.place('/g/inside/main', [['i1', 0, 0], ['i2', 16, 0]])
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/inside/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2 && !window.__quiver.loading)
  await sleep(200)
  for (const k of [1, 8]) {
    await page.evaluate(k => { Object.assign(window.__quiver.cam, { x: 8, y: 0, k }); dispatchEvent(new Event('resize')) }, k)
    await sleep(200)
    for (const dy of [-4, 0, 4]) {
      await page.mouse.click(640, 360 + dy)
      await sleep(150)
      const { nodes, edges } = await selOf(page)
      assert.deepEqual([nodes.length, edges], [1, []], `zoom ${k}, ${dy} px off the contact`)
    }
  }
  await run(`yield cam.select('/g/inside/main', { session: '${session}', edges: ['i'] })`)
  await selIs(page, { nodes: [], edges: ['i'] })
  await closed(ctx)
})

test('the drawn shape of a node is that of the shader: a disc is 1 px or more, and a small point is a square', async () => {
  // At zoom 1, the disc of radius 0.2 draws with radius 1 px, and a point is a square of 2 by 2 px. A click is at whole px:
  // (0, 0) is 0.5 px from the disc, and (200, 100) is 0.9 px in x and in y from the point p, 1.27 px from its center.
  // Each of the two clicks is also on the line of an edge of two other nodes.
  await run(`yield* task('tiny', function* () {
    yield g.addGraph('/g/tiny')
    yield g.addNodes('/g/tiny', ['disc', 'p', 'u', 'w', 'x', 'y'].map(id => ({ id })))
    yield g.addEdges('/g/tiny', [{ id: 'uw', src: 'u', tgt: 'w' }, { id: 'xy', src: 'x', tgt: 'y' }])
    yield view.show('/g/tiny/main', [{ id: 'disc', radius: 0.2 }, 'p', 'u', 'w', 'x', 'y'])
    yield view.place('/g/tiny/main', [['disc', 0.5, 0], ['u', -100, 0], ['w', 100, 0], ['p', 200.9, 100.9], ['x', 150, 100], ['y', 250, 100]])
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/tiny/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 6 && !window.__quiver.loading)
  await sleep(200)
  await clickAt(page, 0, 0)
  assert.deepEqual(await selOf(page), { nodes: ['disc'], edges: [] }, 'inside the drawn disc, on the line of uw')
  await clickAt(page, 200, 100)
  assert.deepEqual(await selOf(page), { nodes: ['p'], edges: [] }, 'inside the drawn square, on the line of xy')
  await closed(ctx)
})

test('a plain line has a gap at each end and stops at the base of its head, and a click in a gap is not on the edge', async () => {
  // ab is a directed edge with no look, from a (-200, 0) to b (200, 0). At zoom 24 a point has a radius of 7 px, the gap
  // is 5 px and the head is 11 px long: the line starts 12 px from a, the tip of the head is 12 px from b, and the
  // base of the head is 23 px from b.
  const { ctx, page } = await openSel()
  const look = async (x, dx) => {
    await page.evaluate(x => { Object.assign(window.__quiver.cam, { x, y: 0, k: 24 }); dispatchEvent(new Event('resize')) }, x)
    await sleep(200)
    // Four rows around the line: a line 1 px wide is in one or two of them.
    return page.evaluate(([dx]) => [-2, -1, 0, 1].map(dy => window.__quiver.pixel(640 + dx, 360 + dy)), [dx])
  }
  const bg = (await look(-200, -100))[0], same = (p, q) => p.every((c, i) => Math.abs(c - q[i]) <= 2)
  assert.ok((await look(-200, 9)).every(p => same(p, bg)), 'the gap at the src end has nothing drawn')
  assert.ok((await look(-200, 16)).some(p => !same(p, bg)), 'the line is drawn after the gap at the src end')
  assert.ok((await look(200, -9)).every(p => same(p, bg)), 'the gap between the tip of the head and the tgt end has nothing drawn')
  const strong = rows => rows.reduce((p, q) => Math.abs(q[0] - bg[0]) + Math.abs(q[1] - bg[1]) + Math.abs(q[2] - bg[2]) > Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) ? q : p)
  // Which of the colors of a and b a pixel of the line has: the angle between the two colors, from the background.
  const colors = await page.evaluate(() => window.__quiver.G.colors.slice(0, 2).map(c => [...c].slice(0, 3)))
  const off = p => p.slice(0, 3).map((c, i) => c - bg[i]), cos = (p, q) => p.reduce((s, c, i) => s + c * q[i], 0) / Math.hypot(...p) / Math.hypot(...q)
  const nearer = p => cos(off(p), off(colors[0])) > cos(off(p), off(colors[1])) ? 'a' : 'b'
  assert.deepEqual([nearer(strong(await look(-200, 40))), nearer(strong(await look(200, -40)))], ['a', 'b'], `the line goes from the color of its src to the color of its tgt: ${JSON.stringify(colors)}`)
  const head = await look(200, -20)
  assert.ok(!same(head[0], bg) && head.every(p => same(p, head[0])), `the line does not show inside its head: ${JSON.stringify(head)}`)
  await page.mouse.click(640 - 9, 360); await sleep(150)
  assert.deepEqual(await selOf(page), { nodes: ['b'], edges: [] }, 'a click in the gap')
  await page.mouse.click(640 - 60, 360); await sleep(150)
  assert.deepEqual(await selOf(page), { nodes: [], edges: ['ab'] }, 'a click on the line')
  // The selected line has the same gaps. At its src end it has the color of a, at full strength. A line 1 px wide can
  // lie over two rows of px, so the test adds the rows: 1 is the whole line.
  const own = (await page.evaluate(() => window.__quiver.G.colors[0])).slice(0, 3)
  const cover = rows => rows.reduce((sum, p) => sum + (p[0] - bg[0]) / (own[0] - bg[0]), 0)
  const gap = cover(await look(-200, 10)), line = cover(await look(-200, 16))
  assert.ok(gap < 0.1, `the selected line is not in the gap at the src end: ${gap}`)
  assert.ok(line > 0.9 && line < 1.1, `the selected line is drawn after the gap at the src end, at full strength: ${line}`)
  await page.mouse.click(640 + 9, 360); await sleep(150)
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: [] }, 'a click in the gap at the src end')
  await closed(ctx)
})
