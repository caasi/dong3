// Daemon tests of quiver (#158): the selection of a web session, on the server.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { end, sleep, until, urlOf } from '../harness.mjs'
import { sub, closeAll } from './harness.mjs'
import { g1 } from './g1.mjs'
import { selection, sels, picked, by, last } from './sel.mjs'

// The world of this file: before makes it, and each test reads it.
let DATA, session, request, status, a, placeUrl, runOk, runAll, newestOf, main, postSel, selectionOf, selectAt, viewUrl, pageAt, openRows, closed, chain
before(async () => {
  const world = await g1()
  ;({ DATA, session, request, status, a, placeUrl, runOk, runAll, newestOf, main } = world)
  ;({ postSel, selectionOf, selectAt, viewUrl, pageAt, openRows, closed, chain } = selection(world))
})
after(end)

test('POST /selection: 400 for a bad body, 413 over the limit, 409 with no page of the web session at the view, and the ids that the view does not have are dropped', async () => {
  const v = await chain('post'), url = viewUrl('post', v.all), who = { session: 'websession-p' }
  assert.equal((await postSel(url, { ...who, ...picked(['a']) })).status, 409, 'no page is open')
  const ev = await pageAt(url, 'p')
  for (const [why, body, status] of [
    ['not JSON', 'x', 400], ['nodes is not a list', { ...who, nodes: 'a', edges: [] }, 400], ['an id is not a string', { ...who, nodes: [1], edges: [] }, 400],
    ['no edges', { ...who, nodes: ['a'] }, 400], ['no session', picked(['a']), 400], ['a session id that is not legal', { session: 'a b', ...picked(['a']) }, 400],
    ['too many ids', { ...who, ...picked(Array.from({ length: 10001 }, (_, i) => `n${i}`)) }, 400],
    ['too many bytes', { ...who, ...picked(['x'.repeat((1 << 20) + 2000)]) }, 413],
    ['another web session', { session: 'websession-q', ...picked(['a']) }, 409],
  ]) assert.equal((await postSel(url, body)).status, status, why)
  assert.equal((await postSel(viewUrl('post', v.less), { ...who, ...picked(['a']) })).status, 409, 'a view that the page is not at')
  assert.equal(await status(`${sub(url, 'events')}&s=no`), 400, 'a stream with an id that is not legal')
  assert.equal(sels(ev).length, 1, 'a refused POST gets no event')
  assert.deepEqual(await selectionOf(`/g/post/:${v.all}`), [{ ...by('p'), view: v.all, page: 'open' }])
  assert.equal((await postSel(url, { ...who, ...picked(['c', 'a', 'a', 'zz'], ['bc', 'nope']) })).status, 204)
  await until('the echo', () => sels(ev).length === 2)
  assert.deepEqual(last(ev), picked(['a', 'c'], ['bc']), 'sorted, no duplicates, only the ids that the view has')
  await closeAll(ev)
})

test('a reload and a lost connection keep the selection of a web session, and two web sessions do not share one', async () => {
  const v = await chain('tabs'), url = viewUrl('tabs', v.all), at = `/g/tabs/:${v.all}`
  const one = await pageAt(url, 'one'), two = await pageAt(url, 'two')
  await postSel(url, { session: 'websession-one', ...picked(['a']) })
  await until('the echo', () => sels(one).length === 2)
  await sleep(200)
  assert.equal(sels(two).length, 1, 'the other tab gets no event')
  assert.deepEqual(await selectionOf(at), [{ session: 'websession-one', view: v.all, page: 'open', ...picked(['a']) }, { session: 'websession-two', view: v.all, page: 'open', ...picked() }])
  await closed(at, one, two)
  const again = await pageAt(url, 'one')
  assert.deepEqual(sels(again), [picked(['a'])])
  // A copied tab has the id of its first tab (a known limit).
  const copy = await pageAt(url, 'one')
  await postSel(url, { session: 'websession-one', ...picked(['b']) })
  await until('both', () => sels(again).length === 2 && sels(copy).length === 2)
  assert.deepEqual(await selectionOf(at), Array(2).fill({ session: 'websession-one', view: v.all, page: 'open', ...picked(['b']) }))
  await closeAll(again, copy)
})

