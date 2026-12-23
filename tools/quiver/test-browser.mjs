// Browser test of the real quiver page (caasi/dong3#190): the URL of the page is the fact. The page follows its name, pushes each
// place that the server sends, shows the hint when it is not at the newest view, and opens a new stream at Back and Forward.
// Needs npm ci in plugins/quiver and tools/quiver, and the Chromium of Playwright (npx playwright install chromium).
import { chromium } from 'playwright'
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-browser-'))
const DATA = path.join(tmp, 'data'), TLS = path.join(tmp, 'tls')
execFileSync('bash', [path.join(REPO, 'plugins/wingman/bin/wingman-tls'), TLS, '127.0.0.1'], { stdio: 'ignore' })
const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
fs.mkdirSync(DATA, { recursive: true })
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ host: '127.0.0.1', port, tls: { cert: `${TLS}/server.pem`, key: `${TLS}/server-key.pem`, ca: `${TLS}/ca.pem` } }))

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return
  assert.fail(`timed out: ${what}`)
}
const child = spawn(process.execPath, [path.join(REPO, 'plugins/quiver/server/quiver.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, QUIVER_DATA: DATA, QUIVER_GRACE_MS: '20000' } })
let buf = '', id = 0
const waiting = new Map()
child.stdout.on('data', d => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); waiting.delete(m.id) } })
const rpc = (method, params = {}) => new Promise(r => { waiting.set(++id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bt', version: '0' } })
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result
const run = async code => { const r = await call('run', { code }); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text).result }

let failed = false
const results = []
async function test(name, fn) {
  try { await fn(); results.push(`ok   ${name}`) } catch (e) { failed = true; results.push(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`) }
}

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
const url = (await call('view', { graph: 'g', name: 'a' })).content[0].text.match(/https:\/\/\S+/)[0]
const withRef = seg => url.replace('/g/g/a?', `/g/g/${seg}?`)

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] })
// Network errors are expected: a route fake fails, and the server answers 409 to a viewport of a place that has no stream yet. Any
// other error of a page, an uncaught exception or a console error, is a fault of page.html and fails the suite.
const network = [], faults = []
const isNetwork = t => t.startsWith('Failed to load resource:')
// Every page of the suite comes from here, so that no flow escapes the fault check.
async function newPage() {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true }), page = await ctx.newPage()
  page.on('pageerror', e => faults.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') (isNetwork(m.text()) ? network : faults).push(m.text()) })
  return { ctx, page }
}
async function open(u = url) {
  const { ctx, page } = await newPage()
  await page.goto(u)
  await page.waitForFunction(() => window.__quiver?.newest !== undefined && window.__quiver.G.ids.length > 0, null, { timeout: 15000 })
  return { ctx, page }
}
const nodesOf = page => page.evaluate(() => [...window.__quiver.G.ids].sort())
const segOf = page => page.evaluate(() => location.pathname.replace(/^.*\/g\/g\//, ''))
const hintOf = page => page.evaluate(() => window.__quiver.hint)
const pagesOf = async () => (await run(`return yield view.pages('/g/g')`)).map(p => [p.name.tag === 'some' ? p.name.value : null, p.view, p.newest.tag === 'some' ? p.newest.value : null, p.pages]).sort()
const segIs = (page, seg) => page.waitForFunction(s => location.pathname.endsWith(`/g/g/${s}`), seg, { timeout: 8000 })
const drawnIs = (page, ids) => page.waitForFunction(w => JSON.stringify([...window.__quiver.G.ids].sort()) === w, JSON.stringify(ids), { timeout: 8000 })
const hintIs = (page, text) => page.waitForFunction(t => window.__quiver.hint === t, text, { timeout: 8000 })
const refresh = name => run(`return yield* task('refresh ${name}', function* () { return yield view.refresh('/g/g/${name}') })`)
const closed = async ctx => { await ctx.close(); await sleep(300) }

await test('the bare name answers 302 to its newest view: the page shows it, with no hint, and keeps nothing in history.state', async () => {
  const { ctx, page } = await open()
  assert.equal(await segOf(page), `a/:${A}`)
  assert.deepEqual(await nodesOf(page), ['n1', 'n2'])
  assert.equal(await hintOf(page), null)
  assert.equal(await page.evaluate(() => history.state), null)
  assert.deepEqual(await pagesOf(), [['a', A, A, 1]])
  await closed(ctx)
})

await test('a move of the name: the page at the newest view follows with a new entry; Back shows the older view with the hint, Forward returns', async () => {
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
  await page.waitForFunction(() => window.__quiver?.newest !== undefined && window.__quiver.G.ids.length === 4, null, { timeout: 8000 })
  assert.equal(await hintOf(page), null)
  await closed(ctx)
})

await test('cam.go sends the page to another name and pushes an entry, so Back returns; a fly after the go acts on the new view', async () => {
  const head = await idOf('a')
  const { ctx, page } = await open()
  // The read of the new view is slow, so the fly comes before the draw. The old view has n4 too, at another place.
  await page.route('**/data?*', r => setTimeout(() => r.continue().catch(() => {}), 600))
  assert.deepEqual(await run(`return [yield cam.go('/g/g/a', '/g/g/b'), yield cam.fly('/g/g/b', { node: 'n4', zoom: 2 })]`), [{ pages: 1 }, { pages: 1 }])
  await segIs(page, `b/:${B}`); await drawnIs(page, ['n2', 'n3', 'n4'])
  await page.waitForFunction(() => Math.abs(window.__quiver.cam.x - 10) < 1.5 && Math.abs(window.__quiver.cam.y) < 1.5, null, { timeout: 5000 })
  await page.unroute('**/data?*')
  await page.goBack()
  await segIs(page, `a/:${head}`); await drawnIs(page, ['n1', 'n2', 'n3', 'n4'])
  assert.equal(await hintOf(page), null)
  await closed(ctx)
})

await test('cam.go sends the page to another graph with no reload: the title, the camera and Back', async () => {
  await run(`yield* task('h', function* () {
    yield* g.addGraph('/g/h')
    yield* g.addNodes('/g/h', [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }])
    yield* view.show('/g/h/main', ['m1', 'm2', 'm3'])
    yield* view.place('/g/h/main', [['m1', 100, 100], ['m2', 105, 100], ['m3', 110, 100]])
  })`)
  const H = (await run(`return (yield* view.of('/g/h/main')).value`)), head = await idOf('a')
  const { ctx, page } = await open()
  await page.evaluate(() => { window.__doc = 1 })
  const cam0 = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual(await run(`return yield cam.go('/g/g/a', '/g/h/main')`), { pages: 1 })
  await page.waitForFunction(h => location.pathname.endsWith(`/g/h/main/:${h}`), H, { timeout: 8000 })
  await drawnIs(page, ['m1', 'm2', 'm3'])
  assert.equal(await page.evaluate(() => window.__doc), 1, 'the same document: no reload')
  assert.equal(await page.title(), 'quiver: h')
  assert.deepEqual(await page.evaluate(() => window.__quiver.place), { graph: 'h', name: 'main', view: H })
  const cam1 = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([cam1.x, cam1.y, cam1.k], [cam0.x, cam0.y, cam0.k], 'the camera stays: the agent flies after the go')
  assert.equal(await hintOf(page), null)
  // A move of the name of h reaches the page; a move of g does not.
  await refresh('a')
  const H2 = await run(`return yield* task('rh', function* () { return yield view.refresh('/g/h/main') })`)
  await page.waitForFunction(h => location.pathname.endsWith(`/g/h/main/:${h}`), H2, { timeout: 8000 })
  assert.deepEqual((await run(`return yield view.pages('/g/h')`)).map(p => [p.path, p.pages]), [[`/g/h/main/:${H2}`, 1]])
  await page.goBack(); await page.goBack()
  await segIs(page, `a/:${head}`); await drawnIs(page, ['n1', 'n2', 'n3', 'n4'])
  assert.equal(await page.title(), 'quiver: g')
  await hintIs(page, 'a newer view of a')
  await closed(ctx)
})

await test('a node fly that waits for the draw of its view comes before a later fly, not after it', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.route(u => u.pathname.endsWith('/data'), r => setTimeout(() => r.continue().catch(() => {}), 600))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}'); yield cam.fly('/g/g/a', { node: 'n4', zoom: 2 }); yield cam.fly('/g/g/a', { x: 999, y: 999, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }, null, { timeout: 8000 })
  await sleep(1500)
  const c = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([c.x, c.y], [999, 999], 'the camera stays at the target of the last fly')
  await page.unroute(u => u.pathname.endsWith('/data'))
  await closed(ctx)
})

await test('a new view does not move the camera, and a pan stays over a move of the name', async () => {
  const { ctx, page } = await open()
  await page.evaluate(() => { window.__quiver.cam.x = 3; window.__quiver.cam.y = 4 })
  await refresh('a')
  const head = await idOf('a')
  await segIs(page, `a/:${head}`)
  await sleep(300)
  assert.deepEqual(await page.evaluate(() => [window.__quiver.cam.x, window.__quiver.cam.y]), [3, 4])
  await closed(ctx)
})

await test('a page of one view (:id) at the newest view follows it; at an older view it stays, and the hint links to the newest view; /v/<id> redirects', async () => {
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

await test('a drop of the name shows the hint with no link', async () => {
  const { ctx, page } = await open(withRef('c'))
  await run(`yield* task('drop', function* () { yield view.drop('/g/g/c') })`)
  await hintIs(page, 'the name c was dropped')
  assert.equal(await page.locator('#hint a').count(), 0)
  await closed(ctx)
})

await test('a reload keeps the place of the URL; a page at an older view still has the hint', async () => {
  const head = await idOf('a')
  const { ctx, page } = await open(withRef(`a/:${A}`))
  await hintIs(page, 'a newer view of a')
  await page.reload()
  await page.waitForFunction(() => window.__quiver?.newest !== undefined, null, { timeout: 15000 })
  assert.equal(await segOf(page), `a/:${A}`)
  await hintIs(page, 'a newer view of a')
  assert.ok(head !== A)
  await closed(ctx)
})

await test('a view whose data does not load shows the hint with a reload link', async () => {
  const { ctx, page } = await newPage()
  await page.route('**/data?*', r => r.abort())
  await page.goto(withRef(`a/:${A}`))
  await hintIs(page, `could not read view ${A}. reload`)
  await page.unroute('**/data?*')
  await page.click('#hint a')
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 15000 })
  await closed(ctx)
})

await test('a move to a view whose data does not load clears the drawing of the view before it', async () => {
  const { ctx, page } = await open(withRef('b'))
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.route('**/data?*', r => r.abort())
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${A}')`)
  await segIs(page, `b/:${A}`)
  await hintIs(page, `could not read view ${A}. reload`)
  assert.deepEqual(await nodesOf(page), [], 'the page shows no view: it shows only the view of its URL')
  await closed(ctx)
})

await test('while the view of the URL loads, the page shows the bar at the top; the bar goes when the load ends or fails', async () => {
  const { ctx, page } = await open(withRef('b'))
  const loading = () => page.evaluate(() => window.__quiver.loading)
  assert.equal(await loading(), false)
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 1500))
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${A}')`)
  await segIs(page, `b/:${A}`)
  assert.equal(await loading(), true, 'the URL moved and its view is not drawn yet')
  await until('the bar has a width', () => page.isVisible('#load'))
  await drawnIs(page, ['n1', 'n2'])
  assert.equal(await loading(), false)
  await until('the bar is hidden at last', async () => !(await page.isVisible('#load')))
  await page.unroute(slow)
  await page.route(slow, r => setTimeout(() => r.abort().catch(() => {}), 800))
  await run(`return yield cam.go('/g/g/b', '/g/g/b/:${C}')`)
  await segIs(page, `b/:${C}`)
  assert.equal(await loading(), true)
  await hintIs(page, `could not read view ${C}. reload`)
  assert.equal(await loading(), false, 'a load that fails ends the bar too')
  await page.unroute(slow)
  await closed(ctx)
})

