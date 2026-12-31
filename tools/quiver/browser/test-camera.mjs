// Browser tests of the quiver page: the flies of the camera, and the viewport that the page gives to the server.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { end, sleep, until } from '../harness.mjs'
import { closed, sessionOf } from './harness.mjs'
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
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await track(page)
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 100, y: 0, ms: 300, zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: -100, y: 0, ms: 300, zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: 0, y: 50, ms: 0, zoom: 2 })`)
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
  const sessions = [await sessionOf(desk.page), await sessionOf(phone.page)]
  const flyEach = target => run(`const got = []; for (const session of ${JSON.stringify(sessions)}) got.push(yield cam.fly('/g/g/a', { session, ...${JSON.stringify(target)} })); return got`)
  assert.deepEqual(await flyEach({ box: { x0: -50, y0: -30, x1: 150, y1: 70 }, ms: 200 }), [{ pages: 1 }, { pages: 1 }])
  await camIs(desk.page, { x: 50, y: 20, k: 5 })
  await camIs(phone.page, { x: 50, y: 20, k: 1.95 })
  for (const [i, k] of [5, 1.95].entries()) await until('the viewport after the fly', async () => { const v = await run(`return yield cam.viewport('/g/g/a', { session: '${sessions[i]}' })`); return v.tag === 'some' && v.value.x === 50 && Math.abs(v.value.zoom - k) < 1e-9 })
  await flyEach({ box: { x0: 5, y0: 0, x1: 5, y1: 0 }, ms: 0 })
  await camIs(desk.page, { x: 5, y: 0, k: 30 })
  await camIs(phone.page, { x: 5, y: 0, k: 19.5 })
  await closed(desk.ctx); await closed(phone.ctx)
})

test('a fly to the box of view.bounds, made larger by 1 / 0.9, gives the camera of the Home key', async () => {
  const { ctx, page } = await open(withRef('wide')), session = await sessionOf(page)
  await page.setViewportSize({ width: 900, height: 700 })
  await page.keyboard.press('Home')
  const home = await camOf(page)
  // n1 has a radius of 3: the bounds hold its disc, and the box of the centers does not.
  assert.deepEqual(await page.evaluate(() => { const { bounds, centers } = window.__quiver.G; return [[...bounds], [...centers]] }), [[-203, -53, 200, 80], [-200, -50, 200, 80]])
  assert.ok(Math.abs(home.x + 1.5) < 1e-4 && Math.abs(home.y - 13.5) < 1e-4 && Math.abs(home.k - 0.9 * 900 / 403) < 1e-4, JSON.stringify(home))
  await run(`yield cam.fly('/g/g/wide', { session: '${session}', x: 999, y: 999, zoom: 3, ms: 0 })`)
  await camIs(page, { x: 999, y: 999, k: 3 })
  const box = await run(`const b = (yield view.bounds('/g/g/wide')).value, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, w = (b.x1 - b.x0) / 0.9, h = (b.y1 - b.y0) / 0.9
    const box = { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 }
    yield cam.fly('/g/g/wide', { session: '${session}', box, ms: 300 })
    return b`)
  assert.deepEqual(box, { x0: -203, y0: -53, x1: 200, y1: 80 }, 'view.bounds: the bounds of the page')
  await camIs(page, home)
  await closed(ctx)
})

test('a fly to a box in a hidden tab jumps to the camera that fits the box', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.setViewportSize({ width: 800, height: 600 })
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 999, y: 999, zoom: 3 }); yield cam.fly('/g/g/a', { session: '${session}', box: { x0: 0, y0: 0, x1: 400, y1: 100 }, ms: 5000 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 200) < 1e-6 && Math.abs(c.y - 50) < 1e-6 && Math.abs(c.k - 2) < 1e-6 }, null, { timeout: 1500, polling: 100 })
  await closed(ctx)
})

test('a zoom of the human stops the flies that wait', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 300, y: 0, ms: 1500, zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: -300, y: 0, ms: 100, zoom: 2 })`)
  await sleep(400)
  await page.mouse.move(200, 200)
  await page.mouse.wheel(0, -100)
  await sleep(2000)
  const c = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.ok(Math.abs(c.x - 300) > 1 && Math.abs(c.x + 300) > 1, `the camera stopped where the human took it: ${c.x}`)
  await closed(ctx)
})

