// Browser tests of the quiver page: the arrow of a directed edge, a loop, and the picture of cam.snapshot.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { end, sleep } from '../harness.mjs'
import { closed } from './harness.mjs'
import { nav } from './nav.mjs'
import { at, none } from './sel.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let run, url, open
before(async () => {
  ;({ run, url, open } = await nav())
  // Graph loops: two tests read it.
  await run(`yield* task('loops', function* () {
    yield* g.addGraph('/g/loops')
    yield* g.addNodes('/g/loops', [0, 1, 2, 3].map(i => ({ id: 'n' + i })))
    yield* g.addEdges('/g/loops', [{ id: 'l0', src: 'n0', tgt: 'n0' }, { id: 'l1', ends: ['n1', 'n1'] }, { id: 'l2', src: 'n2', tgt: 'n2' }, { id: 'l3', ends: ['n3', 'n3'] }])
    yield* view.show('/g/loops/main', [0, 1, 2, 3].map(i => 'n' + i), { edges: [{ id: 'l2', width: 1 }, { id: 'l3', width: 1 }] })
    yield* view.place('/g/loops/main', [0, 1, 2, 3].map(i => ['n' + i, 10 * i, 0]))
  })`)
})
after(end)

test('an edge whose look has only a color stays a plain line in that color: it has no mark in a far view', async () => {
  // Four pairs of points, 20 apart: e0 has no look, e1 only a color, e2 a color and a width, e3 only a title.
  await run(`yield* task('colors', function* () {
    yield* g.addGraph('/g/colors')
    yield* g.addNodes('/g/colors', [0, 1, 2, 3].flatMap(i => [{ id: 'l' + i }, { id: 'r' + i }]))
    yield* g.addEdges('/g/colors', [0, 1, 2, 3].map(i => ({ id: 'e' + i, ends: ['l' + i, 'r' + i] })))
    yield* view.show('/g/colors/main', [0, 1, 2, 3].flatMap(i => ['l' + i, 'r' + i]), { edges: [{ id: 'e1', color: '#ff0000' }, { id: 'e2', color: '#ff0000', width: 0.1 }, { id: 'e3', title: 't' }] })
    yield* view.place('/g/colors/main', [0, 1, 2, 3].flatMap(i => [['l' + i, 0, 6 * i], ['r' + i, 20, 6 * i]]))
  })`)
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/colors/main?'))
  assert.deepEqual(await page.evaluate(() => { const { lines, curves } = window.__quiver.G; return { lines, curves } }), { lines: 2, curves: 2 }, 'e0 and e1 are plain lines')
  // The middle of e1 on the screen is red, with no dim value of a large view: the color of the look as it is.
  const mid = await page.evaluate(() => { const { cam } = window.__quiver; return [innerWidth / 2 + (10 - cam.x) * cam.k, innerHeight / 2 - (6 - cam.y) * cam.k] })
  // A line of 1 device px can cover a part of a pixel, so its red is not full.
  const red = ([r, g, b]) => r > 150 && g < 40 && b < 40
  const at = await page.evaluate(([x, y]) => [-1, 0, 1].map(d => window.__quiver.pixel(x, y + d)), mid)
  assert.ok(at.some(red), `the line of e1 is red: ${JSON.stringify(at)}`)
  // At a zoom where each edge is shorter than 6 px, only the two curves hide and get a mark.
  const far = await run(`return yield cam.snapshot('/g/colors/main', { box: { x0: -4000, y0: -4000, x1: 4000, y1: 4000 }, px: 400 })`)
  assert.equal(far.marks, 2, `a mark for e2 and for e3, none for e1: ${JSON.stringify(far)}`)
  // A click on the line of e1 selects it, and its lit part keeps the color of the look.
  await page.mouse.click(mid[0], mid[1])
  await sleep(500)
  assert.deepEqual(await page.evaluate(() => window.__quiver.selection.edges), ['e1'])
  const lit = await page.evaluate(([x, y]) => [-1, 0, 1].map(d => window.__quiver.pixel(x, y + d)), mid)
  assert.ok(lit.some(red), `the selected line of e1 is red: ${JSON.stringify(lit)}`)
  await closed(ctx)
})

