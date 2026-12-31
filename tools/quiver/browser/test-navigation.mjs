// Browser tests of the quiver page (caasi/dong3#190): the URL of the page is the fact. The page follows its name, pushes
// each place that the server sends, shows the hint when it is not at the newest view, and opens a new stream at Back and
// Forward.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { end, sleep, until } from '../harness.mjs'
import { closed, sessionOf } from './harness.mjs'
import { nav, nodesOf, segOf, hintOf, segIs, drawnIs, hintIs } from './nav.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let call, run, newPage, takeFaults, idOf, A, B, C, url, withRef, open, pagesOf, refresh
before(async () => {
  ;({ call, run, newPage, takeFaults, idOf, A, B, C, url, withRef, open, pagesOf, refresh } = await nav())
})
after(end)

test('the bare name answers 302 to its newest view: the page shows it, with no hint, and keeps nothing in history.state', async () => {
  const { ctx, page } = await open()
  assert.equal(await segOf(page), `a/:${A}`)
  assert.deepEqual(await nodesOf(page), ['n1', 'n2'])
  assert.equal(await hintOf(page), null)
  assert.equal(await page.evaluate(() => history.state), null)
  assert.deepEqual(await pagesOf(), [['a', A, A, 1]])
  await closed(ctx)
})

test('a move of the name: the page at the newest view follows with a new entry; Back shows the older view with the hint, Forward returns', async () => {
  const { ctx, page } = await open()
  const n = await page.evaluate(() => history.length)
  await run(`yield* task('show', function* () { yield view.add('/g/g/a', ['n3']) })`)
  const A2 = await idOf('a')
  await segIs(page, `a/:${A2}`); await drawnIs(page, ['n1', 'n2', 'n3'])
  assert.equal(await page.evaluate(() => history.length), n + 1, 'the move pushed a new entry')
  assert.equal(await hintOf(page), null)
  await page.goBack()
  await segIs(page, `a/:${A}`); await drawnIs(page, ['n1', 'n2'])
  await hintIs(page, 'a newer view of a')
  await until('the server holds the place of the page', async () => JSON.stringify(await pagesOf()) === JSON.stringify([['a', A, A2, 1]]))
  const late = JSON.parse((await call('run', { code: `return yield g.count('/g/g')` })).content[0].text)
  assert.deepEqual(late.behind, [{ graph: 'g', path: `/g/g/a/:${A}`, name: { tag: 'some', value: 'a' }, view: A, newest: { tag: 'some', value: A2 }, pages: 1 }])
  await run(`yield* task('again', function* () { yield view.add('/g/g/a', ['n4']) })`)
  const A3 = await idOf('a')
  await sleep(500)
  assert.equal(await segOf(page), `a/:${A}`, 'a page at an older view stays when the name moves')
  await page.goForward()
  await segIs(page, `a/:${A2}`); await drawnIs(page, ['n1', 'n2', 'n3'])
  await hintIs(page, 'a newer view of a')
  // A click on the hint is an act of the human: the bare name answers 302 to the newest view, as a new entry.
  await page.click('#hint a')
  await segIs(page, `a/:${A3}`)
  await page.waitForFunction(() => ['view', 'dropped'].includes(window.__quiver?.head.head) && window.__quiver.G.ids.length === 4, null, { timeout: 8000 })
  assert.equal(await hintOf(page), null)
  await closed(ctx)
})

test('cam.go sends the page to another name and pushes an entry, so Back returns; a fly after the go acts on the new view', async () => {
  const head = await idOf('a')
  const { ctx, page } = await open(), session = await sessionOf(page)
  const drawn = await nodesOf(page)
  // The read of the new view is slow, so the fly comes before the draw. The old view has n4 too, at another place.
  await page.route('**/data?*', r => setTimeout(() => r.continue().catch(() => {}), 600))
  assert.deepEqual(await run(`return [yield cam.go('/g/g/a', '/g/g/b', { session: '${session}' }), yield cam.fly('/g/g/b', { session: '${session}', node: 'n4', zoom: 2 })]`), [{ pages: 1 }, { pages: 1 }])
  await segIs(page, `b/:${B}`); await drawnIs(page, ['n2', 'n3', 'n4'])
  await page.waitForFunction(() => Math.abs(window.__quiver.cam.x - 10) < 1.5 && Math.abs(window.__quiver.cam.y) < 1.5, null, { timeout: 5000 })
  await page.unroute('**/data?*')
  await page.goBack()
  await segIs(page, `a/:${head}`); await drawnIs(page, drawn)
  assert.equal(await hintOf(page), null)
  await closed(ctx)
})

