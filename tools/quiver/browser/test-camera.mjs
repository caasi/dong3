// Browser tests of the quiver page: the flies of the camera, and the viewport that the page gives to the server.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { end, sleep, until } from '../harness.mjs'
import { closed } from './harness.mjs'
import { nav, segIs } from './nav.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let DATA, run, newPage, A, B, url, open, refresh, withRef
before(async () => {
  ;({ DATA, run, newPage, A, B, url, open, refresh, withRef } = await nav())
  await run(`yield* task('wide', function* () {
    yield* view.show('/g/g/wide', [{ id: 'n1', radius: 3 }, 'n2', 'n3'])
    yield* view.place('/g/g/wide', [['n1', -200, -50], ['n2', 200, 0], ['n3', 0, 80]])
  })`)
})
after(end)

// The camera of each frame, for the order of the flies: the page keeps no record of it.
const track = page => page.evaluate(() => { window.__track = []; const f = () => { window.__track.push([window.__quiver.cam.x, window.__quiver.cam.y]); requestAnimationFrame(f) }; requestAnimationFrame(f) })
const near = (p, x, y) => Math.abs(p[0] - x) < 1 && Math.abs(p[1] - y) < 1
test('the flies of one run play one after another, each in its ms, so the camera tells the story', async () => {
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

const camOf = page => page.evaluate(() => ({ ...window.__quiver.cam }))
const camIs = (page, c) => page.waitForFunction(w => { const c = window.__quiver.cam; return Math.abs(c.x - w.x) < 1e-6 && Math.abs(c.y - w.y) < 1e-6 && Math.abs(c.k / w.k - 1) < 1e-6 }, c, { timeout: 8000 })
test('a fly to a box: each page fits the box in its own window, with no margin', async () => {
  const desk = await open(), phone = await open()
  await desk.page.setViewportSize({ width: 1000, height: 600 })
  await phone.page.setViewportSize({ width: 390, height: 844 })
  assert.deepEqual(await run(`return yield cam.fly('/g/g/a', { box: { x0: -50, y0: -30, x1: 150, y1: 70 }, ms: 200 })`), { pages: 2 })
  await camIs(desk.page, { x: 50, y: 20, k: 5 })
  await camIs(phone.page, { x: 50, y: 20, k: 1.95 })
  await until('the viewport after the fly', async () => { const v = await run(`return yield cam.viewport('/g/g/a')`); return v.tag === 'some' && v.value.x === 50 && [5, 1.95].some(k => Math.abs(v.value.zoom - k) < 1e-9) })
  await run(`yield cam.fly('/g/g/a', { box: { x0: 5, y0: 0, x1: 5, y1: 0 }, ms: 0 })`)
  await camIs(desk.page, { x: 5, y: 0, k: 30 })
  await camIs(phone.page, { x: 5, y: 0, k: 19.5 })
  await closed(desk.ctx); await closed(phone.ctx)
})

test('a fly to the box of view.bounds, made larger by 1 / 0.9, gives the camera of the Home key', async () => {
  const { ctx, page } = await open(withRef('wide'))
  await page.setViewportSize({ width: 900, height: 700 })
  await page.keyboard.press('Home')
  const home = await camOf(page)
  assert.ok(Math.abs(home.x + 1.5) < 1e-4 && Math.abs(home.y - 13.5) < 1e-4 && Math.abs(home.k - 0.9 * 900 / 403) < 1e-4, JSON.stringify(home))
  await run(`yield cam.fly('/g/g/wide', { x: 999, y: 999, zoom: 3, ms: 0 })`)
  await camIs(page, { x: 999, y: 999, k: 3 })
  const box = await run(`const b = (yield view.bounds('/g/g/wide')).value, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, w = (b.x1 - b.x0) / 0.9, h = (b.y1 - b.y0) / 0.9
    const box = { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 }
    yield cam.fly('/g/g/wide', { box, ms: 300 })
    return b`)
  assert.deepEqual(box, { x0: -203, y0: -53, x1: 200, y1: 80 }, 'view.bounds: the bounds of the page')
  await camIs(page, home)
  await closed(ctx)
})

test('a fly to a box in a hidden tab jumps to the camera that fits the box', async () => {
  const { ctx, page } = await open()
  await page.setViewportSize({ width: 800, height: 600 })
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await run(`yield cam.fly('/g/g/a', { x: 999, y: 999, zoom: 3 }); yield cam.fly('/g/g/a', { box: { x0: 0, y0: 0, x1: 400, y1: 100 }, ms: 5000 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 200) < 1e-6 && Math.abs(c.y - 50) < 1e-6 && Math.abs(c.k - 2) < 1e-6 }, null, { timeout: 1500, polling: 100 })
  await closed(ctx)
})

test('a zoom of the human stops the flies that wait', async () => {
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

test('a human act while a node fly waits for its load: a later fly plays at once, not after the old load', async () => {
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

test('in a hidden tab a fly jumps to its target: no backlog of flies plays when the tab shows again', async () => {
  const { ctx, page } = await open()
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }))
  await run(`yield cam.fly('/g/g/a', { x: 100, y: 0, ms: 5000, zoom: 2 }); yield cam.fly('/g/g/a', { x: -100, y: 7, ms: 5000, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x + 100) < 1e-6 && Math.abs(c.y - 7) < 1e-6 }, null, { timeout: 1500 })
  await closed(ctx)
})

test('in a hidden tab the page keeps only the newest fly: a node fly that waits for its load does not hold a later fly', async () => {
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

test('when the tab hides and the newest fly cannot play, the fly that plays still ends at its target', async () => {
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

test('a fly that plays when the tab hides jumps to its target, and the flies after it jump too', async () => {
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

test('the viewport of the page is stored on its stream: cam.viewport reads it at its place', async () => {
  const { ctx, page } = await open()
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a')`)).tag === 'some')
  const vp = (await run(`return yield cam.viewport('/g/g/a')`)).value
  const cam = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([vp.x, vp.y, vp.zoom], [cam.x, cam.y, cam.k])
  await closed(ctx)
})

test('a viewport POST that is in flight when an at moves the page is sent again to the new place', async () => {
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
  // The server has the viewport before the page has the answer of the POST.
  await until('the answer of the second POST', () => posts.length >= 2)
  assert.deepEqual(posts, [409, 204], 'the refused POST is sent again')
  await closed(ctx)
})

test('a refused viewport POST that comes back after a newer one does not replace it', async () => {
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
test('a stream that opens again at a new place gets the viewport of the page', async () => {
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

test('a coordinate fly that comes before the first draw plays after it: the first fit does not replace it', async () => {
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