test('a directed edge has the head of an arrow at its tgt end, as a line and as a curve; an undirected edge has none', async () => {
  // Four edges from left (x 0) to right (x 20): rows 0 and 1 are plain GL lines, rows 2 and 3 are curves (a width look).
  await run(`yield* task('arrows', function* () {
    yield* g.addGraph('/g/arrows')
    yield* g.addNodes('/g/arrows', [0, 1, 2, 3].flatMap(i => [{ id: 'l' + i }, { id: 'r' + i }]))
    yield* g.addEdges('/g/arrows', [{ id: 'e0', src: 'l0', tgt: 'r0' }, { id: 'e1', ends: ['l1', 'r1'] }, { id: 'e2', src: 'r2', tgt: 'l2' }, { id: 'e3', ends: ['r3', 'l3'] }])
    yield* view.show('/g/arrows/main', [0, 1, 2, 3].flatMap(i => ['l' + i, 'r' + i]), { edges: [{ id: 'e2', width: 0.1 }, { id: 'e3', width: 0.1 }] })
    yield* view.place('/g/arrows/main', [0, 1, 2, 3].flatMap(i => [['l' + i, 0, 6 * i], ['r' + i, 20, 6 * i]]))
  })`)
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/arrows/main?'))
  assert.deepEqual(await page.evaluate(() => { const { lines, curves } = window.__quiver.G; return { lines, curves } }), { lines: 2, curves: 2 })
  // Only the WebGL canvas: the names of the nodes are on another canvas.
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


test('a directed loop has a head and keeps its stroke, also with a wide stroke on a node with no radius', async () => {
  // Four nodes with no radius, each with one loop: directed and undirected with no width, then directed and undirected
  // with a width. Each node is alone, so each loop has the same direction, and the drawings differ only by the head.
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

test('cam.snapshot: the page draws a picture of a box for its own camera, and the window of the human does not change', async () => {
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/loops/main?'))
  await sleep(500)
  const before = await page.screenshot()
  // The four nodes of loops are at x = 0, 10, 20, 30 and y = 0: a box of 60 by 30 around them, 400 px wide.
  const shot = await run(`return yield cam.snapshot('/g/loops/main', { box: { x0: -15, y0: -15, x1: 45, y1: 15 }, px: 400 })`)
  const { path: file, view, ...rest } = shot
  // The names do not show: at this zoom the nodes are 67 px apart, and a name needs 100 px (NAME_ROOM).
  assert.deepEqual(rest, { kind: 'ok', width: 400, height: 200, box: { x0: -15, y0: -15, x1: 45, y1: 15 }, zoom: 400 / 60, names: { kind: 'tooMany' }, marks: 0 })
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
  assert.deepEqual(whole.box, { x0: win[2] - win[0] / win[4] / 2, y0: win[3] - win[1] / win[4] / 2, x1: win[2] + win[0] / win[4] / 2, y1: win[3] + win[1] / win[4] / 2 }, `the box of the viewport: ${JSON.stringify(whole.box)} in the window ${win}`)
  // A write and a picture in one run: the page gets the at of the commit before the request, and answers after it has drawn the new view.
  // So the picture is the one that a later run gets, and not the picture of the view before the write.
  const far = `cam.snapshot('/g/loops/main', { box: { x0: -20, y0: -20, x1: 20, y1: 80 }, px: 400 })`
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
  const small = await run(`return yield cam.snapshot('/g/loops/main', { box: { x0: -4000, y0: -4000, x1: 4000, y1: 4000 }, px: 400 })`)
  const near = await run(`return yield cam.snapshot('/g/loops/main', { box: { x0: 5, y0: -10, x1: 25, y1: 10 }, px: 400 })`)
  assert.deepEqual([small.marks, near.marks], [1, 0], `a mark at zoom 0.05 and none at zoom 20: ${JSON.stringify([small, near])}`)
  await sleep(300)
  assert.ok(marksBefore.equals(await page.screenshot()), 'the window shows the same pixels after a picture that has a mark')
  // A lost GL context draws nothing: the page gives no answer, not an empty picture.
  await page.evaluate(() => document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
  assert.deepEqual(await run(`return yield ${far}`), { kind: 'timeout' })
  await closed(ctx)
})
