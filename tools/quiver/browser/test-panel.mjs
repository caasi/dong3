// Browser tests of the quiver page: the panel of a selection, its list, the details of an item and BACK.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { end, sleep } from '../harness.mjs'
import { start, closed, sessionOf } from './harness.mjs'
import { sel, at, selOf, none, clickAt, shiftClick, panelText } from './sel.mjs'

// The server, the browser and the graphs of this file: before makes them, and each test reads them.
let run, openSel, serverIs
before(async () => {
  const h = await start()
  ;({ run } = h)
  ;({ openSel, serverIs } = await sel(h))
})
after(end)

test('the panel shows the details of one item as text, a list for more, and Close ends the selection', async () => {
  const { ctx, page } = await openSel(), session = await sessionOf(page)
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
  await run(`yield cam.select('/g/s/main', { session: '${session}', nodes: ['a', 'b', 'c', 'd', 'e'] })`)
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

test('each selected item has a row, and the list scrolls inside the panel; a short window has the panel at the bottom', async () => {
  const ids = Array.from({ length: 300 }, (_, i) => 'n' + String(i).padStart(3, '0'))
  await run(`yield* task('many', function* () {
    yield g.addGraph('/g/many')
    yield g.addNodes('/g/many', ${JSON.stringify(ids.map(id => ({ id })))})
    yield view.show('/g/many/main', ${JSON.stringify(ids)})
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/many/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 300)
  await run(`yield cam.select('/g/many/main', { session: '${session}', nodes: ${JSON.stringify(ids)} })`)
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
  await run(`yield cam.select('/g/many/main', { session: '${session}', nodes: ${JSON.stringify(ids.slice(0, 299))} })`)
  await page.waitForFunction(() => window.__quiver.selection.nodes.length === 299)
  assert.equal(await scrollTop(), 3000, 'the list keeps its place when the selection changes')
  await run(`yield cam.select('/g/many/main', { session: '${session}', nodes: ${JSON.stringify(ids)} })`)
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

test('BACK returns to the place in a list of edges and in the edges of a node, and the panel leaves an item that the page no longer has', async () => {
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
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  const title = text => page.waitForFunction(t => document.querySelector('#panel h1')?.textContent === t, text)
  const scroll = top => page.evaluate(top => { document.querySelector('#panel .scroll').scrollTop = top }, top)
  // The first row that shows, by its item: a scroll position alone does not say which row is there.
  const shows = () => page.evaluate(() => {
    const p = document.querySelector('#panel .scroll'), top = p.getBoundingClientRect().top
    return { top: p.scrollTop, first: [...p.querySelectorAll('.row')].find(r => r.getBoundingClientRect().bottom > top).dataset.item }
  })
  // The second graph has a selection with the same value as the first one will have.
  await run(`yield cam.go('/g/s/main', '/g/hub2/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await run(`yield cam.select('/g/hub2/main', { session: '${session}', nodes: ['h'] })`)
  await title('h')
  await run(`yield cam.go('/g/hub2/main', '/g/hub/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 101)
  await run(`yield cam.select('/g/hub/main', { session: '${session}', edges: ${JSON.stringify(edges)} })`)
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
  await run(`yield cam.select('/g/hub/main', { session: '${session}', edges: ${JSON.stringify(edges.slice(0, 99))} })`)
  await page.waitForFunction(() => window.__quiver.selection.edges.length === 99)
  await sleep(200)
  assert.deepEqual(await shows(), inList, 'a list of edges keeps its rows when the selection changes below them')
  // The details of a node load again at BACK: its edges come back at the place that they had.
  await run(`yield cam.select('/g/hub/main', { session: '${session}', nodes: ['h'] })`)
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
  await run(`yield cam.go('/g/hub/main', '/g/hub2/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await title('h')
  assert.equal(await page.getByRole('button', { name: 'BACK' }).count(), 0, 'the items that were open in another graph are gone')
  // And a view that drops the open item does not show it: the panel returns to the last item that the view has.
  await run(`yield cam.go('/g/hub2/main', '/g/hub/main', { session: '${session}' })`)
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

test('a long title scrolls with the details of its item, and CLOSE stays', async () => {
  await run(`yield* task('long', function* () {
    // A title has at most 1,024 characters.
    yield g.addGraph('/g/long')
    yield g.addNodes('/g/long', [{ id: 'n', props: { last: 'the end' } }, { id: 'm' }])
    yield view.show('/g/long/main', [{ id: 'n', title: ${JSON.stringify('word '.repeat(200))} }, 'm'])
    yield view.place('/g/long/main', [['n', 0, 0], ['m', 300, 0]])
  })`)
  const { ctx, page } = await openSel(), session = await sessionOf(page)
  await run(`yield cam.go('/g/s/main', '/g/long/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 2)
  await run(`yield cam.select('/g/long/main', { session: '${session}', nodes: ['n'] })`)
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
  await run(`yield cam.go('/g/long/main', '/g/long2/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 1)
  await run(`yield cam.select('/g/long2/main', { session: '${session}', nodes: ['n'] })`)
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
  await run(`yield cam.go('/g/long2/main', '/g/same/main', { session: '${session}' })`)
  await page.waitForFunction(() => window.__quiver.G.ids.length === 4)
  for (const [ids, first] of [[['a', 'b'], 'is a'], [['c', 'd'], 'is c']]) {
    await run(`yield cam.select('/g/same/main', { session: '${session}', nodes: ${JSON.stringify(ids)} })`)
    await page.waitForFunction(ids => JSON.stringify(window.__quiver.selection.nodes) === JSON.stringify(ids), ids)
    await page.locator('#panel .row').first().click()
    await page.waitForFunction(() => document.getElementById('panel').innerText.includes('PROPERTIES'))
    assert.ok((await page.locator('#panel').innerText()).includes(first), `the first row of ${ids} opens ${first}`)
    await page.getByRole('button', { name: 'BACK' }).click()
  }
  await closed(ctx)
})