await test('two loads that answer in the other order: the page draws the view of its URL, not the late answer', async () => {
  const [x, y] = await run(`return yield* task('xy', function* () { return [yield view.make('/g/g', { ids: ['n4'] }), yield view.make('/g/g', { ids: ['n5'] })] })`)
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  let slow = null
  await page.route(u => u.pathname.endsWith(`/:${x}/data`), r => { slow = new Promise(done => setTimeout(() => r.continue().catch(() => {}).then(done), 1500)) })
  await run(`return yield cam.go('/g/g/a', '/g/g/a/:${x}')`)
  await segIs(page, `a/:${x}`)
  await run(`return yield cam.go('/g/g/a/:${x}', '/g/g/a/:${y}')`)
  await drawnIs(page, ['n5'])
  await until('the slow load', () => slow !== null)
  await slow
  await sleep(300)
  assert.deepEqual(await nodesOf(page), ['n5'], 'the late answer of view x is not drawn')
  await closed(ctx)
})

// The camera of each frame, for the order of the flies: the page keeps no record of it.
const track = page => page.evaluate(() => { window.__track = []; const f = () => { window.__track.push([window.__quiver.cam.x, window.__quiver.cam.y]); requestAnimationFrame(f) }; requestAnimationFrame(f) })
const near = (p, x, y) => Math.abs(p[0] - x) < 1 && Math.abs(p[1] - y) < 1
await test('the flies of one run play one after another, each in its ms, so the camera tells the story', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await track(page)
  await run(`yield cam.fly('/g/g/a', { x: 100, y: 0, ms: 300, zoom: 2 }); yield cam.fly('/g/g/a', { x: -100, y: 0, ms: 300, zoom: 2 }); yield cam.fly('/g/g/a', { x: 0, y: 50, ms: 0, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x) < 1e-6 && Math.abs(c.y - 50) < 1e-6 }, null, { timeout: 8000 })
  const t = await page.evaluate(() => window.__track)
  const first = t.findIndex(p => near(p, 100, 0)), second = t.findIndex(p => near(p, -100, 0))
  assert.ok(first >= 0 && second > first, `the camera reached (100, 0), then (-100, 0): ${first}, ${second}`)
  await closed(ctx)
})

await test('a zoom of the human stops the flies that wait', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await run(`yield cam.fly('/g/g/a', { x: 300, y: 0, ms: 1500, zoom: 2 }); yield cam.fly('/g/g/a', { x: -300, y: 0, ms: 100, zoom: 2 })`)
  await sleep(400)
  await page.mouse.move(200, 200)
  await page.mouse.wheel(0, -100)
  await sleep(2000)
  const c = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.ok(Math.abs(c.x - 300) > 1 && Math.abs(c.x + 300) > 1, `the camera stopped where the human took it: ${c.x}`)
  await closed(ctx)
})

await test('a human act while a node fly waits for its load: a later fly plays at once, not after the old load', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 4000))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}'); yield cam.fly('/g/g/a', { node: 'n4', zoom: 2 })`)
  await sleep(300)
  await page.mouse.move(200, 200)
  await page.mouse.wheel(0, -100)
  await run(`yield cam.fly('/g/g/a', { x: 999, y: 999, ms: 0, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }, null, { timeout: 1500 })
  await page.unroute(slow)
  await closed(ctx)
})

await test('in a hidden tab a fly jumps to its target: no backlog of flies plays when the tab shows again', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }))
  await run(`yield cam.fly('/g/g/a', { x: 100, y: 0, ms: 5000, zoom: 2 }); yield cam.fly('/g/g/a', { x: -100, y: 7, ms: 5000, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x + 100) < 1e-6 && Math.abs(c.y - 7) < 1e-6 }, null, { timeout: 1500 })
  await closed(ctx)
})

