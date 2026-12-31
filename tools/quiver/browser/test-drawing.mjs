// Browser tests of the quiver page: the arrow of a directed edge, a loop, and the pictures of cam.snapshot and
// cam.render.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { end, sleep } from '../harness.mjs'
import { closed, sessionOf } from './harness.mjs'
import { nav } from './nav.mjs'
import { at, none } from './sel.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let run, url, open, newPage
before(async () => {
  ;({ run, url, open, newPage } = await nav())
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
  const far = await run(`return yield cam.render('/g/colors/main', { box: { x0: -4000, y0: -4000, x1: 4000, y1: 4000 }, px: 400 })`)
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
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/arrows/main?')), session = await sessionOf(page)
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
  await run(`yield cam.select('/g/arrows/main', { session: '${session}', edges: ['e0', 'e1', 'e2', 'e3'] })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 4)
  heads(await widths(), 'each edge selected')
  // Far out, the two points of e0 lie on each other, and the scene draws no line between them. Only the selected line can
  // give a band there. The four places are 4 or 5 px from the middle of e0, where the band of a short line is.
  await run(`yield cam.select('/g/arrows/main', { session: '${session}', edges: ['e0'] })`)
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

test('cam.render: the page draws a picture of a box for its own camera, and the window of the human does not change', async () => {
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/loops/main?'))
  await sleep(500)
  const before = await page.screenshot()
  // The four nodes of loops are at x = 0, 10, 20, 30 and y = 0: a box of 60 by 30 around them, 400 px wide.
  const shot = await run(`return yield cam.render('/g/loops/main', { box: { x0: -15, y0: -15, x1: 45, y1: 15 }, px: 400 })`)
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
  // With no box, the picture is the whole view, also when the window shows no node. The longer side has the margin of the
  // Home key: 1 / 0.9 of it. The nodes are on a horizontal line, so the shorter side is two thirds of the longer side.
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 5000, y: 5000, k: 3 }); dispatchEvent(new Event('resize')) })
  const whole = await run(`return yield cam.render('/g/loops/main')`)
  const { x0, y0, x1, y1 } = whole.box, same = (a, b) => Math.abs(a - b) < 1e-9
  assert.deepEqual([whole.kind, whole.width, whole.height], ['ok', 600, 400])
  assert.ok(same(x1 - x0, 30 / 0.9) && same(y1 - y0, 2 / 3 * 30 / 0.9) && same(x0 + x1, 30) && same(y0 + y1, 0), `the bounds with a margin, about their center: ${JSON.stringify(whole.box)}`)
  // A write and a picture in one run: the page gets the at of the commit before the request, and answers after it has drawn the new view.
  // So the picture is the one that a later run gets, and not the picture of the view before the write.
  const far = `cam.render('/g/loops/main', { box: { x0: -20, y0: -20, x1: 20, y1: 80 }, px: 400 })`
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
  const small = await run(`return yield cam.render('/g/loops/main', { box: { x0: -4000, y0: -4000, x1: 4000, y1: 4000 }, px: 400 })`)
  const near = await run(`return yield cam.render('/g/loops/main', { box: { x0: 5, y0: -10, x1: 25, y1: 10 }, px: 400 })`)
  assert.deepEqual([small.marks, near.marks], [1, 0], `a mark at zoom 0.05 and none at zoom 20: ${JSON.stringify([small, near])}`)
  await sleep(300)
  assert.ok(marksBefore.equals(await page.screenshot()), 'the window shows the same pixels after a picture that has a mark')
  // A lost GL context draws nothing: the page gives no answer, not an empty picture.
  await page.evaluate(() => document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
  assert.deepEqual(await run(`return yield ${far}`), { kind: 'timeout' })
  await closed(ctx)
})

test('cam.render: with no box, the shorter side of the picture is at least two thirds of its longer side', async () => {
  // row and column: 5 nodes with a radius of 8, 200 units apart. block: 2 of them, with bounds of 316 by 256 units. one: a
  // node with a radius of 1, whose sides show as 20 units.
  await run(`yield* task('sides', function* () {
    yield g.addGraph('/g/sides')
    yield g.addNodes('/g/sides', [0, 1, 2, 3, 4].map(i => ({ id: 'node' + i })))
    const all = [0, 1, 2, 3, 4].map(i => ({ id: 'node' + i, radius: 8 }))
    for (const [name, nodes, places] of [
      ['row', all, all.map((n, i) => [n.id, 200 * i, 0])],
      ['column', all, all.map((n, i) => [n.id, 0, 200 * i])],
      ['block', all.slice(0, 2), [['node0', 0, 0], ['node1', 300, 240]]],
      ['one', [{ id: 'node0', radius: 1 }], [['node0', 50, 70]]],
    ]) { yield view.show('/g/sides/' + name, nodes); yield view.place('/g/sides/' + name, places) }
  })`)
  const near = (got, want) => ['x0', 'y0', 'x1', 'y1'].every((side, i) => Math.abs(got[side] - want[i]) < 1e-6)
  // The box around the center (x, y) with sides of w and h.
  const around = (x, y, w, h) => [x - w / 2, y - h / 2, x + w / 2, y + h / 2]
  const long = 816 / 0.9
  for (const [name, size, box] of [
    ['column', [667, 1000], around(0, 400, 2 / 3 * long, long)],
    ['block', [1000, Math.round(1000 * 256 / 316)], around(150, 120, 316 / 0.9, 256 / 0.9)],
    ['one', [1000, 1000], around(50, 70, 20 / 0.9, 20 / 0.9)],
    ['row', [1000, 667], around(400, 0, long, 2 / 3 * long)],
  ]) {
    const { ctx, page } = await newPage()
    await page.goto(url.replace('/g/g/a?', `/g/sides/${name}?`))
    await page.waitForFunction(() => window.__quiver?.head.head === 'view' && window.__quiver.G.ids.length > 0, null, { timeout: 15000 })
    const got = await run(`return yield cam.render('/g/sides/${name}', { px: 1000 })`)
    assert.deepEqual([got.kind, got.width, got.height], ['ok', ...size], `the size of ${name}: ${JSON.stringify(got)}`)
    assert.ok(near(got.box, box), `the box of ${name}: ${JSON.stringify(got.box)}, not ${box}`)
    if (name === 'row') {
      assert.deepEqual(got.names, { kind: 'drawn' })
      // The disc of a node ends 9 px below its center. The name is below it: look 14 to 30 px below the center, for each node.
      for (let i = 0; i < 5; i++) {
        const x = Math.round(500 + (200 * i - 400) * got.zoom), y = Math.round(got.height / 2)
        const points = Array.from({ length: 41 * 17 }, (_, j) => [x - 20 + j % 41, y + 14 + Math.floor(j / 41)])
        const light = (await colorsIn(page, got.path, points)).at.filter(c => !isColor(c, BACKGROUND, 60)).length
        assert.ok(light > 20, `the name of node${i} has ${light} px`)
      }
    }
    await closed(ctx)
  }
})

test('cam.render: a loop of a node with a large radius goes outside the picture of the whole view, and a larger box shows it', async () => {
  await run(`yield* task('big', function* () {
    yield g.addGraph('/g/big')
    yield g.addNodes('/g/big', [{ id: 'n' }])
    yield g.addEdges('/g/big', [{ id: 'l', src: 'n', tgt: 'n' }])
    yield view.show('/g/big/main', [{ id: 'n', radius: 60 }], { edges: [{ id: 'l', color: '#ff0000', width: 4 }] })
    yield view.place('/g/big/main', [['n', 0, 0]])
  })`)
  const { ctx, page } = await open(url.replace('/g/g/a?', '/g/big/main?'))
  const { box: whole } = await run(`return yield cam.render('/g/big/main')`)
  // One px of this picture is one world unit.
  const large = await run(`return yield cam.render('/g/big/main', { box: { x0: -200, y0: -200, x1: 200, y1: 200 }, px: 400 })`)
  const points = Array.from({ length: 400 * 400 }, (_, i) => [i % 400, Math.floor(i / 400)])
  const red = (await colorsIn(page, large.path, points)).at.flatMap((c, i) => isColor(c, [255, 0, 0]) ? [[points[i][0] + 0.5 - 200, 200 - points[i][1] - 0.5]] : [])
  const outside = red.filter(([x, y]) => x < whole.x0 || x > whole.x1 || y < whole.y0 || y > whole.y1)
  assert.ok(outside.length > 20, `${outside.length} of the ${red.length} px of the loop are outside ${JSON.stringify(whole)}`)
  await closed(ctx)
})

// The colors of a PNG file at points in its px, each [r, g, b, a], and its size.
const colorsIn = (page, file, points) => page.evaluate(async ([b64, points]) => {
  const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode()
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
  const g2 = c.getContext('2d'); g2.drawImage(img, 0, 0)
  return { size: [img.width, img.height], at: points.map(([x, y]) => [...g2.getImageData(x, y, 1, 1).data]) }
}, [fs.readFileSync(file).toString('base64'), points])
const isColor = (got, want, by = 2) => want.every((v, i) => Math.abs(got[i] - v) <= by)
const BACKGROUND = [14, 15, 18]
// Graph shot, for the pictures of the screen. The camera is at (0, 0) with zoom 1, so a window of 1280 by 720 px shows
// x from -640 to 640 and y from -360 to 360, with a and b in it.
let shotUrl
async function openShot(options = {}) {
  shotUrl ??= await (async () => {
    await run(`yield* task('shot', function* () {
      yield g.addGraph('/g/shot')
      yield g.addNodes('/g/shot', [{ id: 'a' }, { id: 'b' }])
      yield g.addEdges('/g/shot', [{ id: 'ab', src: 'a', tgt: 'b' }])
      yield view.show('/g/shot/main', [{ id: 'a', radius: 40, color: '#ff0000' }, { id: 'b', radius: 40, color: '#00ff00' }])
      yield view.place('/g/shot/main', [['a', -200, 0], ['b', 200, 0]])
    })`)
    return url.replace('/g/g/a?', '/g/shot/main?')
  })()
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 720 }, ...options })
  await page.goto(shotUrl)
  await page.waitForFunction(() => window.__quiver?.head.head === 'view' && window.__quiver.G.ids.length === 2, null, { timeout: 15000 })
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
  await sleep(300)
  return { ctx, page }
}
const snap = async (page, o = {}) => run(`return yield cam.snapshot('/g/shot/main', ${JSON.stringify({ session: await sessionOf(page), ...o })})`)

test('cam.snapshot: the picture has the size of the window times the scale at each device pixel ratio', async () => {
  for (const deviceScaleFactor of [1, 2]) {
    const { ctx, page } = await openShot({ deviceScaleFactor })
    const { path: file, session, view, ...rest } = await snap(page)
    assert.deepEqual(rest, {
      kind: 'ok', width: 320, height: 180, scale: 0.25, zoom: 0.25, box: { x0: -640, y0: -360, x1: 640, y1: 360 }, names: { kind: 'drawn' }, marks: 0,
    }, `at a device pixel ratio of ${deviceScaleFactor}`)
    assert.equal(session, await sessionOf(page), 'the session of the tab')
    const seen = await colorsIn(page, file, [[110, 90], [210, 90], [160, 20]])
    assert.deepEqual(seen.size, [320, 180])
    assert.ok(isColor(seen.at[0], [255, 0, 0]) && isColor(seen.at[1], [0, 255, 0]) && isColor(seen.at[2], BACKGROUND), `a, b and nothing: ${JSON.stringify(seen.at)}`)
    // At 0.3, one side of each window goes down and the other goes up: 384.3 by 216.9 px, and 384.9 by 216.3 px.
    for (const [width, height, size] of [[1281, 723, [384, 217]], [1283, 721, [385, 216]]]) {
      await page.setViewportSize({ width, height })
      const odd = await snap(page, { scale: 0.3 })
      assert.deepEqual([odd.width, odd.height, odd.scale], [...size, 0.3], `each side is rounded: ${JSON.stringify(odd)}`)
    }
    await closed(ctx)
  }
})

// A page has the fault of a late picture or does not have it, so the test needs many pages. With canvas.toBlob in page.html,
// 10 of 28 pages gave a timeout in 10 calls.
test('each picture directly after a change of the window size comes in time', async () => {
  for (let i = 0; i < 6; i++) {
    const { ctx, page } = await openShot()
    for (let j = 0; j < 12; j++) {
      await page.setViewportSize(j % 2 ? { width: 1280, height: 720 } : { width: 1279, height: 721 })
      const got = j % 4 < 2 ? await snap(page, { scale: 0.5 }) : await run(`return yield cam.render('/g/shot/main')`)
      assert.equal(got.kind, 'ok', `page ${i}, call ${j}: ${JSON.stringify(got)}`)
    }
    await closed(ctx)
  }
})

test('cam.snapshot: the picture has the selection of the page, and not the panel, the header or the minimap', async () => {
  for (const deviceScaleFactor of [1, 2]) {
    const { ctx, page } = await openShot({ deviceScaleFactor })
    const plain = await snap(page, { scale: 1 })
    const render = `cam.render('/g/shot/main', { box: { x0: -640, y0: -360, x1: 640, y1: 360 }, px: 1280 })`
    const drawn = await run(`return yield ${render}`)
    if (deviceScaleFactor === 1) assert.ok(fs.readFileSync(plain.path).equals(fs.readFileSync(drawn.path)), 'with no selection, the picture of the window is the drawing of its box')
    await page.mouse.click(...at(-200, 0))
    await page.waitForFunction(() => window.__quiver.selection.nodes.length === 1 && document.getElementById('panel').innerText.includes('PROPERTIES'))
    const places = await page.evaluate(() => ['panel', 'mini', 'hud'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.left + 3), Math.round(r.top + r.height / 2)] }))
    const picked = await snap(page, { scale: 1 })
    // a, b, the band 4 px outside the disc of a, and the places of the three elements.
    const seen = (await colorsIn(page, picked.path, [[440, 360], [840, 360], [396, 360], ...places])).at
    assert.ok(isColor(seen[0], [255, 0, 0]), `the selected node has its color: ${seen[0]}`)
    assert.ok(seen[1][1] < 150, `the other node is dim: ${seen[1]}`)
    assert.ok(isColor(seen[2], [0x84, 0xb9, 0xcb], 30), `the band: ${seen[2]}`)
    for (const c of seen.slice(3)) assert.ok(isColor(c, BACKGROUND), `the background in place of the panel, the minimap and the header: ${JSON.stringify(seen.slice(3))}`)
    const small = (await colorsIn(page, (await snap(page)).path, [[110, 90], [210, 90]])).at
    assert.ok(isColor(small[0], [255, 0, 0]) && small[1][1] < 150, `the selection at the default scale: ${JSON.stringify(small)}`)
    const again = await run(`return yield ${render}`)
    assert.ok(fs.readFileSync(again.path).equals(fs.readFileSync(drawn.path)), 'cam.render has no selection')
    await closed(ctx)
  }
})

test('cam.snapshot: names and marks are those of the zoom of the window at each scale, and those of cam.render are of the zoom of its picture', async () => {
  const { ctx, page } = await openShot()
  const zoomTo = async k => { await page.evaluate(k => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k }); dispatchEvent(new Event('resize')) }, k); await sleep(300) }
  // The render has the box and the size of the small snapshot, so its zoom is the zoom of that result.
  const read = async () => {
    const small = await snap(page), whole = await snap(page, { scale: 1 })
    const render = await run(`return yield cam.render('/g/shot/main', { box: ${JSON.stringify(small.box)}, px: ${small.width} })`)
    assert.ok(Math.abs(render.zoom - small.zoom) < 1e-9 && Math.abs(whole.zoom - small.zoom / small.scale) < 1e-9, `the zooms: ${JSON.stringify([small, whole, render])}`)
    return [small, whole, render]
  }
  await zoomTo(0.6)
  assert.deepEqual((await read()).map(r => r.names.kind), ['drawn', 'drawn', 'tooMany'])
  // The edge between the discs of a and b is 16 px long in the window, and 4 px at a quarter of that zoom.
  await zoomTo(0.05)
  assert.deepEqual((await read()).map(r => r.marks), [0, 0, 1])
  await closed(ctx)
})

test('cam.snapshot: a thin sloped edge has no holes in a small picture', async () => {
  await run(`yield* task('thin', function* () {
    yield g.addGraph('/g/thin')
    yield g.addNodes('/g/thin', [{ id: 'a' }, { id: 'b' }])
    yield g.addEdges('/g/thin', [{ id: 'ab', src: 'a', tgt: 'b' }])
    yield view.show('/g/thin/main', ['a', 'b'])
    yield view.place('/g/thin/main', [['a', -600, -150], ['b', 600, 150]])
  })`)
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 720 } })
  await page.goto(url.replace('/g/g/a?', '/g/thin/main?'))
  await page.waitForFunction(() => window.__quiver?.G.ids.length === 2, null, { timeout: 15000 })
  await page.evaluate(() => { Object.assign(window.__quiver.cam, { x: 0, y: 0, k: 1 }); dispatchEvent(new Event('resize')) })
  await sleep(300)
  const shot = await run(`return yield cam.snapshot('/g/thin/main', { session: '${await sessionOf(page)}' })`)
  assert.deepEqual([shot.kind, shot.scale], ['ok', 0.25])
  // The line goes through the center of the picture, (160, 90), and goes up 1 px for each 4 px to the right. In each
  // column of its middle part, the brightest of the 3 px around the line must not be the background.
  const columns = Array.from({ length: 200 }, (_, i) => 60 + i)
  const points = columns.flatMap(x => [-1, 0, 1].map(d => [x, Math.floor(90 - (x + 0.5 - 160) / 4) + d]))
  const { at } = await colorsIn(page, shot.path, points)
  const light = columns.map((_, i) => Math.max(...at.slice(3 * i, 3 * i + 3).map(c => Math.max(...BACKGROUND.map((v, j) => c[j] - v)))))
  assert.ok(light.every(v => v > 4), `the line in each column, above the background: ${light}`)
  await closed(ctx)
})

test('cam.snapshot: a picture over 2,000 px gets a smaller scale', async () => {
  for (const deviceScaleFactor of [1, 2]) {
    const { ctx, page } = await openShot({ viewport: { width: 2400, height: 900 }, deviceScaleFactor })
    const large = await snap(page, { scale: 1 })
    assert.deepEqual([large.kind, large.width, large.height, large.scale, large.zoom], ['ok', 2000, 750, 2000 / 2400, 2000 / 2400])
    await closed(ctx)
  }
})

test('cam.snapshot: a picture after a cam.fly with ms: 0 in one run shows the new place of the camera', async () => {
  const { ctx, page } = await openShot(), session = await sessionOf(page)
  const shot = await run(`
    yield cam.fly('/g/shot/main', { session: '${session}', x: -200, y: 0, zoom: 2, ms: 0 })
    return yield cam.snapshot('/g/shot/main', { session: '${session}' })`)
  assert.deepEqual([shot.kind, shot.box, shot.zoom], ['ok', { x0: -520, y0: -180, x1: 120, y1: 180 }, 0.5])
  await closed(ctx)
})

test('cam.snapshot: a picture in the run of a write shows the write', async () => {
  const { ctx, page } = await openShot(), before = await snap(page)
  // a moves 100 units up, from (-200, 0) to (-200, 100): from (110, 90) to (110, 65) in the picture.
  const { id, shot } = await run(`
    const id = yield* task('up', function* () { return yield view.place('/g/shot/main', [['a', -200, 100]]) })
    return { id, shot: yield cam.snapshot('/g/shot/main', { session: '${await sessionOf(page)}' }) }`)
  assert.deepEqual([shot.kind, shot.view, before.view === id], ['ok', id, false])
  assert.deepEqual(shot.box, before.box, 'the camera does not move')
  const seen = (await colorsIn(page, shot.path, [[110, 65], [110, 95]])).at
  assert.ok(isColor(seen[0], [255, 0, 0]) && isColor(seen[1], BACKGROUND), `a at its new place, and nothing at the old one: ${JSON.stringify(seen)}`)
  await run(`yield* task('down', function* () { yield view.place('/g/shot/main', [['a', -200, 0]]) })`)
  await closed(ctx)
})

test('cam.snapshot: a page that is behind gives the view that it shows, and cam.selection gives the session of each open tab', async () => {
  const one = await openShot(), old = (await snap(one.page)).view
  const next = await run(`return yield* task('less', function* () { return yield view.remove('/g/shot/main', ['b']) })`)
  await one.page.waitForFunction(() => window.__quiver.G.ids.length === 1)
  await one.page.goBack()
  await one.page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await sleep(300)
  const behind = await snap(one.page)
  assert.deepEqual([behind.kind, behind.view], ['ok', old])
  assert.ok(isColor((await colorsIn(one.page, behind.path, [[210, 90]])).at[0], [0, 255, 0]), 'the picture has b, which the newest view does not have')
  assert.deepEqual(await run(`return yield cam.render('/g/shot/main')`), { kind: 'noPage' }, 'cam.render asks only a page at the newest view')
  const two = await newPage({ viewport: { width: 800, height: 600 } })
  await two.page.goto(shotUrl)
  await two.page.waitForFunction(() => window.__quiver?.G.ids.length === 1, null, { timeout: 15000 })
  // Nothing is selected in the two tabs, and each has a row. The server can still hold the stream of a tab that is closed.
  const sessions = [await sessionOf(one.page), await sessionOf(two.page)]
  const rows = (await run(`return yield cam.selection('/g/shot/main')`)).filter(r => sessions.includes(r.session)).sort((p, q) => p.view - q.view)
  assert.deepEqual(rows, [old, next].map((view, i) => ({ session: sessions[i], view, page: 'open', nodes: [], edges: [] })))
  const shots = await run(`const got = []; for (const session of ${JSON.stringify(rows.map(r => r.session))}) got.push(yield cam.snapshot('/g/shot/main', { session })); return got`)
  assert.deepEqual(shots.map(s => [s.kind, s.session, s.view, s.width, s.height]), [['ok', sessions[0], old, 320, 180], ['ok', sessions[1], next, 200, 150]])
  await closed(two.ctx)
  await closed(one.ctx)
})
