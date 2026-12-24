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
async function newPage(options = {}) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...options }), page = await ctx.newPage()
  page.on('pageerror', e => faults.push(String(e)))
  page.on('console', m => {
    if (m.type() === 'error') (isNetwork(m.text()) ? network : faults).push(m.text())
    // The browser reports a WebGL call that is not valid as a warning.
    if (m.type() === 'warning' && m.text().includes('INVALID_')) faults.push(m.text())
  })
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
  // How wide the drawing is near each end of each edge: the most pixels that are not the background in one column
  // of a box. The box starts 12 px off the center of the node, so the point of the node is not in it. A stroke is a
  // few px wide, and the head of an arrow is wider. The page has y up (toScreen).
  const widths = async () => { await sleep(500); return page.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode()
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const g2 = c.getContext('2d'); g2.drawImage(img, 0, 0)
    const { cam } = window.__quiver, W = innerWidth, H = innerHeight
    const bg = g2.getImageData(W - 3, 3, 1, 1).data
    const drawn = (x, y, w, h) => { const d = g2.getImageData(Math.round(x), Math.round(y), w, h).data; const col = new Array(w).fill(0); for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 24) col[(i / 4) % w]++; return Math.max(...col) }
    const sx = x => W / 2 + (x - cam.x) * cam.k, sy = y => H / 2 - (y - cam.y) * cam.k
    return [0, 1, 2, 3].map(i => [drawn(sx(0) + 12, sy(6 * i) - 9, 14, 18), drawn(sx(20) - 26, sy(6 * i) - 9, 14, 18)])
  }, (await page.screenshot()).toString('base64')) }
  const heads = (counts, when) => {
  const [[l0, r0], [l1, r1], [l2, r2], [l3, r3]] = counts
  const all = `${when}: ${JSON.stringify(counts)}`
  assert.ok(l0 > 0 && l1 > 0 && l2 > 0 && l3 > 0 && r0 > 0 && r1 > 0 && r2 > 0 && r3 > 0, `each edge is drawn near each end: ${all}`)
  assert.ok(r0 >= l0 + 3, `e0 (l0 -> r0, a line) has its head at the right: ${all}`)
  assert.equal(l1, r1, `e1 (undirected, a line) is the same at both ends: ${all}`)
  assert.ok(l2 >= r2 + 3, `e2 (r2 -> l2, a curve) has its head at the left: ${all}`)
  assert.equal(l3, r3, `e3 (undirected, a curve) is the same at both ends: ${all}`)
  }
  heads(await widths(), 'no selection')
  // A selected edge keeps its shape: the band goes around a head only where the edge has one.
  await run(`yield cam.select('/g/arrows/main', { edges: ['e0', 'e1', 'e2', 'e3'] })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 4)
  heads(await widths(), 'each edge selected')
  // Far out, the two points of e0 lie on each other, and the scene draws no line between them. Only the selected line can
  // give a band there. The four places are 4 or 5 px from the middle of e0, where the band of a short line is.
  await run(`yield cam.select('/g/arrows/main', { edges: ['e0'] })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 1)
  // e0 is 20 units long and a point is 2 px wide here: at 0.05 the points lie on each other, at 0.1 they touch, and at
  // 0.101 and 0.1025 the part from rim to rim is under 0.1 px, which the mask does not catch.
  const mid = await page.evaluate(() => [innerWidth / 2, innerHeight / 2])
  for (const k of [0.05, 0.1, 0.101, 0.1025]) {
    await page.evaluate(k => { Object.assign(window.__quiver.cam, { x: 10, y: 0, k }); dispatchEvent(new Event('resize')) }, k)
    await sleep(300)
    const band = await Promise.all([[0, -4], [0, 4], [-5, 0], [5, 0]].map(([dx, dy]) => page.evaluate(([x, y]) => window.__quiver.pixel(x, y), [mid[0] + dx, mid[1] + dy])))
    assert.ok(band.some(c => Math.abs(c[0] - 0x84) < 8 && Math.abs(c[1] - 0xb9) < 8 && Math.abs(c[2] - 0xcb) < 8), `a band goes around a selected line that is about as long as a point, at zoom ${k}: ${JSON.stringify(band)}`)
  }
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