await test('in a hidden tab the page keeps only the newest fly: a node fly that waits for its load does not hold a later fly', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }))
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 3000))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}'); yield cam.fly('/g/g/a', { node: 'n4', zoom: 2 }); yield cam.fly('/g/g/a', { x: 999, y: 999, ms: 5000, zoom: 2 })`)
  const at999 = () => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }
  await page.waitForFunction(at999, null, { timeout: 1000 })
  await sleep(3500)  // the load ends: the node fly is gone, so the camera stays
  assert.ok(await page.evaluate(at999), 'the camera stays at the target of the newest fly')
  await page.unroute(slow)
  await closed(ctx)
})

await test('when the tab hides and the newest fly cannot play, the fly that plays still ends at its target', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 1500))
  // The coordinate fly plays; the node fly for B waits for its load, and the page goes on to A, so the node fly cannot play.
  await run(`yield cam.fly('/g/g/a', { x: 100, y: 0, zoom: 3, ms: 5000 }); yield cam.go('/g/g/a', '/g/g/a/:${B}'); yield cam.fly('/g/g/a', { node: 'n4', zoom: 10 }); yield cam.go('/g/g/a', '/g/g/a/:${A}')`)
  await sleep(300)
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 100) < 1e-6 && Math.abs(c.k - 3) < 1e-6 }, null, { timeout: 1500, polling: 100 })
  await page.unroute(slow)
  await closed(ctx)
})