test('a human act while a node fly waits for its load: a later fly plays at once, not after the old load', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 4000))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}', { session: '${session}' }); yield cam.fly('/g/g/a', { session: '${session}', node: 'n4', zoom: 2 })`)
  await sleep(300)
  await page.mouse.move(200, 200)
  await page.mouse.wheel(0, -100)
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 999, y: 999, ms: 0, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }, null, { timeout: 1500 })
  await page.unroute(slow)
  await closed(ctx)
})

test('in a hidden tab a fly jumps to its target: no backlog of flies plays when the tab shows again', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }))
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 100, y: 0, ms: 5000, zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: -100, y: 7, ms: 5000, zoom: 2 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x + 100) < 1e-6 && Math.abs(c.y - 7) < 1e-6 }, null, { timeout: 1500 })
  await closed(ctx)
})

test('in a hidden tab the page keeps only the newest fly: a node fly that waits for its load does not hold a later fly', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }))
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 3000))
  await run(`yield cam.go('/g/g/a', '/g/g/a/:${B}', { session: '${session}' }); yield cam.fly('/g/g/a', { session: '${session}', node: 'n4', zoom: 2 }); yield cam.fly('/g/g/a', { session: '${session}', x: 999, y: 999, ms: 5000, zoom: 2 })`)
  const at999 = () => { const c = window.__quiver.cam; return Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 }
  await page.waitForFunction(at999, null, { timeout: 1000 })
  await sleep(3500)  // the load ends: the node fly is gone, so the camera stays
  assert.ok(await page.evaluate(at999), 'the camera stays at the target of the newest fly')
  await page.unroute(slow)
  await closed(ctx)
})

test('when the tab hides and the newest fly cannot play, the fly that plays still ends at its target', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 1500))
  // The coordinate fly plays; the node fly for B waits for its load, and the page goes on to A, so the node fly cannot play.
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 100, y: 0, zoom: 3, ms: 5000 }); yield cam.go('/g/g/a', '/g/g/a/:${B}', { session: '${session}' }); yield cam.fly('/g/g/a', { session: '${session}', node: 'n4', zoom: 10 }); yield cam.go('/g/g/a', '/g/g/a/:${A}', { session: '${session}' })`)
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
  const { ctx, page } = await open(), session = await sessionOf(page)
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 100, y: 0, ms: 5000, zoom: 2 })`)
  await sleep(300)
  // A real background tab runs no animation frame: hold them, then hide the tab.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: -100, y: 7, ms: 5000, zoom: 2 })`)
  // The default polling of waitForFunction is by animation frame, which the test holds.
  await page.waitForFunction(() => { const c = window.__quiver.cam; return Math.abs(c.x + 100) < 1e-6 && Math.abs(c.y - 7) < 1e-6 }, null, { timeout: 1500, polling: 100 })
  await closed(ctx)
})

test('the viewport of the page is stored on its stream: cam.viewport reads it at its place', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).tag === 'some')
  const vp = (await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).value
  const cam = await page.evaluate(() => ({ ...window.__quiver.cam }))
  assert.deepEqual([vp.x, vp.y, vp.zoom], [cam.x, cam.y, cam.k])
  await closed(ctx)
})

test('a viewport POST that is in flight when an at moves the page is sent again to the new place', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).tag === 'some')
  const posts = []
  page.on('response', r => { if (r.url().includes('/viewport')) posts.push(r.status()) })
  await page.route(u => u.pathname.endsWith('/viewport'), r => setTimeout(() => r.continue().catch(() => {}), 1000))
  await page.setViewportSize({ width: 900, height: 700 })
  await sleep(500)  // the timer of 300 ms has fired: the POST is in flight
  const moved = await refresh('a')
  await segIs(page, `a/:${moved}`)
  const k = await page.evaluate(() => window.__quiver.cam.k)
  await until('the new viewport at the new place', async () => {
    const vp = await run(`return yield cam.viewport('/g/g/a/:${moved}', { session: '${session}' })`)
    return vp.tag === 'some' && Math.abs(vp.value.width - 900 / k) < 1e-6
  })
  // The server has the viewport before the page has the answer of the POST.
  await until('the answer of the second POST', () => posts.length >= 2)
  assert.deepEqual(posts, [409, 204], 'the refused POST is sent again')
  await closed(ctx)
})

test('a refused viewport POST that comes back after a newer one does not replace it', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).tag === 'some')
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
  assert.equal((await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).value.x, x, 'the server has the camera of the page')
  await closed(ctx)
})