test('a view change cuts the selection one time, and the server keeps the cut value', async () => {
  const v = await chain('cut')
  await runOk(`yield* task('back', function* () { yield view.name('/g/cut/main/:${v.all}') })`)
  const url = placeUrl('cut', `main/:${v.all}`), ev = await pageAt(url, 'cut')
  await postSel(url, { session: 'websession-cut', ...picked(['a', 'c'], ['bc']) })
  await runOk(`yield* task('rm', function* () { yield view.remove('/g/cut/main', ['c']) })`)
  await until('the move', () => sels(ev).length === 3)
  assert.deepEqual(ev.all().map(e => e.kind), ['at', 'selection', 'selection', 'at', 'selection'], 'the selection comes after the move')
  assert.deepEqual(last(ev), picked(['a']))
  await runOk(`yield* task('add', function* () { yield view.add('/g/cut/main', ['c']) })`)
  await until('the next move', () => sels(ev).length === 4)
  assert.deepEqual(last(ev), picked(['a']), 'c does not come back')
  // Back is a new stream at an older view.
  const old = await pageAt(viewUrl('cut', v.all), 'cut')
  assert.deepEqual(sels(old), [picked(['a'])], 'and not at an older view that has it')
  await closeAll(ev, old)
})

test('each graph has its own value: cam.go shows that of the other graph, and Back shows that of the first one again', async () => {
  const from = await chain('go1'), to = await chain('go2')
  const url = placeUrl('go1', `main/:${from.again}`), ev = await pageAt(url, 'go')
  await postSel(url, { session: 'websession-go', ...picked(['a', 'b']) })
  await runOk(`return yield cam.go('/g/go1/main', '/g/go2/main', { session: 'websession-go' })`)
  await until('the go', () => sels(ev).length === 3)
  assert.deepEqual(last(ev), picked(), 'the node a of go2 is another node')
  await postSel(placeUrl('go2', `main/:${to.again}`), { session: 'websession-go', ...picked(['c']) })
  await until('the echo', () => sels(ev).length === 4)
  await closeAll(ev)
  const back = await pageAt(url, 'go')
  assert.deepEqual(sels(back), [picked(['a', 'b'])])
  await closeAll(back)
})

test('cam.select sets the page that it names, a loop over the rows of cam.selection sets each page, the run result carries the rows that are not empty, and no selection is a write of the graph', async () => {
  const v = await chain('op'), main = `/g/op/main/:${v.again}`
  const history = () => runOk(`return (yield g.history('/g/op')).length`)
  const before = await history()
  assert.deepEqual(await selectionOf('/g/op/main'), [], 'no open page')
  assert.deepEqual(await selectAt('/g/op/main', 'x', { nodes: ['a'] }), [])
  const x = await pageAt(placeUrl('op', `main/:${v.again}`), 'x'), y = await pageAt(placeUrl('op', `main/:${v.again}`), 'y')
  const other = await pageAt(viewUrl('op', v.less), 'z')
  assert.equal((await runAll(`return yield g.count('/g/op')`)).selection, undefined, 'nothing is selected: no key')
  const rows = [by('x', ['a', 'c'], ['bc']), by('y', ['a', 'c'], ['bc'])].map(r => ({ session: r.session, view: v.again, page: 'open', nodes: r.nodes, edges: r.edges }))
  assert.deepEqual(await selectAt('/g/op/main', 'x', { nodes: ['b'] }), [{ ...rows[0], ...picked(['b']) }], 'one row: the page of x')
  assert.deepEqual((await selectionOf('/g/op/main')).map(r => r.nodes), [['b'], []], 'the page of y keeps its selection')
  assert.deepEqual(await selectAt('/g/op/main', 'nobody', { nodes: ['a'] }), [], 'no page has this web session')
  assert.deepEqual(await selectAt('/g/op/main', 'z', { nodes: ['a'] }), [], 'the page of this web session is at another place')
  assert.deepEqual(await runOk(`const got = [], open = yield cam.selection('/g/op/main'); for (const { session } of open) got.push(...yield cam.select('/g/op/main', { session, nodes: ['c', 'a', 'gone'], edges: ['bc'] })); return got`), rows)
  await until('the events', () => sels(x).length === 3 && sels(y).length === 2)
  assert.deepEqual([last(x), last(y), sels(other).length], [picked(['a', 'c'], ['bc']), picked(['a', 'c'], ['bc']), 1], 'a page with no name is not at /g/op/main')
  const carried = rows.map(r => ({ path: main, ...r, nodes: r.nodes.length, edges: r.edges.length }))
  assert.deepEqual((await runAll(`return yield g.count('/g/op')`)).selection, carried)
  const failed = JSON.parse((await a.call('run', { code: `yield g.count('/g/op'); throw new Error('x')` })).content[0].text)
  assert.deepEqual(failed.selection, carried, 'a failed run has the key too')
  // One place, and the view of each page cuts for that page.
  assert.deepEqual(await selectAt(`/g/op/:${v.less}`, 'z', { nodes: ['b', 'c'] }), [{ session: 'websession-z', view: v.less, page: 'open', ...picked(['b']) }])
  assert.equal(await history(), before, 'g.history has no selection')
  for (const code of [
    `yield* task('t', function* () { yield cam.select('/g/op/main', { session: 'websession-x' }) })`,
    `yield* task('t', function* () { yield cam.selection('/g/op/main') })`,
    `return yield cam.select('/g/op/:999999', { session: 'websession-x' })`,
    `return yield cam.selection('/g/post/:${v.all}')`,
  ]) assert.ok((await a.call('run', { code })).isError, code)
  await closeAll(x, y, other)
})