await test('a fly that plays when the tab hides jumps to its target, and the flies after it jump too', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await run(`yield cam.fly('/g/g/a', { x: 100, y: 0, ms: 5000, zoom: 2 })`)
  await sleep(300)
  // A real background tab runs no animation frame: hold them, then hide the tab.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await run(`yield cam.fly('/g/g/a', { x: -100, y: 7, ms: 5000, zoom: 2 })`)
  // The default polling of waitForFunction is by animation frame, which the test holds.
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x + 100) < 1e-6 && Math.abs(c.y - 7) < 1e-6 }, null, { timeout: 1500, polling: 100 })
  await closed(ctx)
})

await test('the viewport of the page is stored on its stream: cam.viewport reads it at its place', async () => {
  const { ctx, page } = await open()
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a')`)).tag === 'some')
  const vp = (await run(`return yield cam.viewport('/g/g/a')`)).value
  const cam = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([vp.x, vp.y, vp.zoom], [cam.x, cam.y, cam.k])
  await closed(ctx)
})

await test('a viewport POST that is in flight when an at moves the page is sent again to the new place', async () => {
  const { ctx, page } = await open()
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a')`)).tag === 'some')
  const posts = []
  page.on('response', r => { if (r.url().includes('/viewport')) posts.push(r.status()) })
  await page.route(u => u.pathname.endsWith('/viewport'), r => setTimeout(() => r.continue().catch(() => {}), 1000))
  await page.setViewportSize({ width: 900, height: 700 })
  await sleep(500)  // the timer of 300 ms has fired: the POST is in flight
  const moved = await refresh('a')
  await segIs(page, `a/:${moved}`)
  const k = await page.evaluate(() => window.__quiver.cam.k)
  await until('the new viewport at the new place', async () => {
    const vp = await run(`return yield cam.viewport('/g/g/a/:${moved}')`)
    return vp.tag === 'some' && Math.abs(vp.value.width - 900 / k) < 1e-6
  })
  assert.deepEqual(posts, [409, 204], 'the refused POST is sent again')
  await closed(ctx)
})