// The camera of the tests is at (0, 0) with zoom 1, so a world point (x, y) is at (640 + x, 360 - y).
await run(`yield* task('sel', function* () {
  yield g.addGraph('/g/s')
  yield g.addNodes('/g/s', [{ id: 'a', labels: ['Person'], props: { age: 3, note: '<b>x</b>' } }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }])
  yield g.addEdges('/g/s', [{ id: 'ab', src: 'a', tgt: 'b', label: 'knows' }, { id: 'loop', src: 'c', tgt: 'c' }, { id: 'de', src: 'd', tgt: 'e' }])
  yield view.show('/g/s/main', ['a', 'b', 'c', { id: 'd', title: 'Dee' }, 'e'], { edges: [{ id: 'de', width: 60 }] })
  yield view.place('/g/s/main', [['a', -200, 0], ['b', 200, 0], ['c', 0, 150], ['d', -200, -200], ['e', 200, -200]])
})`)
const at = (x, y) => [640 + x, 360 - y]
async function openSel(options = {}) {
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 720 }, ...options })
  await page.goto(url.replace('/g/g/a?', '/g/s/main?'))
  await page.waitForFunction(() => window.__quiver?.newest !== undefined && window.__quiver.G.ids.length > 0, null, { timeout: 15000 })
  // The first fit comes with the first draw, so the camera of the test comes after it.
  await sleep(200)
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
  await sleep(200)
  return { ctx, page }
}
const selOf = page => page.evaluate(() => window.__quiver.selection)
const none = { nodes: [], edges: [] }
const selIs = (page, want) => page.waitForFunction(w => JSON.stringify(window.__quiver.selection) === w, JSON.stringify(want), { timeout: 8000 })
// The tabs that earlier tests closed have rows too, with page 'away'. These tests read the open pages.
const openSelection = async path => (await run(`return yield cam.selection('${path}')`)).filter(r => r.page === 'open')
const serverSel = async () => (await openSelection('/g/s/main')).map(({ nodes, edges }) => ({ nodes, edges }))
const serverIs = (...want) => until(`the server has ${JSON.stringify(want)}`, async () => JSON.stringify(await serverSel()) === JSON.stringify(want))
// The event of a click replaces what the page shows, so a second click that comes before the event of the first can
// lose it (a known limit). The wait is the time of a human between two clicks.
const clickAt = async (page, x, y) => { await page.mouse.click(...at(x, y)); await sleep(150) }
async function shiftClick(page, x, y) { await page.keyboard.down('Shift'); await clickAt(page, x, y); await page.keyboard.up('Shift') }
const panelText = page => page.locator('#panel').innerText()