test('a page that is away: its row, cam.select on it, the run result, no picture of it, and the value that a new stream gets', async () => {
  const v = await chain('away'), main = `/g/away/main/:${v.again}`, url = placeUrl('away', `main/:${v.again}`)
  const row = (nodes, edges) => ({ session: 'websession-away', view: v.again, page: 'away', ...picked(nodes, edges) })
  const ev = await pageAt(url, 'away'), empty = await pageAt(url, 'empty')
  assert.deepEqual(await selectAt(`/g/away/:${v.less}`, 'away', { nodes: ['a'] }), [], 'no page and no away row is at that view: no row')
  await postSel(url, { session: 'websession-away', ...picked(['a', 'c'], ['bc']) })
  await until('the echo', () => sels(ev).length === 2)
  await closed('/g/away/main', ev, empty)
  // A web session with no kept value has no row.
  assert.deepEqual(await selectionOf('/g/away/main'), [row(['a', 'c'], ['bc'])])
  assert.deepEqual(await selectionOf(main), [row(['a', 'c'], ['bc'])])
  assert.deepEqual(await selectionOf(`/g/away/main/:${v.all}`), [], 'not the view of the last stream')
  assert.deepEqual(await selectionOf(`/g/away/:${v.again}`), [], 'the last stream had a name')
  assert.deepEqual((await runOk(`return yield view.pages('/g/away')`)), [], 'view.pages has open pages only')
  assert.deepEqual((await runAll(`return yield g.count('/g/away')`)).selection, [{ path: main, ...row(['a', 'c'], ['bc']), nodes: 2, edges: 1 }], 'counts, not ids')
  assert.deepEqual(await selectAt('/g/away/main', 'empty', { nodes: ['b'] }), [], 'an away page with no kept value')
  assert.deepEqual(await selectionOf(main), [row(['a', 'c'], ['bc'])], 'the away row of another web session does not change')
  assert.deepEqual(await selectAt('/g/away/main', 'away', { nodes: ['b', 'gone'] }), [row(['b'])], 'cut to the last view')
  assert.deepEqual(await selectionOf(main), [row(['b'])])
  const shot = () => runOk(`return yield cam.snapshot('/g/away/main', { session: 'websession-away' })`)
  assert.deepEqual(await shot(), { kind: 'noPage', session: 'websession-away' }, 'the session of an away row has no page for a picture')
  const back = await pageAt(url, 'away')
  assert.deepEqual(sels(back), [picked(['b'])])
  assert.deepEqual(await selectionOf(main), [{ ...row(['b']), page: 'open' }], 'one row, and it is open')
  const asks = shot()
  await until('the request for a picture', () => back.all().some(e => e.kind === 'snapshot'))
  await closed('/g/away/main', back)
  assert.deepEqual(await asks, { kind: 'closed', session: 'websession-away' }, 'the page that came back got the request')
  // An empty value ends the away row.
  assert.deepEqual(await selectAt(main, 'away', {}), [row()])
  assert.deepEqual(await selectionOf(main), [])
})