await test('a refused viewport POST that comes back after a newer one does not replace it', async () => {
  const { ctx, page } = await open()
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a')`)).tag === 'some')
  const X = Number(new URL(page.url()).pathname.split(':').pop())
  await page.route(u => u.pathname.endsWith(`/a/:${X}/viewport`), r => setTimeout(() => r.continue().catch(() => {}), 1500))
  const drag = async dx => { await page.mouse.move(400, 300); await page.mouse.down(); await page.mouse.move(400 + dx, 300, { steps: 4 }); await page.mouse.up() }
  await drag(100)
  await sleep(400)  // the POST to the old place is on its way
  const moved = await refresh('a')
  await segIs(page, `a/:${moved}`)
  await drag(-250)  // a newer viewport goes to the new place before the 409 of the old POST comes back
  await sleep(2500)
  const x = await page.evaluate(() => window.__quiver.cam.x)
  assert.equal((await run(`return yield cam.viewport('/g/g/a')`)).value.x, x, 'the server has the camera of the page')
  await closed(ctx)
})

// The daemon stops while the page is open, and the name moves: the browser opens the stream again with its Last-Event-ID, and the
// first at moves the page. The viewport must reach the stream at the new place.
await test('a stream that opens again at a new place gets the viewport of the page', async () => {
  const { ctx, page } = await open()
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a')`)).tag === 'some')
  const daemon = execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n').find(l => l.includes(`${DATA}/daemon/daemon-v`))
  process.kill(Number(daemon.trim().split(/\s+/)[0]), 'SIGKILL')
  await sleep(300)
  const moved = await refresh('a')
  await segIs(page, `a/:${moved}`)
  // A 409 can come on the way, when the stream opens before the move: the page then sends its camera again (b31ca62).
  const x = await page.evaluate(() => window.__quiver.cam.x)
  await until('the camera of the page at the new place', async () => (await run(`return yield cam.viewport('/g/g/a/:${moved}')`)).value?.x === x)
  await closed(ctx)
})