test('cam.go sends the page to another graph with no reload: the title, the camera and Back', async () => {
  await run(`yield* task('h', function* () {
    yield* g.addGraph('/g/h')
    yield* g.addNodes('/g/h', [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }])
    yield* view.show('/g/h/main', ['m1', 'm2', 'm3'])
    yield* view.place('/g/h/main', [['m1', 100, 100], ['m2', 105, 100], ['m3', 110, 100]])
  })`)
  const H = (await run(`return (yield* view.of('/g/h/main')).value`)), head = await idOf('a')
  const { ctx, page } = await open(), session = await sessionOf(page)
  const drawn = await nodesOf(page)
  await page.evaluate(() => { window.__doc = 1 })
  const cam0 = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual(await run(`return yield cam.go('/g/g/a', '/g/h/main', { session: '${session}' })`), { pages: 1 })
  await page.waitForFunction(h => location.pathname.endsWith(`/g/h/main/:${h}`), H, { timeout: 8000 })
  await drawnIs(page, ['m1', 'm2', 'm3'])
  assert.equal(await page.evaluate(() => window.__doc), 1, 'the same document: no reload')
  assert.equal(await page.title(), 'quiver: h')
  assert.deepEqual(await page.evaluate(() => window.__quiver.place), { form: 'nameAt', graph: 'h', name: 'main', view: H })
  const cam1 = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([cam1.x, cam1.y, cam1.k], [cam0.x, cam0.y, cam0.k], 'the camera stays: the agent flies after the go')
  assert.equal(await hintOf(page), null)
  // A move of the name of h reaches the page; a move of g does not.
  await refresh('a')
  const H2 = await run(`return yield* task('rh', function* () { return yield view.refresh('/g/h/main') })`)
  await page.waitForFunction(h => location.pathname.endsWith(`/g/h/main/:${h}`), H2, { timeout: 8000 })
  assert.deepEqual((await run(`return yield view.pages('/g/h')`)).map(p => [p.path, p.pages]), [[`/g/h/main/:${H2}`, 1]])
  await page.goBack(); await page.goBack()
  await segIs(page, `a/:${head}`); await drawnIs(page, drawn)
  assert.equal(await page.title(), 'quiver: g')
  await hintIs(page, 'a newer view of a')
  await closed(ctx)
})

test('a node fly that waits for the draw of its view comes before a later fly, not after it', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.route(u => u.pathname.endsWith('/data'), r => setTimeout(() => r.continue().catch(() => {}), 600))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}', { session: '${session}' }); yield cam.fly('/g/g/a', { session: '${session}', node: 'n4', zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: 999, y: 999, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }, null, { timeout: 8000 })
  await sleep(1500)
  const c = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([c.x, c.y], [999, 999], 'the camera stays at the target of the last fly')
  await page.unroute(u => u.pathname.endsWith('/data'))
  await closed(ctx)
})

test('a new view does not move the camera, and a pan stays over a move of the name', async () => {
  const { ctx, page } = await open()
  await page.evaluate(() => { window.__quiver.cam.x = 3; window.__quiver.cam.y = 4 })
  await refresh('a')
  const head = await idOf('a')
  await segIs(page, `a/:${head}`)
  await sleep(300)
  assert.deepEqual(await page.evaluate(() => [window.__quiver.cam.x, window.__quiver.cam.y]), [3, 4])
  await closed(ctx)
})

test('a page of one view (:id) at the newest view follows it; at an older view it stays, and the hint links to the newest view; /v/<id> redirects', async () => {
  const before = await idOf('c')
  const { ctx, page } = await open(withRef(`:${before}`))
  assert.deepEqual(await nodesOf(page), ['n1', 'n5'])
  assert.equal(await hintOf(page), null, 'the name c is at this view')
  await refresh('c')
  const after = await idOf('c')
  await segIs(page, `:${after}`)
  assert.equal(await hintOf(page), null, 'a page with no name at the newest view follows it')
  await page.goBack()
  await segIs(page, `:${before}`)
  await hintIs(page, `a newer view: ${after}`)
  await page.goForward()
  await segIs(page, `:${after}`)
  await closed(ctx)
  const { ctx: ctxOld, page: old } = await open(withRef(`:${before}`))
  await hintIs(old, `a newer view: ${after}`)
  assert.equal(await segOf(old), `:${before}`, 'a page with no name at an older view stays')
  await old.click('#hint a')
  await segIs(old, `:${after}`)
  await closed(ctxOld)
  const { ctx: ctx2, page: p2 } = await newPage()
  await p2.goto(url.replace('/g/g/a?', `/g/g/v/${B}?`))
  await p2.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 15000 })
  assert.match(p2.url(), new RegExp(`/g/g/:${B}\\?t=`))
  await closed(ctx2)
})

test('a drop of the name shows the hint with no link', async () => {
  const { ctx, page } = await open(withRef('c'))
  await run(`yield* task('drop', function* () { yield view.drop('/g/g/c') })`)
  await hintIs(page, 'the name c was dropped')
  assert.equal(await page.locator('#hint a').count(), 0)
  await closed(ctx)
})