test('a web session is open in one graph and away in another', async () => {
  const g = await chain('here'), h = await chain('there')
  const gAt = `/g/here/main/:${g.again}`, hAt = `/g/there/main/:${h.again}`
  const first = await pageAt(placeUrl('here', `main/:${g.again}`), 'two-graphs')
  await selectAt(gAt, 'two-graphs', { nodes: ['a'] })
  await until('the event', () => sels(first).length === 2)
  await closed(gAt, first)
  const second = await pageAt(placeUrl('there', `main/:${h.again}`), 'two-graphs')
  await selectAt(hAt, 'two-graphs', { nodes: ['b'] })
  await until('the event of the other graph', () => sels(second).length === 2)
  const who = { session: 'websession-two-graphs' }
  assert.deepEqual(await selectionOf(gAt), [{ ...who, view: g.again, page: 'away', ...picked(['a']) }])
  assert.deepEqual(await selectionOf(hAt), [{ ...who, view: h.again, page: 'open', ...picked(['b']) }])
  // cam.go takes the stream to another graph with no close: the web session is then away from the graph that it left.
  await runOk(`return yield cam.go('/g/there/main', '/g/here/main', { session: 'websession-two-graphs' })`)
  await until('the go', () => sels(second).length === 3)
  assert.deepEqual(last(second), picked(['a']))
  assert.deepEqual(await selectionOf(hAt), [{ ...who, view: h.again, page: 'away', ...picked(['b']) }])
  await closeAll(second)
})

test('two streams of one web session at two views: the away row has the view of the stream that closed last', async () => {
  const v = await chain('order'), at = view => `/g/order/:${view}`
  const older = await pageAt(viewUrl('order', v.all), 'order')
  await selectAt(at(v.all), 'order', { nodes: ['a'] })
  const newer = await pageAt(viewUrl('order', v.less), 'order')
  await closed(at(v.less), newer)
  await closed(at(v.all), older)
  assert.deepEqual(await selectionOf(at(v.all)), [{ session: 'websession-order', view: v.all, page: 'away', ...picked(['a']) }])
  assert.deepEqual(await selectionOf(at(v.less)), [])
})

test('two streams of one web session, as a copied tab has: cam.select gives a row for each stream at the place, and the stream at another view gets the value too', async () => {
  const v = await chain('copy'), at = view => `/g/copy/:${view}`
  const first = await pageAt(viewUrl('copy', v.all), 'copy'), second = await pageAt(viewUrl('copy', v.all), 'copy')
  const other = await pageAt(viewUrl('copy', v.less), 'copy')
  const row = { session: 'websession-copy', view: v.all, page: 'open', ...picked(['b', 'c']) }
  assert.deepEqual(await selectAt(at(v.all), 'copy', { nodes: ['b', 'c'] }), [row, row])
  await until('the events', () => [first, second].every(ev => last(ev).nodes.length === 2) && last(other).nodes.length === 1)
  assert.deepEqual([first, second, other].map(last), [picked(['b', 'c']), picked(['b', 'c']), picked(['b'])])
  await closeAll(first, second, other)
})

test('a selection ends with the server process', async () => {
  const v = await chain('proc')
  const start = async (extra) => {
    const c = session(DATA, extra)
    await c.init()
    const url = placeUrl('proc', `:${v.all}`, urlOf(await c.call('view', { graph: 'proc', view: v.all })))
    return { c, url }
  }
  const one = await start()
  const ev = await pageAt(one.url, 'proc')
  await selectAt(`/g/proc/:${v.all}`, 'proc', { nodes: ['b'] }, one.c)
  await until('the event', () => sels(ev).length === 2)
  await closeAll(ev)
  one.c.end()
  const two = await start()
  const next = await pageAt(two.url, 'proc')
  assert.deepEqual(sels(next), [picked()])
  await closeAll(next)
  two.c.end()
})

test('the values of a web session go some time after its last stream closed, and not while one is open', async () => {
  const v = await chain('ttl'), at = `/g/ttl/:${v.all}`
  const c = session(DATA, { QUIVER_SELECTION_KEEP_MS: '1500' })
  await c.init()
  const url = placeUrl('ttl', `:${v.all}`, urlOf(await c.call('view', { graph: 'ttl', view: v.all })))
  const gone = async (...evs) => { await closeAll(...evs); await until('the end of the streams', async () => !(await openRows(at, c)).length) }
  let ev = await pageAt(url, 'ttl')
  await selectAt(at, 'ttl', { nodes: ['b'] }, c)
  await gone(ev)
  ev = await pageAt(url, 'ttl')
  assert.deepEqual(sels(ev), [picked(['b'])], 'a reload inside the time')
  await sleep(2500)
  const second = await pageAt(url, 'ttl')
  assert.deepEqual(sels(second), [picked(['b'])], 'the time does not run while a stream is open')
  await gone(ev, second)
  await sleep(2500)
  assert.deepEqual(await selectionOf(at, c), [], 'no away row after the keep time')
  ev = await pageAt(url, 'ttl')
  assert.deepEqual(sels(ev), [picked()])
  await closeAll(ev)
  c.end()
})