// The daemon stops while the page is open, and the name moves: the browser opens the stream again with its Last-Event-ID, and the
// first at moves the page. The viewport must reach the stream at the new place.
test('a stream that opens again at a new place gets the viewport of the page', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await until('the viewport', async () => (await run(`return yield cam.viewport('/g/g/a', { session: '${session}' })`)).tag === 'some')
  const daemon = execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n').find(l => l.includes(`${DATA}/daemon/daemon-v`))
  process.kill(Number(daemon.trim().split(/\s+/)[0]), 'SIGKILL')
  await sleep(300)
  const moved = await refresh('a')
  await segIs(page, `a/:${moved}`)
  // A 409 can come on the way, when the stream opens before the move: the page then sends its camera again (b31ca62).
  const x = await page.evaluate(() => window.__quiver.cam.x)
  await until('the camera of the page at the new place', async () => (await run(`return yield cam.viewport('/g/g/a/:${moved}', { session: '${session}' })`)).value?.x === x)
  await closed(ctx)
})

test('a coordinate fly that comes before the first draw plays after it: the first fit does not replace it', async () => {
  const { ctx, page } = await newPage()
  const slow = u => u.pathname.endsWith('/data')
  await page.route(slow, r => setTimeout(() => r.continue().catch(() => {}), 2000))
  await page.goto(url)
  await page.waitForFunction(() => ['view', 'dropped'].includes(window.__quiver?.head.head), null, { timeout: 8000 })
  assert.equal(await page.evaluate(() => window.__quiver.G.ids.length), 0, 'the fly comes before the first draw')
  await run(`yield cam.fly('/g/g/a', { session: '${await sessionOf(page)}', x: 999, y: 999, zoom: 3, ms: 300 })`)
  await page.waitForFunction(() => { const c = window.__quiver.cam; return window.__quiver.G.ids.length > 0 && Math.abs(c.x - 999) < 1e-6 && Math.abs(c.y - 999) < 1e-6 && Math.abs(c.k - 3) < 1e-6 }, null, { timeout: 6000 })
  await page.unroute(slow)
  await closed(ctx)
})