test('a reload keeps the place of the URL; a page at an older view still has the hint', async () => {
  // The name has a view that is newer than A, also when this test runs alone.
  await refresh('a')
  const head = await idOf('a')
  const { ctx, page } = await open(withRef(`a/:${A}`))
  await hintIs(page, 'a newer view of a')
  await page.reload()
  await page.waitForFunction(() => ['view', 'dropped'].includes(window.__quiver?.head.head), null, { timeout: 15000 })
  assert.equal(await segOf(page), `a/:${A}`)
  await hintIs(page, 'a newer view of a')
  assert.ok(head !== A)
  await closed(ctx)
})

test('an event of an unknown kind is reported and does not move the page', async () => {
  const { ctx, page } = await newPage()
  assert.deepEqual(takeFaults(), [], 'no page fault before this test')
  // A stream that this test writes: the at of the URL, then an event that has the fields of another place but an
  // unknown kind. The unknown event comes last, so that no later at hides a page that moved to its place.
  const at = { form: 'nameAt', graph: 'g', name: 'a', view: A }
  const body = [{ kind: 'at', ...at, head: 'view', newest: A }, { kind: 'mystery', ...at, name: 'b', view: B }].map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
  await page.route('**/events?*', r => r.fulfill({ status: 200, contentType: 'text/event-stream', body }))
  const reported = new Promise(done => page.on('console', m => { if (m.text().includes('an event of an unknown kind')) done() }))
  await page.goto(withRef(`a/:${A}`))
  await reported
  assert.equal(await segOf(page), `a/:${A}`, 'the page stays at its URL')
  // The browser opens the stream again after its end, so the report can come more than one time: the page closes first.
  await closed(ctx)
  assert.deepEqual([...new Set(takeFaults())], ['quiver: an event of an unknown kind: "mystery"'], 'the console has the report')
})

test('a view whose data does not load shows the hint with a reload link', async () => {
  const { ctx, page } = await newPage()
  await page.route('**/data?*', r => r.abort())
  await page.goto(withRef(`a/:${A}`))
  await hintIs(page, `could not read view ${A}. reload`)
  await page.unroute('**/data?*')
  await page.click('#hint a')
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 15000 })
  await closed(ctx)
})

test('a move to a view whose data does not load clears the drawing of the view before it', async () => {
  const { ctx, page } = await open(withRef('b')), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.route('**/data?*', r => r.abort())
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${A}', { session: '${session}' })`)
  await segIs(page, `b/:${A}`)
  await hintIs(page, `could not read view ${A}. reload`)
  assert.deepEqual(await nodesOf(page), [], 'the page shows no view: it shows only the view of its URL')
  await closed(ctx)
})

test('while the view of the URL loads, the page shows the bar at the top; the bar goes when the load ends or fails', async () => {
  const { ctx, page } = await open(withRef('b')), session = await sessionOf(page)
  const loading = () => page.evaluate(() => window.__quiver.loading)
  assert.equal(await loading(), false)
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 1500))
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${A}', { session: '${session}' })`)
  await segIs(page, `b/:${A}`)
  assert.equal(await loading(), true, 'the URL moved and its view is not drawn yet')
  await until('the bar has a width', () => page.isVisible('#load'))
  await drawnIs(page, ['n1', 'n2'])
  assert.equal(await loading(), false)
  await until('the bar is hidden at last', async () => !(await page.isVisible('#load')))
  await page.unroute(slow)
  await page.route(slow, r => setTimeout(() => r.abort().catch(() => {}), 800))
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${C}', { session: '${session}' })`)
  await segIs(page, `b/:${C}`)
  assert.equal(await loading(), true)
  await hintIs(page, `could not read view ${C}. reload`)
  assert.equal(await loading(), false, 'a load that fails ends the bar too')
  await page.unroute(slow)
  await closed(ctx)
})

test('two loads that answer in the other order: the page draws the view of its URL, not the late answer', async () => {
  const [x, y] = await run(`return yield* task('xy', function* () { return [yield view.make('/g/g', { ids: ['n4'] }), yield view.make('/g/g', { ids: ['n5'] })] })`)
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  let slow = null
  await page.route(u => u.pathname.endsWith(`/:${x}/data`), r => { slow = new Promise(done => setTimeout(() => r.continue().catch(() => {}).then(done), 1500)) })
  await run(`return yield cam.go('/g/g/a', '/g/g/a/:${x}', { session: '${session}' })`)
  await segIs(page, `a/:${x}`)
  await run(`return yield cam.go('/g/g/a/:${x}', '/g/g/a/:${y}', { session: '${session}' })`)
  await drawnIs(page, ['n5'])
  await until('the slow load', () => slow !== null)
  await slow
  await sleep(300)
  assert.deepEqual(await nodesOf(page), ['n5'], 'the late answer of view x is not drawn')
  await closed(ctx)
})

test('a page whose session ended shows the hint "quiver is not running"', async t => {
  // A server of its own: the test ends the session, and the other tests of the file need theirs.
  const own = await nav()
  t.after(() => own.finish())
  const last = await own.open()
  // The end of the session: the stream of the open page fails, the daemon answers 404 to its new try, and the browser closes it for good.
  own.child.stdin.end()
  await hintIs(last.page, 'quiver is not running. reload')
})