await test('a coordinate fly that comes before the first draw plays after it: the first fit does not replace it', async () => {
  const { ctx, page } = await newPage()
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 2000))
  await page.goto(url)
  await page.waitForFunction(() => window.__quiver?.newest !== undefined, null, { timeout: 8000 })
  assert.equal(await page.evaluate(() => window.__quiver.G.ids.length), 0, 'the fly comes before the first draw')
  await run(`yield cam.fly('/g/g/a', { x: 999, y: 999, zoom: 3, ms: 300 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return window.__quiver.G.ids.length > 0 && Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 && Math.abs(c.k - 3) < 1e-6 }, null, { timeout: 6000 })
  await page.unroute(slow)
  await closed(ctx)
})

await test('a directed edge has the head of an arrow at its tgt end, as a line and as a curve; an undirected edge has none', async () => {
  // Four edges from left (x 0) to right (x 20): rows 0 and 1 are plain GL lines, rows 2 and 3 are curves (a width look).
  await run(`yield* task('arrows', function* () {
    yield* g.addGraph('/g/arrows')
    yield* g.addNodes('/g/arrows', [0, 1, 2, 3].flatMap(i => [{ id: 'l' + i }, { id: 'r' + i }]))
    yield* g.addEdges('/g/arrows', [{ id: 'e0', src: 'l0', tgt: 'r0' }, { id: 'e1', ends: ['l1', 'r1'] }, { id: 'e2', src: 'r2', tgt: 'l2' }, { id: 'e3', ends: ['r3', 'l3'] }])
    yield* view.show('/g/arrows/main', [0, 1, 2, 3].flatMap(i => ['l' + i, 'r' + i]), { edges: [{ id: 'e2', width: 0.1 }, { id: 'e3', width: 0.1 }] })
    yield* view.place('/g/arrows/main', [0, 1, 2, 3].flatMap(i => [['l' + i, 0, 6 * i], ['r' + i, 20, 6 * i]]))
  })`)
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/arrows/main?'))
  assert.deepEqual(await page.evaluate(() => { const { lines, heads, curves } = window.__quiver.G; return { lines, heads, curves } }), { lines: 2, heads: 1, curves: 2 })
  // Only the WebGL canvas: the names of the nodes are on another canvas, beside the left ends.
  await page.addStyleTag({ content: '#text, #mini, #hud { visibility: hidden }' })
  await sleep(500)
  const shot = (await page.screenshot()).toString('base64')
  // How wide the drawing is near each end of each edge: the most pixels that are not the background in one column
  // of a box. The box starts 12 px off the center of the node, so the point of the node is not in it. A stroke is a
  // few px wide, and the head of an arrow is wider. The page has y up (toScreen).
  const counts = await page.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode()
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const g2 = c.getContext('2d'); g2.drawImage(img, 0, 0)
    const { cam } = window.__quiver, W = innerWidth, H = innerHeight
    const bg = g2.getImageData(W - 3, 3, 1, 1).data
    const drawn = (x, y, w, h) => { const d = g2.getImageData(Math.round(x), Math.round(y), w, h).data; const col = new Array(w).fill(0); for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 24) col[(i / 4) % w]++; return Math.max(...col) }
    const sx = x => W / 2 + (x - cam.x) * cam.k, sy = y => H / 2 - (y - cam.y) * cam.k
    return [0, 1, 2, 3].map(i => [drawn(sx(0) + 12, sy(6 * i) - 9, 14, 18), drawn(sx(20) - 26, sy(6 * i) - 9, 14, 18)])
  }, shot)
  const [[l0, r0], [l1, r1], [l2, r2], [l3, r3]] = counts
  const all = JSON.stringify(counts)
  assert.ok(l0 > 0 && l1 > 0 && l2 > 0 && l3 > 0 && r0 > 0 && r1 > 0 && r2 > 0 && r3 > 0, `each edge is drawn near each end: ${all}`)
  assert.ok(r0 >= l0 + 3, `e0 (l0 -> r0, a line) has its head at the right: ${all}`)
  assert.equal(l1, r1, `e1 (undirected, a line) is the same at both ends: ${all}`)
  assert.ok(l2 >= r2 + 3, `e2 (r2 -> l2, a curve) has its head at the left: ${all}`)
  assert.equal(l3, r3, `e3 (undirected, a curve) is the same at both ends: ${all}`)
  await closed(ctx)
})

await test('a directed loop has a head and keeps its stroke, also with a wide stroke on a node with no radius', async () => {
  // Four nodes with no radius, each with one loop: directed and undirected with no width, then directed and undirected
  // with a width. Each node is alone, so each loop has the same direction, and the drawings differ only by the head.
  await run(`yield* task('loops', function* () {
    yield* g.addGraph('/g/loops')
    yield* g.addNodes('/g/loops', [0, 1, 2, 3].map(i => ({ id: 'n' + i })))
    yield* g.addEdges('/g/loops', [{ id: 'l0', src: 'n0', tgt: 'n0' }, { id: 'l1', ends: ['n1', 'n1'] }, { id: 'l2', src: 'n2', tgt: 'n2' }, { id: 'l3', ends: ['n3', 'n3'] }])
    yield* view.show('/g/loops/main', [0, 1, 2, 3].map(i => 'n' + i), { edges: [{ id: 'l2', width: 1 }, { id: 'l3', width: 1 }] })
    yield* view.place('/g/loops/main', [0, 1, 2, 3].map(i => ['n' + i, 10 * i, 0]))
  })`)
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/loops/main?'))
  await page.addStyleTag({ content: '#text, #mini, #hud { visibility: hidden }' })
  await sleep(500)
  const shot = (await page.screenshot()).toString('base64')
  // The number of pixels that are not the background in a box around each node. The box is the same for each node,
  // and it is inside the screenshot.
  const { counts, k } = await page.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode()
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const g2 = c.getContext('2d'); g2.drawImage(img, 0, 0)
    const { cam } = window.__quiver, W = innerWidth, H = innerHeight
    const bg = g2.getImageData(W - 3, 3, 1, 1).data, half = 80
    const drawn = x => { const d = g2.getImageData(Math.round(W / 2 + (x - cam.x) * cam.k) - half, Math.round(H / 2 + cam.y * cam.k) - half, 2 * half, 2 * half).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 24) n++; return n }
    return { counts: [0, 1, 2, 3].map(i => drawn(10 * i)), k: cam.k }
  }, shot)
  const [thinDirected, thin, wideDirected, wide] = counts, all = `${JSON.stringify(counts)} at zoom ${k}`
  assert.ok(thin > 0 && wide > 2 * thin, `each loop is drawn, and the wide one is wider: ${all}`)
  assert.ok(thinDirected >= thin + 15, `the head adds to a loop with no width: ${all}`)
  // The head of a loop is past the end of its curve, so the head takes no part of the stroke. When the head took
  // the place of a part of the curve, a wide directed loop lost about half of its pixels.
  assert.ok(wideDirected >= 0.6 * wide, `a wide directed loop keeps the stroke of its way out: ${all}`)
  await closed(ctx)
})

await test('cam.snapshot: the page draws a picture of a box for its own camera, and the window of the human does not change', async () => {
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/loops/main?'))
  await sleep(500)
  const before = await page.screenshot()
  // The four nodes of loops are at x = 0, 10, 20, 30 and y = 0: a box of 60 by 30 around them, 400 px wide.
  const shot = await run(`return yield cam.snapshot('/g/loops/main', { box: { x: 15, y: 0, width: 60, height: 30 }, px: 400 })`)
  const { path: file, view, ...rest } = shot
  assert.deepEqual(rest, { kind: 'ok', width: 400, height: 200, box: { x: 15, y: 0, width: 60, height: 30 }, zoom: 400 / 60, names: { kind: 'drawn' }, marks: 0 })
  assert.ok(Number.isInteger(view) && view > 0, `the view of the page: ${view}`)
  // The picture: its size, no pixel with alpha, the background at a corner, and a drawing at each node and not between
  // the rows of the picture above and below the loops.
  const seen = await page.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode()
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const g2 = c.getContext('2d'); g2.drawImage(img, 0, 0)
    const d = g2.getImageData(0, 0, img.width, img.height).data, bg = [d[0], d[1], d[2]]
    let clear = 0
    for (let i = 3; i < d.length; i += 4) if (d[i] !== 255) clear++
    const drawn = (x0, y0, x1, y1) => { let n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = 4 * (y * img.width + x); if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 40) n++ } return n }
    // Node i is at x = 100 + 400 / 60 * 10 * i, y = 100 in the picture.
    return { size: [img.width, img.height], bg, clear, nodes: [0, 1, 2, 3].map(i => drawn(Math.round(100 + 400 / 6 * i) - 30, 60, Math.round(100 + 400 / 6 * i) + 30, 140)), edge: drawn(0, 0, 400, 12) }
  }, fs.readFileSync(file).toString('base64'))
  assert.deepEqual(seen.size, [400, 200], `the size of the picture: ${seen.size}`)
  assert.deepEqual([seen.bg, seen.clear, seen.edge], [[14, 15, 18], 0, 0], `the background of the page under each pixel, and nothing at the upper edge: ${JSON.stringify(seen)}`)
  assert.ok(seen.nodes.every(n => n > 20), `each node and its loop is in the picture: ${seen.nodes}`)
  await sleep(300)
  assert.ok(before.equals(await page.screenshot()), 'the window of the human shows the same pixels after the snapshot')
  // With no box, the picture is the viewport of the page: the same shape as the window, with px on its longer side.
  const whole = await run(`return yield cam.snapshot('/g/loops/main')`)
  const win = await page.evaluate(() => [innerWidth, innerHeight, window.__quiver.cam.x, window.__quiver.cam.y, window.__quiver.cam.k])
  assert.ok(whole.kind === 'ok' && whole.width === 600 && Math.abs(whole.height - 600 * win[1] / win[0]) <= 0.5, `the picture of the viewport: ${JSON.stringify(whole)} in the window ${win}`)
  assert.deepEqual(whole.box, { x: win[2], y: win[3], width: win[0] / win[4], height: win[1] / win[4] }, `the box of the viewport: ${JSON.stringify(whole.box)} in the window ${win}`)
  // A write and a picture in one run: the page gets the at of the commit before the request, and answers after it has drawn the new view.
  // So the picture is the one that a later run gets, and not the picture of the view before the write.
  const far = `cam.snapshot('/g/loops/main', { box: { x: 0, y: 30, width: 40, height: 100 }, px: 400 })`
  const old = await run(`return yield ${far}`)
  const wrote = await run(`const id = yield* task('move', function* () { return yield view.place('/g/loops/main', [['n0', 0, 60]]) }); return { id, shot: yield ${far} }`)
  assert.equal(wrote.shot.view, wrote.id, `the picture is of the view that the run made: ${JSON.stringify(wrote)}`)
  await sleep(1000)
  const later = await run(`return yield ${far}`)
  const [oldPng, wrotePng, laterPng] = [old, wrote.shot, later].map(r => fs.readFileSync(r.path))
  assert.ok(wrotePng.equals(laterPng) && !wrotePng.equals(oldPng), 'the picture of the run that wrote shows the write')
  // A second page of the name that is behind (Back) is not asked: the picture is still of the newest view.
  const two = await open(url.replace('/g/g/a?', '/g/loops/main?'))
  await sleep(500)
  await run(`yield* task('move', function* () { yield view.place('/g/loops/main', [['n0', 0, 50]]) })`)
  await sleep(500)
  await two.page.goBack()
  await sleep(500)
  const again = await run(`const id = yield* task('move', function* () { return yield view.place('/g/loops/main', [['n0', 0, 60]]) }); return { id, shot: yield ${far} }`)
  assert.equal(again.shot.view, again.id, `a page that is behind does not answer: ${JSON.stringify(again)}`)
  assert.ok(fs.readFileSync(again.shot.path).equals(laterPng), 'the same positions give the same picture')
  await closed(two.ctx)
  // Two curved edges of one pair of nodes, too short to see at the zoom of the picture, show as a mark.
  await run(`yield* task('edge', function* () { yield g.addEdges('/g/loops', [{ id: 'e12', src: 'n1', tgt: 'n2' }, { id: 'e21', src: 'n2', tgt: 'n1' }]); yield view.refresh('/g/loops/main') })`)
  await sleep(800)
  const marksBefore = await page.screenshot()
  const small = await run(`return yield cam.snapshot('/g/loops/main', { box: { x: 0, y: 0, width: 8000, height: 8000 }, px: 400 })`)
  const near = await run(`return yield cam.snapshot('/g/loops/main', { box: { x: 15, y: 0, width: 20, height: 20 }, px: 400 })`)
  assert.deepEqual([small.marks, near.marks], [1, 0], `a mark at zoom 0.05 and none at zoom 20: ${JSON.stringify([small, near])}`)
  await sleep(300)
  assert.ok(marksBefore.equals(await page.screenshot()), 'the window shows the same pixels after a picture that has a mark')
  // A lost GL context draws nothing: the page gives no answer, not an empty picture.
  await page.evaluate(() => document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
  assert.deepEqual(await run(`return yield ${far}`), { kind: 'timeout' })
  await closed(ctx)
})

const last = await open()
console.log(results.join('\n'))
console.log('network errors (expected):', network.length)
console.log('page faults:', faults.length ? faults : 'none')
if (faults.length) failed = true
// The end of the session: the stream of the open page fails, the daemon answers 404 to its new try, and the browser closes it for good.
child.stdin.end()
await test('a page whose session ended shows the hint "quiver is not running"', async () => {
  await hintIs(last.page, 'quiver is not running. reload')
})
console.log(results.at(-1))
if (faults.length) failed = true
await browser.close()
await sleep(1500)
fs.rmSync(tmp, { recursive: true, force: true })
for (const p of execFileSync('ps', ['-eo', 'pid=,args=']).toString().split('\n')) if (p.includes(`${DATA}/daemon/daemon-v`)) process.kill(Number(p.trim().split(/\s/)[0]))
process.exit(failed ? 1 : 0)