// Playwright sends one keydown for keyboard.down, with no repeat, so a pan that moves only at a
// keydown event does not go on while the key is down.
const settle = async (page, zoom = 2) => {
  await page.waitForFunction(() => window.__quiver?.G?.ids?.length > 0, null, { timeout: 8000 })
  await run(`yield cam.fly('/g/g/a', { session: '${await sessionOf(page)}', x: 0, y: 0, zoom: ${zoom}, ms: 0 })`)
  await camIs(page, { x: 0, y: 0, k: zoom })
}
test('an arrow key that stays down moves the camera in each frame, at a constant speed, until the key comes up', async () => {
  const { ctx, page } = await open()
  await settle(page)
  const { PAN_PX_PER_S } = await page.evaluate(() => ({ PAN_PX_PER_S: window.__quiver.PAN_PX_PER_S }))
  await track(page)
  const t0 = await page.evaluate(() => performance.now())
  await page.keyboard.down('ArrowRight')
  await sleep(400)
  // The frames while the key is down: its keyup can move the camera back.
  const xs = (await page.evaluate(() => window.__track)).map(p => p[0])
  await page.keyboard.up('ArrowRight')
  const t1 = await page.evaluate(() => performance.now()), end = await camOf(page)
  const steps = xs.slice(1).map((x, i) => x - xs[i]).filter(d => d !== 0)
  assert.ok(steps.length >= 8 && steps.every(d => d > 0), `the camera moved right in ${steps.length} frames: ${steps.map(d => d.toFixed(1))}`)
  const px = end.x * end.k
  assert.ok(px > PAN_PX_PER_S * 0.35 && px <= PAN_PX_PER_S * (t1 - t0) / 1000 + 1e-6, `${px} px in at most ${t1 - t0} ms at ${PAN_PX_PER_S} px/s`)
  assert.equal(end.y, 0)
  await sleep(100)
  assert.deepEqual(await camOf(page), end, 'the camera is at rest after the key came up')
  await closed(ctx)
})
test('a short press of each arrow key moves the camera in the direction of the key', async () => {
  const { ctx, page } = await open()
  await settle(page)
  for (const [key, axis, sign] of [['ArrowLeft', 'x', -1], ['ArrowRight', 'x', 1], ['ArrowUp', 'y', 1], ['ArrowDown', 'y', -1]]) {
    const from = await camOf(page)
    await page.keyboard.press(key, { delay: 60 })
    const to = await camOf(page), other = axis === 'x' ? 'y' : 'x'
    assert.ok((to[axis] - from[axis]) * sign > 0 && to[other] === from[other], `${key}: ${JSON.stringify(from)} to ${JSON.stringify(to)}`)
  }
  await closed(ctx)
})
test('two opposite arrow keys hold the camera, and two keys of two axes move it on a diagonal', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await page.keyboard.down('ArrowLeft'); await page.keyboard.down('ArrowRight')
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  const mid = await camOf(page)
  await sleep(200)
  const held = await camOf(page)
  assert.ok(Math.abs(held.x - mid.x) < 1e-6 && held.y === 0, `${JSON.stringify(mid)} to ${JSON.stringify(held)}`)
  await page.keyboard.up('ArrowLeft'); await page.keyboard.up('ArrowRight')
  const from = await camOf(page)
  await page.keyboard.down('ArrowRight'); await page.keyboard.down('ArrowUp')
  await sleep(200)
  await page.keyboard.up('ArrowRight'); await page.keyboard.up('ArrowUp')
  const to = await camOf(page)
  assert.ok(to.x - from.x > 20 && to.y - from.y > 20, `${JSON.stringify(from)} to ${JSON.stringify(to)}`)
  await closed(ctx)
})
test('an arrow key whose keyup the page does not get (the window lost the focus) does not move the camera forever', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await page.keyboard.down('ArrowRight')
  await sleep(100)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  const at = await camOf(page)
  await sleep(200)
  assert.deepEqual(await camOf(page), at)
  await page.keyboard.up('ArrowRight')
  assert.deepEqual(await camOf(page), at, 'the late keyup adds no move')
  await closed(ctx)
})
test('an arrow key with Alt, Ctrl or Meta is a key of the browser (Alt and Left is Back): the camera stays', async () => {
  const { ctx, page } = await open()
  await settle(page)
  for (const mod of ['Alt', 'Control', 'Meta']) {
    await page.keyboard.down(mod); await page.keyboard.down('ArrowUp'); await sleep(120); await page.keyboard.up('ArrowUp'); await page.keyboard.up(mod)
  }
  assert.deepEqual(await camOf(page), { x: 0, y: 0, k: 2 })
  await closed(ctx)
})
test('an arrow key that is down stops a fly of the agent, as each act of the human does', async () => {
  const { ctx, page } = await open(), session = await sessionOf(page)
  await settle(page)
  await page.keyboard.down('ArrowDown')
  await sleep(50)
  await run(`yield cam.fly('/g/g/a', { session: '${session}', x: 5000, y: 0, zoom: 2, ms: 300 })`)
  await sleep(500)
  await page.keyboard.up('ArrowDown')
  const c = await camOf(page)
  assert.ok(c.x < 4000 && c.y < -50, JSON.stringify(c))
  await closed(ctx)
})
// On macOS, a key that comes up while Meta is down sends no keyup.
test('Alt, Ctrl or Meta that goes down while an arrow key is down ends the pan, also when the keyup of the arrow key never comes', async () => {
  const { ctx, page } = await open()
  await settle(page)
  for (const mod of ['Alt', 'Control', 'Meta']) {
    const from = await camOf(page)
    await page.keyboard.down('ArrowUp')
    await sleep(80)
    await page.keyboard.down(mod)
    const at = await camOf(page)
    assert.ok(at.y > from.y, `${mod}: the arrow key moved the camera first`)
    await sleep(150)
    assert.deepEqual(await camOf(page), at, `${mod} is down`)
    await page.keyboard.up(mod)
    await sleep(150)
    assert.deepEqual(await camOf(page), at, `${mod} came up, and the page got no keyup of the arrow key`)
    await page.keyboard.up('ArrowUp')
  }
  await closed(ctx)
})
test('an arrow key whose keyup has another key value than its keydown (a key of the keypad, with Shift) comes up for the page', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await page.keyboard.down('Numpad4')
  await sleep(80)
  await page.keyboard.down('Shift'); await page.keyboard.up('Numpad4'); await page.keyboard.up('Shift')
  const at = await camOf(page)
  assert.ok(at.x < 0, JSON.stringify(at))
  await sleep(150)
  assert.deepEqual(await camOf(page), at)
  await closed(ctx)
})
const stamps = page => page.evaluate(() => { window.__ts = {}; for (const t of ['keydown', 'keyup']) addEventListener(t, e => { window.__ts[t] = e.timeStamp }) })
const block = (page, ms) => page.evaluate(ms => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < ms); }, 0) }, ms)
const pressPx = async page => { const { keydown, keyup } = await page.evaluate(() => window.__ts), { PAN_PX_PER_S } = await page.evaluate(() => ({ PAN_PX_PER_S: window.__quiver.PAN_PX_PER_S })); return PAN_PX_PER_S * (keyup - keydown) / 1000 }
const holdFrames = page => page.evaluate(() => { const real = window.requestAnimationFrame, held = []; window.requestAnimationFrame = f => { held.push(f); return 0 }; window.__releaseFrames = () => { window.requestAnimationFrame = real; for (const f of held) real(f) } })
const releaseFrames = page => page.evaluate(() => window.__releaseFrames())
test('the move of an arrow key is its speed times the time between its keydown and its keyup, with no frame between them', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await stamps(page)
  await page.evaluate(() => new Promise(r => requestAnimationFrame(r)))
  await holdFrames(page)
  await page.keyboard.down('ArrowRight'); await sleep(40); await page.keyboard.up('ArrowRight')
  const c = await camOf(page), px = await pressPx(page)
  assert.ok(px > 30 && Math.abs(c.x * c.k - px) < 1e-6 && c.y === 0, `${c.x * c.k} px, and the events give ${px} px`)
  await closed(ctx)
})
test('a busy page does not change the move of an arrow key: a press inside the busy time, and a keyup inside it', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await stamps(page)
  await block(page, 600); await sleep(100)
  const down = page.keyboard.down('ArrowRight'); await sleep(100); const up = page.keyboard.up('ArrowRight')
  await Promise.all([down, up])
  let c = await camOf(page), px = await pressPx(page)
  assert.ok(px > 30 && Math.abs(c.x * c.k - px) < 1e-6, `a press inside the busy time: ${c.x * c.k} px, and the events give ${px} px`)
  await settle(page)
  await page.keyboard.down('ArrowRight'); await block(page, 600); await sleep(60); await page.keyboard.up('ArrowRight')
  c = await camOf(page); px = await pressPx(page)
  assert.ok(px > 30 && Math.abs(c.x * c.k - px) < 1e-6, `a keyup inside the busy time: ${c.x * c.k} px, and the events give ${px} px`)
  await closed(ctx)
})
test('an arrow key during a drag adds to the drag: the next move of the pointer does not take the move of the key back', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await page.mouse.move(300, 300); await page.mouse.down(); await page.mouse.move(320, 300)
  const dragged = await camOf(page)
  await page.keyboard.down('ArrowRight'); await sleep(300)
  const down = await camOf(page)
  await page.mouse.move(321, 300)
  const moved = await camOf(page)
  assert.ok(down.x - dragged.x > 50 && moved.x >= down.x - 1 / down.k - 1e-6, `with the key down, 1 px of drag from ${JSON.stringify(down)} gave ${JSON.stringify(moved)}`)
  await page.keyboard.up('ArrowRight')
  const keyed = await camOf(page)
  await page.mouse.move(322, 300)
  const after = await camOf(page)
  assert.ok(Math.abs(after.x - (keyed.x - 1 / keyed.k)) < 1e-6 && after.y === keyed.y, `1 px of drag from ${JSON.stringify(keyed)} gave ${JSON.stringify(after)}`)
  await page.mouse.up()
  await closed(ctx)
})
test('a tab that hides with an arrow key down, and with no blur, does not move the camera when it shows again', async () => {
  const { ctx, page } = await open()
  await settle(page)
  await page.keyboard.down('ArrowRight')
  await sleep(80)
  await holdFrames(page)
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')) })
  const at = await camOf(page)
  await sleep(300)
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')) })
  await releaseFrames(page)
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  assert.deepEqual(await camOf(page), at)
  await page.keyboard.up('ArrowRight')
  assert.deepEqual(await camOf(page), at, 'the late keyup adds no move')
  await closed(ctx)
})
test('a keyup of Alt, Ctrl or Meta ends the pan too: the page can miss the keydown of the modifier key', async () => {
  const { ctx, page } = await open()
  await settle(page)
  for (const key of ['Alt', 'Control', 'Meta']) {
    await page.keyboard.down('ArrowUp')
    await sleep(80)
    await page.evaluate(key => window.dispatchEvent(new KeyboardEvent('keyup', { key })), key)
    const at = await camOf(page)
    await sleep(150)
    assert.deepEqual(await camOf(page), at, key)
    await page.keyboard.up('ArrowUp')
  }
  await closed(ctx)
})