await test('a click selects a node or an edge: the hit areas, node over edge, and the server has the selection', async () => {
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

await test('Shift-click adds and removes, a click on nothing ends the selection, a drag pans and selects nothing', async () => {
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

await test('the panel shows the details of one item as text, a list for more, and Close ends the selection', async () => {
  const { ctx, page } = await openSel()
  assert.equal(await page.locator('#panel').isVisible(), false)
  // The sum of the alpha of the canvas of the names: less while the names of items that are not selected are dim.
  const ink = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
    const c = document.getElementById('text'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    let sum = 0; for (let i = 3; i < d.length; i += 4) sum += d[i]
    done(sum)
  }))))
  const bright = await ink()
  assert.ok(bright > 0, 'the view has names')
  await clickAt(page, -200, 0)
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
  const some = await ink()
  assert.ok(some < bright, `the names of the other items are dim: ${some} < ${bright}`)
  await run(`yield cam.select('/g/s/main', { nodes: ['a', 'b', 'c', 'd', 'e'] })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 5)
  const allNodes = await ink()
  assert.ok(allNodes > some, `a selected item keeps its name: ${allNodes} > ${some}`)
  await clickAt(page, 200, 300)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 0)
  const again = await ink()
  assert.ok(Math.abs(again - bright) < bright / 1000, `no selection: the names as before: ${again}, ${bright}`)
  await clickAt(page, -200, 0)
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
  const one = await panelText(page)
  for (const text of ['Person', 'age', '3', '<b>x</b>', 'EDGES', 'knows']) assert.ok(one.includes(text), `${text} in ${one}`)
  assert.equal(await page.locator('#panel b').count(), 0, 'a prop is text, not HTML')
  await shiftClick(page, 0, -200)
  // A node row is a dot and a title. An edge row, from top to bottom: its source, its direction and title, its target.
  assert.match(await panelText(page), /2 items\s*NODES 1\s*a\s*EDGES 1\s*Dee\s*\u2193\s*de\s*e/)
  const rows = await page.locator('#panel .row').evaluateAll(rs => rs.map(r => ({ item: r.dataset.item, dots: [...r.querySelectorAll('.dot')].map(d => d.style.background) })))
  assert.deepEqual(rows.map(r => [r.item, r.dots.length]), [['node a', 1], ['edge de', 2]])
  await page.locator('#panel .row').nth(1).click()
  // The rows of ENDS come with the details, and a row that was not drawn yet has no text.
  await page.waitForFunction(() => /ENDS\s*Dee\s*e/.test(document.getElementById('panel').innerText))
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: ['de'] }, 'a row keeps the selection')
  // A row of ENDS opens that node, and a row of its EDGES opens that edge. Neither selects the item, and BACK returns
  // one step each time.
  const opened = (title, section) => page.waitForFunction(([t, s]) => document.querySelector('#panel h1')?.textContent === t && document.getElementById('panel').innerText.includes(s), [title, section])
  await page.locator('#panel .row[data-item="node e"]').click()
  await opened('e', 'EDGES')
  await page.locator('#panel .row[data-item="edge de"]').click()
  await opened('Dee\u2193dee', 'ENDS')
  assert.deepEqual(await selOf(page), { nodes: ['a'], edges: ['de'] }, 'an item that a row of the details opens is not selected')
  await page.getByRole('button', { name: 'BACK' }).click()
  await opened('e', 'EDGES')
  await page.getByRole('button', { name: 'BACK' }).click()
  await opened('Dee\u2193dee', 'ENDS')
  await page.getByRole('button', { name: 'BACK' }).click()
  await page.waitForFunction(() => document.querySelector('#panel h1')?.textContent === '2 items')
  assert.equal(await page.getByRole('button', { name: 'BACK' }).count(), 0, 'the list has no BACK')
  await page.getByRole('button', { name: 'CLOSE' }).click()
  assert.equal(await page.locator('#panel').isVisible(), false)
  await serverIs(none)
  await closed(ctx)
})

await test('the agent sets the selection of each page, two tabs do not share one, a view change cuts it, and a reload keeps it', async () => {
  const { ctx, page } = await openSel()
  const two = await openSel()
  const all = { nodes: ['a', 'e'], edges: ['ab'] }, less = { nodes: ['a'], edges: ['ab'] }, b = { nodes: ['b'], edges: [] }
  await run(`yield cam.select('/g/s/main', { nodes: ['a', 'e'], edges: ['ab'] })`)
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

await test('a late POST is refused and the page shows what the server has, and Back to another graph shows the selection of that graph', async () => {
  await run(`yield* task('other', function* () { yield g.addGraph('/g/o'); yield g.addNodes('/g/o', [{ id: 'a' }, { id: 'z' }]); yield view.show('/g/o/main', ['a', 'z']) })`)
  const { ctx, page } = await openSel()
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
  await run(`yield cam.go('/g/s/main', '/g/o/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await selIs(page, none)
  await run(`yield cam.select('/g/o/main', { nodes: ['z'] })`)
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

await test('a phone: a tap selects, a long press adds and removes, and the panel is at the bottom with a limit', async () => {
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

await test('a drawn shape wins over a minimum area: a click inside a large disc takes it, not a point node near it', async () => {
  await run(`yield* task('hit', function* () {
    yield g.addGraph('/g/hit')
    yield g.addNodes('/g/hit', [{ id: 'disc' }, { id: 'point' }])
    yield view.show('/g/hit/main', [{ id: 'disc', radius: 60 }, 'point'])
    yield view.place('/g/hit/main', [['disc', 0, 0], ['point', 75, 0]])
  })`)
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/hit/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await clickAt(page, 55, 0)
  assert.deepEqual(await selOf(page), { nodes: ['disc'], edges: [] }, '5 px inside the disc and 20 px from the point')
  await clickAt(page, 65, 0)
  assert.deepEqual(await selOf(page), { nodes: ['point'], edges: [] }, 'outside the disc')
  await closed(ctx)
})

await test('each selected item has a row, and the list scrolls inside the panel; a short window has the panel at the bottom', async () => {
  const ids = Array.from({ length: 300 }, (_, i) => 'n' + String(i).padStart(3, '0'))
  await run(`yield* task('many', function* () {
    yield g.addGraph('/g/many')
    yield g.addNodes('/g/many', ${JSON.stringify(ids.map(id => ({ id })))})
    yield view.show('/g/many/main', ${JSON.stringify(ids)})
  })`)
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/many/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 300)
  await run(`yield cam.select('/g/many/main', { nodes: ${JSON.stringify(ids)} })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 300)
  assert.equal(await page.locator('#panel .row').count(), 300)
  assert.ok(await page.evaluate(() => { const p = document.getElementById('panel'), s = p.querySelector('.scroll'); return s.scrollHeight > s.clientHeight && p.scrollHeight === p.clientHeight && p.getBoundingClientRect().bottom < innerHeight }), 'the list scrolls, the panel does not')
  await page.locator('#panel .row').nth(299).click()
  await page.waitForFunction(() => document.querySelector('#panel h1').textContent === 'n299')
  // BACK returns the list to the place where the row was opened.
  await page.getByRole('button', { name: 'BACK' }).click()
  const listAt = () => page.evaluate(() => {
    const p = document.querySelector('#panel .scroll'), rows = [...p.querySelectorAll('.row')], top = p.getBoundingClientRect().top
    return { top: p.scrollTop, first: rows.findIndex(r => r.getBoundingClientRect().bottom > top) }
  })
  // The rows above come into view one time, as when a user scrolls there: a row that was drawn keeps its height, and a
  // row that was not has an estimate.
  for (let top = 500; top <= 3000; top += 500) { await page.evaluate(top => { document.querySelector('#panel .scroll').scrollTop = top }, top); await sleep(50) }
  await sleep(200)
  const before = await listAt()
  assert.equal(before.top, 3000)
  assert.ok(await page.getByRole('button', { name: 'CLOSE' }).isVisible() && await page.locator('#panel h1').isVisible(), 'the title and CLOSE stay while the list scrolls')
  assert.ok(await page.evaluate(() => { const b = document.querySelector('#panel h1').getBoundingClientRect(), p = document.getElementById('panel').getBoundingClientRect(); return b.top >= p.top && b.bottom <= p.bottom }), 'the title is inside the panel')
  // A selection event renders the list again: its scroll position stays.
  const scrollTop = () => page.evaluate(() => document.querySelector('#panel .scroll').scrollTop)
  await run(`yield cam.select('/g/many/main', { nodes: ${JSON.stringify(ids.slice(0, 299))} })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 299)
  assert.equal(await scrollTop(), 3000, 'the list keeps its place when the selection changes')
  await run(`yield cam.select('/g/many/main', { nodes: ${JSON.stringify(ids)} })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 300)
  assert.equal(await scrollTop(), 3000)
  await page.locator('#panel .row').nth(before.first + 3).click()
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
  await page.getByRole('button', { name: 'BACK' }).click()
  await sleep(200)
  assert.deepEqual(await listAt(), before)
  await page.locator('#panel .row').nth(299).click()
  await page.setViewportSize({ width: 667, height: 320 })
  await page.getByRole('button', { name: 'BACK' }).click()
  const box = await page.locator('#panel').boundingBox()
  assert.ok(box.x === 0 && box.width === 667 && Math.abs(box.y + box.height - 320) < 1 && box.height >= 100 && box.height <= 0.45 * 320 + 1, JSON.stringify(box))
  await closed(ctx)
})

await test('BACK returns to the place in a list of edges and in the edges of a node, and the panel leaves an item that the page no longer has', async () => {
  const ends = Array.from({ length: 100 }, (_, i) => 'n' + String(i).padStart(3, '0')), edges = ends.map(id => 'e' + id.slice(1))
  await run(`yield* task('hub', function* () {
    yield g.addGraph('/g/hub')
    yield g.addNodes('/g/hub', ${JSON.stringify(['h', ...ends].map(id => ({ id })))})
    yield g.addEdges('/g/hub', ${JSON.stringify(ends.map((id, i) => ({ id: edges[i], src: 'h', tgt: id, label: 'to' })))})
    yield view.show('/g/hub/main', ${JSON.stringify([{ id: 'h', color: '#ff0000' }, { id: 'n000', color: '#00ff00' }, ...ends.slice(1)])})
    yield g.addGraph('/g/hub2')
    yield g.addNodes('/g/hub2', [{ id: 'h' }, { id: 'x' }])
    yield view.show('/g/hub2/main', ['h', 'x'])
  })`)
  const { ctx, page } = await openSel()
  const title = text => page.waitForFunction(t => document.querySelector('#panel h1')?.textContent === t, text)
  const scroll = top => page.evaluate(top => { document.querySelector('#panel .scroll').scrollTop = top }, top)
  // The first row that shows, by its item: a scroll position alone does not say which row is there.
  const shows = () => page.evaluate(() => {
    const p = document.querySelector('#panel .scroll'), top = p.getBoundingClientRect().top
    return { top: p.scrollTop, first: [...p.querySelectorAll('.row')].find(r => r.getBoundingClientRect().bottom > top).dataset.item }
  })
  // The second graph has a selection with the same value as the first one will have.
  await run(`yield cam.go('/g/s/main', '/g/hub2/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await run(`yield cam.select('/g/hub2/main', { nodes: ['h'] })`)
  await title('h')
  await run(`yield cam.go('/g/hub2/main', '/g/hub/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 101)
  await run(`yield cam.select('/g/hub/main', { edges: ${JSON.stringify(edges)} })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 100)
  assert.deepEqual(await page.locator('#panel .row[data-item="edge e000"] .dot').evaluateAll(ds => ds.map(d => d.style.background)), ['rgb(255, 0, 0)', 'rgb(0, 255, 0)'], 'the dots of an edge row have the colors of its source and its target')
  assert.ok(await page.evaluate(() => { const s = document.querySelector('#panel .scroll'); return s.scrollWidth <= s.clientWidth }), 'a row is not wider than the list')
  // The rows above come into view one time, as when a user scrolls there.
  for (let top = 500; top <= 3000; top += 500) { await scroll(top); await sleep(50) }
  const inList = await shows()
  assert.equal(inList.top, 3000)
  await page.locator(`#panel .row[data-item="${inList.first}"] + .row`).click()
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('ENDS'))
  await page.getByRole('button', { name: 'BACK' }).click()
  await sleep(200)
  assert.deepEqual(await shows(), inList, 'BACK shows the same rows of a list of edges')
  await run(`yield cam.select('/g/hub/main', { edges: ${JSON.stringify(edges.slice(0, 99))} })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 99)
  await sleep(200)
  assert.deepEqual(await shows(), inList, 'a list of edges keeps its rows when the selection changes below them')
  // The details of a node load again at BACK: its edges come back at the place that they had.
  await run(`yield cam.select('/g/hub/main', { nodes: ['h'] })`)
  await page.waitForFunction(() => document.querySelectorAll('#panel .row').length === 100)
  for (let top = 500; top <= 1500; top += 500) { await scroll(top); await sleep(50) }
  const inNode = await shows()
  assert.equal(inNode.top, 1500)
  await page.locator(`#panel .row[data-item="${inNode.first}"] + .row`).click()
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('ENDS'))
  await page.getByRole('button', { name: 'BACK' }).click()
  await page.waitForFunction(() => document.querySelectorAll('#panel .row').length === 100)
  await sleep(200)
  assert.deepEqual(await shows(), inNode, 'BACK shows the same edges of a node')
  // An open item that is not selected: another graph with an equal selection does not show it.
  await scroll(0)
  await page.locator('#panel .row[data-item="edge e000"]').click()
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('ENDS'))
  await page.locator('#panel .row[data-item="node n000"]').click()
  await title('n000')
  await run(`yield cam.go('/g/hub/main', '/g/hub2/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await title('h')
  assert.equal(await page.getByRole('button', { name: 'BACK' }).count(), 0, 'the items that were open in another graph are gone')
  // And a view that drops the open item does not show it: the panel returns to the last item that the view has.
  await run(`yield cam.go('/g/hub2/main', '/g/hub/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 101)
  await page.locator('#panel .row[data-item="edge e001"]').click()
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('ENDS'))
  await page.locator('#panel .row[data-item="node n001"]').click()
  await title('n001')
  await run(`yield* task('drop', function* () { yield view.remove('/g/hub/main', ['n001']) })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 100)
  await title('h')
  assert.equal(await page.getByRole('button', { name: 'BACK' }).count(), 0)
  assert.ok(!(await panelText(page)).includes('did not load'))
  assert.deepEqual(await selOf(page), { nodes: ['h'], edges: [] })
  await closed(ctx)
})

await test('a long title scrolls with the details of its item, and CLOSE stays', async () => {
  await run(`yield* task('long', function* () {
    // A title has at most 1,024 characters.
    yield g.addGraph('/g/long')
    yield g.addNodes('/g/long', [{ id: 'n', props: { last: 'the end' } }, { id: 'm' }])
    yield view.show('/g/long/main', [{ id: 'n', title: ${JSON.stringify('word '.repeat(200))} }, 'm'])
    yield view.place('/g/long/main', [['n', 0, 0], ['m', 300, 0]])
  })`)
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/long/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await run(`yield cam.select('/g/long/main', { nodes: ['n'] })`)
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('the end'))
  const inPanel = sel => page.evaluate(sel => {
    const p = document.getElementById('panel').getBoundingClientRect(), list = [...document.querySelectorAll(sel)], b = list.at(-1).getBoundingClientRect()
    return b.height > 0 && b.top >= p.top && b.bottom <= p.bottom
  }, sel)
  assert.equal(await inPanel('#panel dd'), false, 'the title is longer than the panel')
  const mini = () => page.evaluate(() => { const m = document.querySelector('#panel .mini'); return { shows: m.getBoundingClientRect().width > 0, cut: m.scrollWidth > m.clientWidth, lines: Math.round(m.getBoundingClientRect().height / (1.35 * parseFloat(getComputedStyle(m).fontSize))), text: m.textContent.slice(0, 9) } })
  assert.equal((await mini()).shows, false, 'at the top the full title shows, and the short one does not')
  await page.evaluate(() => { const s = document.querySelector('#panel .scroll'); s.scrollTop = s.scrollHeight })
  // The small line comes when the first line of the full title is gone, not before.
  const edge = await page.evaluate(() => { const s = document.querySelector('#panel .scroll'), h = s.querySelector('h1'); return h.offsetTop - s.offsetTop + parseFloat(getComputedStyle(h).lineHeight) })
  assert.ok(edge > 20 && edge < 80, String(edge))
  for (const [at, shows] of [[edge - 2, false], [edge, true]]) {
    await page.evaluate(at => { document.querySelector('#panel .scroll').scrollTop = at }, at)
    await page.waitForFunction(shows => document.getElementById('panel').classList.contains('past') === shows, shows)
  }
  await page.evaluate(() => { const s = document.querySelector('#panel .scroll'); s.scrollTop = s.scrollHeight })
  assert.deepEqual(await mini(), { shows: true, cut: true, lines: 1, text: 'word word' }, 'when the start of the full title is gone, one cut line of it shows beside CLOSE')
  assert.equal(await inPanel('#panel dd'), true, 'the last property comes into the panel')
  assert.equal(await inPanel('#panel .top button'), true, 'CLOSE stays in the panel')
  const top = await page.evaluate(() => document.querySelector('#panel .scroll').scrollTop)
  assert.ok(top > 0)
  const view = await page.evaluate(() => window.__quiver.place.view)
  // The bar at the top left has the id of the view, so its text changes one time. The load bar (#load) shows the move.
  await page.evaluate(() => {
    window.changes = { panel: 0, hint: 0, warn: 0, hud: 0 }
    window.watch = Object.keys(window.changes).map(id => { const o = new MutationObserver(list => { window.changes[id] += list.length }); o.observe(document.getElementById(id), { childList: true, subtree: true, attributes: true, characterData: true }); return o })
  })
  await run(`yield* task('move', function* () { yield view.place('/g/long/main', [['m', 310, 0]]) })`)
  await page.waitForFunction(v => window.__quiver.place.view !== v && window.__quiver.G.ids.length === 2, view)
  await sleep(500)
  assert.equal(await page.evaluate(() => document.querySelector('#panel .scroll').scrollTop), top, 'the item keeps its scroll position when the page moves to a new view')
  assert.deepEqual(await page.evaluate(() => { window.watch.forEach(o => o.disconnect()); return window.changes }), { panel: 0, hint: 0, warn: 0, hud: 1 }, 'a move to another view changes no HTML but the id of the view in the bar')
  // Another graph has a node with the same id. Its details are slow: the panel must not show the details of the first graph.
  await run(`yield* task('long2', function* () {
    yield g.addGraph('/g/long2')
    yield g.addNodes('/g/long2', [{ id: 'n', props: { other: 'elsewhere' } }])
    yield view.show('/g/long2/main', ['n'])
    yield view.place('/g/long2/main', [['n', 0, 0]])
  })`)
  await page.route('**/g/long2/**/node?*', async r => { await sleep(1500); await r.continue() })
  await run(`yield cam.go('/g/long/main', '/g/long2/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 1)
  await run(`yield cam.select('/g/long2/main', { nodes: ['n'] })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 1)
  await sleep(300)
  assert.equal((await panelText(page)).includes('the end'), false, 'no details of the same id in another graph')
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('elsewhere'))
  await page.unroute('**/g/long2/**/node?*')
  // Two selections whose rows look the same: a row opens the item of the selection that shows.
  await run(`yield* task('same', function* () {
    yield g.addGraph('/g/same')
    yield g.addNodes('/g/same', ['a', 'b', 'c', 'd'].map(id => ({ id, props: { which: 'is ' + id } })))
    yield view.show('/g/same/main', ['a', 'b', 'c', 'd'].map(id => ({ id, title: 'same' })))
    yield view.place('/g/same/main', [['a', 0, 0], ['b', 100, 0], ['c', 200, 0], ['d', 300, 0]])
  })`)
  await run(`yield cam.go('/g/long2/main', '/g/same/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 4)
  for (const [ids, first] of [[['a', 'b'], 'is a'], [['c', 'd'], 'is c']]) {
    await run(`yield cam.select('/g/same/main', { nodes: ${JSON.stringify(ids)} })`)
    await page.waitForFunction(ids => JSON.stringify(window.__quiver.selection.nodes) === JSON.stringify(ids), ids)
    await page.locator('#panel .row').first().click()
    await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
    assert.ok((await page.locator('#panel').innerText()).includes(first), `the first row of ${ids} opens ${first}`)
    await page.getByRole('button', { name: 'BACK' }).click()
  }
  await closed(ctx)
})

await test('a large disc takes a click in its whole size, a snapshot has no selection, the panel stays above the minimap, and a failed read says so and is read again', async () => {
  await run(`yield* task('big', function* () {
    yield g.addGraph('/g/big')
    yield g.addNodes('/g/big', [{ id: 'n', props: Object.fromEntries(Array.from({ length: 60 }, (_, i) => ['p' + i, i])) }, { id: 'm' }])
    yield view.show('/g/big/main', [{ id: 'n', radius: 60 }, 'm'])
    yield view.place('/g/big/main', [['n', 0, 0], ['m', 300, 0]])
  })`)
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/big/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await page.route('**/node?*', r => r.abort())
  await clickAt(page, 58, 0)
  assert.deepEqual(await selOf(page), { nodes: ['n'], edges: [] }, '58 px from the center of a disc of radius 60')
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('The details did not load.'))
  assert.equal((await panelText(page)).includes('PROPERTIES'), false)
  await clickAt(page, 0, -64)
  assert.deepEqual(await selOf(page), none, '4 px outside the disc')
  await page.unroute('**/node?*')
  const shot = async () => fs.readFileSync((await run(`return yield cam.snapshot('/g/big/main', { box: { x: 0, y: 0, width: 400, height: 300 }, px: 400 })`)).path)
  const plain = await shot()
  await clickAt(page, 0, 0)
  await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
  assert.ok((await shot()).equals(plain), 'the picture of the agent is the same with a selection')
  const panel = await page.locator('#panel').boundingBox(), mini = await page.locator('#mini').boundingBox()
  assert.ok(panel.y + panel.height <= mini.y, `a long panel ends above the minimap: ${JSON.stringify({ panel, mini })}`)
  await closed(ctx)
})

await test('while the drawing is not the view of the URL, a click and a long press do nothing and no hand cursor shows', async () => {
  await run(`yield* task('twin', function* () {
    yield g.addGraph('/g/twin')
    yield g.addNodes('/g/twin', [{ id: 'a' }, { id: 'b' }])
    yield view.show('/g/twin/main', ['a', 'b'])
    yield view.show('/g/s/other', ['a', 'b'])
  })`)
  for (const to of ['/g/twin/main', '/g/s/other']) {
    const { ctx, page } = await openSel({ hasTouch: true })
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
    await run(`yield cam.go('/g/s/main', '${to}')`)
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

await test('a POST of a selection that fails: the page shows again the last value that the server sent', async () => {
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
async function openHidden() {
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/hidden/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 6 && !window.__quiver.loading)
  await sleep(200)
  return { ctx, page }
}
const onlyEdges = (...edges) => ({ nodes: [], edges })
const hiddenIs = want => until(`the server has ${JSON.stringify(want)}`, async () => JSON.stringify((await openSelection('/g/hidden/main')).map(({ nodes, edges }) => ({ nodes, edges }))) === JSON.stringify([want]))

await test('a hidden edge takes no click: its line, off the mark, gives the node near it', async () => {
  const { ctx, page } = await openHidden()
  await clickAt(page, 12, 150)
  assert.deepEqual(await selOf(page), { nodes: ['e1'], edges: [] })
  await closed(ctx)
})

await test('a click on a mark selects all its hidden edges, and a node wins on its disc and between minimum areas', async () => {
  const { ctx, page } = await openHidden()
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
  await run(`yield cam.select('/g/hidden/main', { edges: ['h'] })`)
  await selIs(page, onlyEdges('h'))
  await shiftClick(page, 14, 0)
  await hiddenIs(onlyEdges('back', 'h'))
  await closed(ctx)
})

await test('a selected edge or its mark keeps its own color at full strength inside a band, and the rest is dim', async () => {
  const { ctx, page } = await openHidden()
  const pixel = async (x, y) => (await page.evaluate(([x, y]) => window.__quiver.pixel(x, y), [x, y])).slice(0, 3)
  const near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 8)
  const own = (await page.evaluate(() => window.__quiver.G.colors[0])).slice(0, 3)
  const isOwn = async (x, y) => near(await pixel(x, y), own), isBand = async (x, y) => near(await pixel(x, y), [0x84, 0xb9, 0xcb])
  const other = at(33, -153), disc = at(0, 150), background = [0x0e, 0x0f, 0x12]
  const before = { other: await pixel(...other), disc: await pixel(...disc) }
  const dim = c => c.map((v, i) => background[i] + 0.4 * (v - background[i]))
  assert.equal(near(dim(before.disc), before.disc), false, 'a dim disc differs from a disc')
  assert.equal(await isBand(...at(19, 0)), false)
  await run(`yield cam.select('/g/hidden/main', { edges: ['h'] })`)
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
  await run(`yield cam.select('/g/hidden/main', {})`)
  await selIs(page, none)
  assert.deepEqual({ other: await pixel(...other), disc: await pixel(...disc) }, before, 'with no selection, nothing is dim')
  await closed(ctx)
})

await test('a page whose view did not load takes no click and no long press and shows no hand cursor', async () => {
  await run(`yield* task('unread', function* () {
    yield g.addGraph('/g/unread')
    yield g.addNodes('/g/unread', [{ id: 'a' }, { id: 'b' }])
    yield view.show('/g/unread/main', ['a', 'b'])
    yield view.place('/g/unread/main', [['a', -200, 0], ['b', 200, 0]])
  })`)
  const server = async () => (await openSelection('/g/unread/main')).map(({ nodes, edges }) => ({ nodes, edges }))
  const { ctx, page } = await openSel({ hasTouch: true })
  const cdp = await ctx.newCDPSession(page)
  await run(`yield cam.go('/g/s/main', '/g/unread/main')`)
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

await test('a mark inside the discs of its nodes takes no click at any zoom, and cam.select selects its edge', async () => {
  // Discs of radius 10 with centers 16 px apart: they overlap, and at zoom 1 the tick at x = 8 is inside them.
  await run(`yield* task('inside', function* () {
    yield g.addGraph('/g/inside')
    yield g.addNodes('/g/inside', [{ id: 'i1' }, { id: 'i2' }])
    yield g.addEdges('/g/inside', [{ id: 'i', src: 'i1', tgt: 'i2' }])
    yield view.show('/g/inside/main', ['i1', 'i2'].map(id => ({ id, radius: 10, title: '' })))
    yield view.place('/g/inside/main', [['i1', 0, 0], ['i2', 16, 0]])
  })`)
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/inside/main')`)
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
  await run(`yield cam.select('/g/inside/main', { edges: ['i'] })`)
  await selIs(page, { nodes: [], edges: ['i'] })
  await closed(ctx)
})

await test('the drawn shape of a node is that of the shader: a disc is 1 px or more, and a small point is a square', async () => {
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
  const { ctx, page } = await openSel()
  await run(`yield cam.go('/g/s/main', '/g/tiny/main')`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 6 && !window.__quiver.loading)
  await sleep(200)
  await clickAt(page, 0, 0)
  assert.deepEqual(await selOf(page), { nodes: ['disc'], edges: [] }, 'inside the drawn disc, on the line of uw')
  await clickAt(page, 200, 100)
  assert.deepEqual(await selOf(page), { nodes: ['p'], edges: [] }, 'inside the drawn square, on the line of xy')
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