test('GET /node and GET /edge: the details at the version of the view, and 404 for an item that the view does not have', async () => {
  await runOk(`yield* task('d', function* () {
    yield g.addGraph('/g/det')
    yield g.addNodes('/g/det', [{ id: 'a', labels: ['P', 'Q'], props: { age: 3, tags: ['x'] } }, { id: 'b' }, { id: 'c' }, { id: 'out' }])
    yield g.addEdges('/g/det', [{ id: 'e1', src: 'a', tgt: 'b', label: 'knows', props: { since: 2 } }, { id: 'e2', src: 'c', tgt: 'a' }, { id: 'e3', ends: ['a', 'a'] }, { id: 'e4', src: 'a', tgt: 'out' }])
    yield view.show('/g/det/main', ['a', { id: 'b', title: 'Bee' }, 'c'])
  })`)
  const v = await newestOf('det', 'main'), url = placeUrl('det', `main/:${v}`)
  const get = async (kind, id) => { const r = await request(`${sub(url, kind)}&id=${encodeURIComponent(id)}`); return r.status === 200 ? JSON.parse(r.body) : r.status }
  // A later write does not change what the view shows.
  await runOk(`yield* task('later', function* () { yield g.setNodeProps('/g/det', [['a', { set: { age: 4 } }]]); yield g.removeEdges('/g/det', ['e2']); yield g.addEdges('/g/det', [{ id: 'e5', src: 'a', tgt: 'c' }]) })`)
  assert.deepEqual(await get('node', 'a'), {
    kind: 'node', id: 'a', title: 'a', labels: ['P', 'Q'], props: { age: 3, tags: ['x'] },
    edges: [
      { id: 'e1', label: { tag: 'some', value: 'knows' }, direction: { kind: 'out' }, other: { id: 'b', title: 'Bee' } },
      { id: 'e2', label: { tag: 'none' }, direction: { kind: 'in' }, other: { id: 'c', title: 'c' } },
      { id: 'e3', label: { tag: 'none' }, direction: { kind: 'undirected' }, other: { id: 'a', title: 'a' } },
    ], more: 0, outside: 1,
  })
  assert.deepEqual(await get('edge', 'e1'), { kind: 'edge', id: 'e1', title: 'knows', label: { tag: 'some', value: 'knows' }, props: { since: 2 }, direction: { kind: 'directed' }, ends: [{ id: 'a', title: 'a' }, { id: 'b', title: 'Bee' }] })
  assert.equal((await get('edge', 'e2')).direction.kind, 'directed', 'the view still has the edge that the head removed')
  for (const [kind, id] of [['node', 'out'], ['node', 'nope'], ['node', ''], ['node', 'x'.repeat(2000)], ['edge', 'e4'], ['edge', 'e5'], ['edge', 'nope']])
    assert.equal(await get(kind, id), 404, `${kind} ${id.slice(0, 8)}`)
  assert.equal(await status(`${sub(url, 'node').replace(/\?t=.*/, '?t=bad')}&id=a`), 403)
  await runOk(`yield* task('hub', function* () { yield g.addGraph('/g/hub'); yield g.addNodes('/g/hub', [{ id: 'h' }]); const n = Array.from({ length: 205 }, (_, i) => 'n' + String(i).padStart(3, '0')); yield g.addNodes('/g/hub', n.map(id => ({ id }))); yield g.addEdges('/g/hub', n.map(id => ({ id: 'e' + id, src: 'h', tgt: id }))); yield view.show('/g/hub/main', ['h', ...n]) })`)
  const hub = JSON.parse((await request(`${sub(placeUrl('hub', `main/:${await newestOf('hub', 'main')}`), 'node')}&id=h`)).body)
  assert.deepEqual([hub.edges.length, hub.more, hub.outside], [200, 5, 0])
})
