// Daemon tests of quiver: the event stream of a page follows the moves of its name (the event at), and cam.go.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { end, sleep, until } from '../harness.mjs'
import { sub, atsOf, placeOfAt, nodesOfData, closeAll } from './harness.mjs'
import { g1 } from './g1.mjs'

// The world of this file: before makes it, and each test reads it.
let tmp, request, events, noView, a, b, placeUrl, runOk, runAll, newestOf, main, older, foreign
before(async () => {
  ;({ tmp, request, events, noView, a, b, placeUrl, runOk, runAll, newestOf, main } = await g1())
  // An older view of g1 main, and a view of another graph (gy).
  older = main
  await runOk(`yield* task('gy', function* () { yield g.addGraph('/g/gy'); yield view.show('/g/gy/main', []) })`)
  foreign = await newestOf('gy', 'main')
  await runOk(`yield* task('newer', function* () { yield view.refresh('/g/g1/main') })`)
})
after(end)

test('a move of the name takes the streams at the newest view to the new view, with a name or with none; the other streams stay and get the new newest view', async () => {
  const m0 = await newestOf('g1', 'main')
  const atHead = events(sub(placeUrl('g1', `main/:${m0}`), 'events')), alone = events(sub(placeUrl('g1', `:${m0}`), 'events'))
  const gy = events(sub(placeUrl('gy', `main/:${foreign}`), 'events'))
  await until('the first events', () => atHead.ats().length && alone.ats().length && gy.ats().length)
  const m1 = await runOk(`return yield* task('r1', function* () { return yield view.refresh('/g/g1/main') })`)
  await until('the move', () => atHead.ats().length === 2)
  // A page that the human left at m0 with Back: its stream opens at its URL.
  const back = events(sub(placeUrl('g1', `main/:${m0}`), 'events')), aloneBack = events(sub(placeUrl('g1', `:${m0}`), 'events'))
  await until('its first event', () => back.ats().length && aloneBack.ats().length)
  const m2 = await runOk(`return yield* task('r2', function* () { return yield view.refresh('/g/g1/main') })`)
  await until('the second move', () => atHead.ats().length === 3 && back.ats().length === 2 && alone.ats().length === 3 && aloneBack.ats().length === 2)
  assert.deepEqual(atsOf(atHead), [['main', m0, m0], ['main', m1, m1], ['main', m2, m2]], 'the page at the newest view follows the name')
  assert.deepEqual(atHead.ats().map(e => e.id), [`main/${m0}/1`, `main/${m1}/1`, `main/${m2}/1`])
  assert.deepEqual(atsOf(back), [['main', m0, m1], ['main', m0, m2]], 'a page at an older view stays, and learns the newest view')
  assert.deepEqual(back.ats().map(e => e.id), [`main/${m0}/0`, `main/${m0}/0`])
  assert.deepEqual(atsOf(alone), [[null, m0, m0], [null, m1, m1], [null, m2, m2]], 'a page with no name at the newest view follows: the write on the name makes a child of its view')
  assert.deepEqual(alone.ats().map(e => e.id), [`/${m0}/1`, `/${m1}/1`, `/${m2}/1`])
  assert.deepEqual(atsOf(aloneBack), [[null, m0, m1], [null, m0, m2]], 'a page with no name at an older view stays, and learns the newest view')
  assert.deepEqual(atsOf(gy), [['main', foreign, foreign]], 'a page of another graph gets nothing')
  await closeAll(atHead, alone, gy, back, aloneBack)
})

test('a write on a name at an older view takes the streams of the name at that view, and no other stream', async () => {
  const look = (at, color) => runOk(`return yield* task('look', function* () { return yield view.look(${JSON.stringify(at)}, { nodes: [{ id: 'a', color: '${color}' }] }) })`)
  await runOk(`yield* task('gf', function* () { yield g.addGraph('/g/gf'); yield g.addNodes('/g/gf', [{ id: 'a' }]); yield view.show('/g/gf/main', ['a']) })`)
  const f0 = await newestOf('gf', 'main'), f1 = await look('/g/gf/main', '#111'), f2 = await look('/g/gf/main', '#222')
  const open = (seg, lastId) => events(sub(placeUrl('gf', seg), 'events'), { lastId })
  const all = async (why, n, ...evs) => until(why, () => evs.every(ev => ev.ats().length === n))
  const atHead = open(`main/:${f2}`), back = open(`main/:${f0}`), mid = open(`main/:${f1}`), alone = open(`:${f0}`)
  await all('the first events', 1, atHead, back, mid, alone)
  // As the human who pressed Back to f0 and said "start from here": the new view is a child of f0, and main moves to it.
  const f3 = await look(`/g/gf/main/:${f0}`, '#333')
  await all('the write from f0', 2, atHead, back, mid, alone)
  assert.deepEqual(atsOf(back), [['main', f0, f2], ['main', f3, f3]], 'the page at the view that the write started from goes to the new view')
  assert.deepEqual(atsOf(atHead), [['main', f2, f2], ['main', f2, f3]], 'the page at the newest view stays: the new view was not made from its view')
  assert.deepEqual(atsOf(mid), [['main', f1, f2], ['main', f1, f3]], 'a page at another older view stays')
  assert.deepEqual(atsOf(alone), [[null, f0, f2], [null, f0, f3]], 'a page with no name that was behind stays')
  // One task makes two views: a child of f1, then a child of that child. The page at f1 goes to the last one.
  const f5 = await runOk(`return yield* task('two', function* () { yield view.look('/g/gf/main/:${f1}', { nodes: [{ id: 'a', color: '#444' }] }); return yield view.layout('/g/gf/main') })`)
  await all('the two writes from f1', 3, atHead, back, mid)
  assert.deepEqual(atsOf(mid).at(-1), ['main', f5, f5], 'the page at f1 follows the chain of the views that the task made')
  assert.deepEqual(atsOf(back).at(-1), ['main', f3, f5], 'the page at the newest view stays')
  assert.deepEqual(atsOf(atHead).at(-1), ['main', f2, f5])
  // view.name to a view that exists is not a write from a view: the page at the newest view goes with the name, as before.
  await runOk(`yield* task('reset', function* () { yield view.name('/g/gf/main/:${f0}') })`)
  await all('the move of the name', 4, atHead, back, mid)
  assert.deepEqual(atsOf(mid).at(-1), ['main', f0, f0], 'the page at the newest view goes with the name')
  assert.deepEqual(atsOf(back).at(-1), ['main', f3, f0])
  assert.deepEqual(atsOf(atHead).at(-1), ['main', f2, f0])
  // The name is at f0 now, an older view with a smaller id than f3. A write from f3 takes the page at f3, and the page
  // at the newest view (f0) stays: the id of a view says nothing about the history of the name.
  const f6 = await look(`/g/gf/main/:${f3}`, '#666')
  await all('the write from f3', 5, atHead, back, mid)
  assert.deepEqual(atsOf(back).at(-1), ['main', f6, f6], 'the page at f3, a view with a larger id than the newest view')
  assert.deepEqual(atsOf(mid).at(-1), ['main', f0, f6], 'the page at the newest view stays')
  // A write on a view with no name moves no name. view.name to that view later is a move of the name, not a write from
  // f2: the page at the newest view goes with the name, and the page at f2 stays.
  const f7 = await look(`/g/gf/:${f2}`, '#777')
  await sleep(300)
  assert.equal(atsOf(atHead).length, 5, 'no name moved')
  await runOk(`yield* task('name', function* () { yield view.name('/g/gf/main/:${f7}') })`)
  await all('the move of the name to f7', 6, atHead, back, mid)
  assert.deepEqual(atsOf(back).at(-1), ['main', f7, f7], 'the page at the newest view goes with the name')
  assert.deepEqual(atsOf(atHead).at(-1), ['main', f2, f7], 'the page at the parent of f7 stays: f7 existed before the move')
  // A stream that opens again gets the same result as a stream that stayed open. Both pages lose their streams, a write
  // from f2 moves the name, and each browser opens its stream again with the SSE id of its last event.
  const [idHead, idBack] = [atHead, back].map(ev => ev.ats().at(-1).raw)
  await closeAll(atHead, back)
  const f8 = await look(`/g/gf/main/:${f2}`, '#888'), f9 = await look('/g/gf/main', '#999')
  const againHead = open(`main/:${f2}`, idHead), againBack = open(`main/:${f7}`, idBack)
  await all('the streams open again', 1, againHead, againBack)
  assert.ok(f9 > f8)
  assert.deepEqual(atsOf(againHead), [['main', f9, f9]], 'the page at f2, where the write started, is at the newest view')
  assert.deepEqual(atsOf(againBack), [['main', f7, f9]], 'the page that was at the newest view stays: the new views were not made from its view')
  // While a stream is closed, the name moves to a view that exists, and a write on the name follows in a second task.
  // The page was at the newest view, so it goes with each move: the server applies the moves one at a time.
  const idNewest = againHead.ats().at(-1).raw
  await closeAll(againHead)
  await runOk(`yield* task('reset', function* () { yield view.name('/g/gf/main/:${f0}') })`)
  const fa = await look('/g/gf/main', '#aaa')
  const third = open(`main/:${f9}`, idNewest)
  await all('the stream opens a third time', 1, third)
  assert.deepEqual(atsOf(third), [['main', fa, fa]], 'the page that was at the newest view went with the name to f0, and with the write to the new view')
  await all('the two moves', 3, againBack)
  assert.deepEqual(atsOf(againBack).at(-1), ['main', f7, fa], 'a page that was at no view of the moves stays')
  // A name that was dropped: a write from the view of a page makes the name again and takes the page.
  await runOk(`yield* task('drop', function* () { yield view.drop('/g/gf/main') })`)
  await all('the drop', 2, third)
  assert.deepEqual(atsOf(third).at(-1), ['main', fa, null])
  const fb = await runOk(`return yield* task('again', function* () { return yield view.show('/g/gf/main/:${f7}', ['a']) })`)
  await all('the name is made again', 3, third)
  await all('the name is made again', 5, againBack)
  assert.deepEqual(atsOf(againBack).at(-1), ['main', fb, fb], 'the page at f7 goes to the new view')
  assert.deepEqual(atsOf(third).at(-1), ['main', fa, fb], 'the page at another view stays')
  await closeAll(mid, alone, third, againBack)
})

test('a page follows the moves of another session, and a page with no name follows a task of it that only made a view', async () => {
  await runOk(`yield* task('gb', function* () { yield g.addGraph('/g/gb'); yield view.name('/g/gb/main/:' + (yield view.make('/g/gb'))) })`, b)
  const b0 = await newestOf('gb', 'main')
  const ev = events(sub(placeUrl('gb', `main/:${b0}`), 'events')), alone = events(sub(placeUrl('gb', `:${b0}`), 'events'))
  await until('the first events', () => ev.ats().length && alone.ats().length)
  const b1 = await runOk(`return yield* task('r', function* () { return yield view.refresh('/g/gb/main') })`, b)
  await until('the move of session b', () => ev.ats().length === 2 && alone.ats().length === 2)
  assert.deepEqual(atsOf(ev), [['main', b0, b0], ['main', b1, b1]])
  const d = await runOk(`return yield* task('detached', function* () { return yield view.refresh('/g/gb/:${b1}') })`, b)
  await until('the view of session b', () => alone.ats().length === 3)
  assert.deepEqual(atsOf(alone), [[null, b0, b0], [null, b1, b1], [null, d, d]], 'the task changed no graph, and the watcher still finds its view')
  assert.deepEqual(atsOf(ev), [['main', b0, b0], ['main', b1, b1]], 'the name did not move')
  await closeAll(ev, alone)
})

test('cam.fly with a box sends the box to each page of the web session, with no zoom: the page computes the zoom for its own window', async () => {
  await runOk(`yield* task('gq', function* () { yield g.addGraph('/g/gq'); yield g.addNodes('/g/gq', [{ id: 'a' }, { id: 'b' }]); yield view.show('/g/gq/main', [{ id: 'a', radius: 2 }, 'b']); yield view.place('/g/gq/main', [['a', 0, 0], ['b', 10, 4]]) })`)
  const at = await newestOf('gq', 'main')
  // A copied tab: two pages with one web session.
  const [one, two] = [1, 2].map(() => events(`${sub(placeUrl('gq', `main/:${at}`), 'events')}&s=session-1`))
  await until('the first events', () => one.ats().length && two.ats().length)
  const r = await runOk(`const box = (yield view.bounds('/g/gq/main')).value
    return { box, fly: yield cam.fly('/g/gq/main', { session: 'session-1', box }), jump: yield cam.fly('/g/gq/main', { session: 'session-1', box: { x0: 1, y0: 1, x1: 1, y1: 1 }, ms: 0 }) }`)
  assert.deepEqual(r, { box: { x0: -2, y0: -2, x1: 10, y1: 4 }, fly: { pages: 2 }, jump: { pages: 2 } })
  const flies = ev => ev.all().filter(e => e.kind === 'fly')
  await until('the flies', () => flies(one).length === 2 && flies(two).length === 2)
  for (const ev of [one, two]) assert.deepEqual(flies(ev), [{ kind: 'fly', to: 'box', box: { x0: -2, y0: -2, x1: 10, y1: 4 }, ms: 700 }, { kind: 'fly', to: 'box', box: { x0: 1, y0: 1, x1: 1, y1: 1 }, ms: 0 }])
  await closeAll(one, two)
})

test('in one run, each commit moves the streams before the next op: a write, then view.pages, cam.go and cam.fly see the new view', async () => {
  await runOk(`yield* task('gr', function* () { yield g.addGraph('/g/gr'); yield g.addNodes('/g/gr', [{ id: 'a' }, { id: 'b' }]); yield view.show('/g/gr/main', ['a']) })`)
  const r0 = await newestOf('gr', 'main')
  const ev = events(`${sub(placeUrl('gr', `main/:${r0}`), 'events')}&s=session-1`)
  await until('the first event', () => ev.ats().length)
  const r = await runOk(`const w = yield* task('add', function* () { return yield view.add('/g/gr/main', ['b']) })
    const pages = yield view.pages('/g/gr'), go = yield cam.go('/g/gr/main/:' + w, '/g/gr/main', { session: 'session-1' }), fly = yield cam.fly('/g/gr/main', { session: 'session-1', node: 'b', zoom: 2 })
    return { w, pages, go, fly }`)
  await until('the fly', () => ev.all().some(e => e.kind === 'fly'))
  assert.deepEqual(r.pages, [{ path: `/g/gr/main/:${r.w}`, name: { tag: 'some', value: 'main' }, view: r.w, newest: { tag: 'some', value: r.w }, pages: 1 }])
  assert.deepEqual(r.go, { pages: 1 }, 'the page is at the new view when the go selects it')
  assert.deepEqual(ev.all().map(e => e.kind === 'at' ? ['at', e.view] : [e.kind]), [['at', r0], ['selection'], ['at', r.w], ['selection'], ['at', r.w], ['selection'], ['fly']],
    'the move comes before the go and the fly')
  // A page at the newest view follows each move of one run in order: a move back to its view, then a move on.
  const r2 = await runOk(`return yield* task('far', function* () { return yield view.refresh('/g/gr/main') })`)
  await until('the move', () => ev.ats().at(-1).view === r2)
  const back = events(sub(placeUrl('gr', `main/:${r.w}`), 'events'))
  await until('its first event', () => back.ats().length)
  const r3 = await runOk(`yield* task('back', function* () { yield view.name('/g/gr/main/:${r.w}') })
    return yield* task('on', function* () { return yield view.refresh('/g/gr/main') })`)
  await until('the moves', () => back.ats().at(-1).view === r3)
  assert.deepEqual(atsOf(back), [['main', r.w, r2], ['main', r.w, r.w], ['main', r3, r3]])
  await closeAll(ev, back)
})

test('a stream that opens again with a Last-Event-ID starts at its place, and a page with no name at the newest view when it was at the newest view', async () => {
  const head = await newestOf('g1', 'main'), url = sub(placeUrl('g1', `:${older}`), 'events')
  const first = events(url)
  await until('the commit of an event', () => first.ats().length)
  const now = first.ats()[0].raw.split('/').at(-1)
  await closeAll(first)
  for (const [lastId, want, why] of [
    [`main/${head}/1/${now}`, ['main', head, head], 'a page of a name, and no move since its commit: it stays'],
    [`main/${older}/0/${now}`, ['main', older, head], 'a page of a name at an older view stays at its view'],
    [`/${head}/1/${now}`, [null, head, head], 'a place with no name'],
    [`/${older}/1/${now}`, [null, head, head], 'a place with no name that was at the newest view: it goes to the newest view after its view now'],
    [`/${older}/0/${now}`, [null, older, head], 'a place with no name that was not: it stays at its view'],
    ['garbage', [null, older, head], 'a header that is not a place: the URL'],
    [`main/${head}/1`, [null, older, head], 'an id with no commit is not a place: the URL'],
    [`v/${older}/0/${now}`, [null, older, head], 'v is not a name'],
    [`main/${foreign}/1/${now}`, ['main', foreign, foreign], 'a view of another graph: a cam.go sent the page there, and the browser opens the stream again at its first URL'],
  ]) {
    const ev = events(url, { lastId })
    await until('the first event', () => ev.ats().length)
    assert.deepEqual(atsOf(ev), [want], why)
    assert.equal(ev.ats()[0].graph, want[1] === foreign ? 'gy' : 'g1', why)
    await closeAll(ev)
  }
})

test('an undo moves the name to a copy of the older view, and a page at the newest view follows it', async () => {
  const before = await newestOf('g1', 'main')
  const ev = events(sub(placeUrl('g1', `main/:${before}`), 'events')), alone = events(sub(placeUrl('g1', `:${before}`), 'events'))
  await until('the first event', () => ev.ats().length && alone.ats().length)
  const fresh = await runOk(`return yield* task('r3', function* () { return yield view.refresh('/g/g1/main') })`)
  await runOk(`return yield g.undo('/g/g1')`)
  const copy = await newestOf('g1', 'main')
  await until('the undo', () => ev.ats().length === 3 && alone.ats().length === 3)
  assert.ok(copy > fresh, `a new view id: ${copy}`)
  assert.deepEqual(atsOf(ev), [['main', before, before], ['main', fresh, fresh], ['main', copy, copy]])
  assert.deepEqual(atsOf(alone), [[null, before, before], [null, fresh, fresh], [null, copy, copy]], 'a page with no name follows the undo too')
  const nodes = async id => nodesOfData(JSON.parse((await request(sub(placeUrl('g1', `:${id}`), 'data'))).body))
  assert.deepEqual(await nodes(copy), await nodes(before), 'the copy shows what the older view showed')
  await closeAll(ev, alone)
})

test('a page with no name follows the newest descendant of its view: a sibling branch is not newer, and view.name does not take it', async () => {
  await runOk(`yield* task('g2', function* () { yield g.addGraph('/g/g2'); const w = yield view.show('/g/g2/main', []); yield view.name('/g/g2/other/:' + w) })`)
  const w0 = await newestOf('g2', 'main')
  const alone = events(sub(placeUrl('g2', `:${w0}`), 'events'))
  await until('the first event', () => alone.ats().length)
  const o1 = await runOk(`return yield* task('o', function* () { return yield view.refresh('/g/g2/other') })`)
  await until('the write on other', () => alone.ats().length === 2)
  const m1 = await runOk(`return yield* task('m', function* () { return yield view.refresh('/g/g2/main') })`)
  const late = events(sub(placeUrl('g2', `:${w0}`), 'events'))
  await until('its first event', () => late.ats().length)
  assert.deepEqual(atsOf(alone), [[null, w0, w0], [null, o1, o1]], 'it follows the child o1, and m1 on the other branch is not newer than o1')
  assert.deepEqual(atsOf(late), [[null, w0, m1]], 'a page opened at w0 later: the newest descendant of w0')
  const w2 = await runOk(`return yield* task('n', function* () { return yield view.make('/g/g2') })`)
  const shared = events(sub(placeUrl('g2', `:${w2}`), 'events'))
  await until('its first event', () => shared.ats().length)
  await runOk(`yield* task('name', function* () { yield view.name('/g/g2/other/:${w2}') })`)
  const d = await runOk(`return yield* task('detached', function* () { return yield view.refresh('/g/g2/:${w2}') })`)
  await until('the write on the id', () => shared.ats().length === 2)
  assert.deepEqual(atsOf(shared), [[null, w2, w2], [null, d, d]], 'view.name gives no event; a write on the id makes a child')
  await closeAll(alone, late, shared)
})

test('a drop of the name gives the head dropped to a page of the name; a page of its view with no name stays at its view', async () => {
  await runOk(`yield* task('gd', function* () { yield g.addGraph('/g/gd'); yield view.show('/g/gd/main', []) })`)
  const d0 = await newestOf('gd', 'main')
  const named = events(sub(placeUrl('gd', `main/:${d0}`), 'events')), alone = events(sub(placeUrl('gd', `:${d0}`), 'events'))
  await until('the first events', () => named.ats().length && alone.ats().length)
  await runOk(`yield* task('drop', function* () { yield view.drop('/g/gd/main') })`)
  await until('the drop', () => named.ats().length === 2)
  assert.deepEqual(atsOf(named), [['main', d0, d0], ['main', d0, null]])
  assert.equal(named.ats()[1].id, `main/${d0}/0`)
  assert.deepEqual(named.ats()[1], { kind: 'at', form: 'nameAt', graph: 'gd', name: 'main', view: d0, head: 'dropped', id: `main/${d0}/0` }, 'an event of a dropped name has no newest field')
  assert.deepEqual(atsOf(alone), [[null, d0, d0]], 'a drop does not change the chain: no event')
  assert.ok(await noView(placeUrl('gd', 'main')), 'the bare name of a dropped name: 404')
  await runOk(`return yield g.undo('/g/gd')`)
  const copy = await newestOf('gd', 'main')
  await until('the undo', () => named.ats().length === 3 && alone.ats().length === 2)
  assert.deepEqual(atsOf(named), [['main', d0, d0], ['main', d0, null], ['main', copy, copy]], 'the undo made the copy from the view of the page: the page goes to the copy')
  assert.deepEqual(atsOf(alone), [[null, d0, d0], [null, copy, copy]], 'the copy is a child of the view where the name was dropped')
  await closeAll(named, alone)
})

test('the result of a run has behind for a page of a graph that the run used that is not at its newest view; view.pages lists the places', async () => {
  const head = await newestOf('g1', 'main')
  assert.equal('behind' in await runAll(`return yield g.count('/g/g1')`), false, 'no page: no behind key')
  const atHead = events(sub(placeUrl('g1', `main/:${head}`), 'events'))
  const late = [events(sub(placeUrl('g1', `main/:${older}`), 'events')), events(sub(placeUrl('g1', `main/:${older}`), 'events'))]
  await until('the first events', () => [atHead, ...late].every(ev => ev.ats().length))
  const row = { graph: 'g1', path: `/g/g1/main/:${older}`, name: { tag: 'some', value: 'main' }, view: older, newest: { tag: 'some', value: head }, pages: 2 }
  const r = await runAll(`return yield g.count('/g/g1')`)
  assert.deepEqual(r.behind, [row], 'one row for the place of the two pages')
  assert.deepEqual(Object.keys(r), ['behind', 'result', 'logs'])
  assert.equal('behind' in await runAll(`return yield g.count('/g/gy')`), false, 'a run that uses only another graph')
  const bad = JSON.parse((await a.call('run', { code: `yield g.count('/g/g1'); throw new Error('stop')` })).content[0].text)
  assert.deepEqual(bad.behind, [row], 'a failed run has behind too')
  await runOk(`yield* task('tmp', function* () { yield view.name('/g/g1/tmp/:${head}') })`)
  assert.deepEqual((await runAll(`return yield g.undo()`)).behind, [row], 'an undo with no graph uses the graphs of the task that it takes back')
  await runOk(`yield* task('two', function* () { yield g.addGraph('/g/gz'); yield view.name('/g/g1/tmp2/:${head}') })
    yield* task('z', function* () { yield g.addNodes('/g/gz', [{ id: 'z' }]) })`)
  const refused = await runAll(`try { yield g.undo('/g/g1') } catch (e) { return e.message }`)
  assert.match(refused.result, /^cannot undo "two"/)
  assert.deepEqual(refused.behind, [row], 'an undo of a graph that commits nothing still uses that graph')
  await runOk(`yield* task('clean', function* () { yield view.drop('/g/g1/tmp2') })`)
  const pages = (await runOk(`return yield view.pages('/g/g1')`)).sort((x, y) => x.view - y.view)
  const { graph, ...place } = row
  assert.deepEqual(pages, [place, { path: `/g/g1/main/:${head}`, name: { tag: 'some', value: 'main' }, view: head, newest: { tag: 'some', value: head }, pages: 1 }])
  await closeAll(...late)
  assert.equal('behind' in await runAll(`return yield g.count('/g/g1')`), false, 'the late pages closed')
  await closeAll(atHead)
})

test('cam.go sends a page to another graph: the page then follows the name of that graph, also after its stream opens again', async () => {
  const head = await newestOf('g1', 'main'), url = `${sub(placeUrl('g1', `main/:${head}`), 'events')}&s=session-1`
  const ev = events(url)
  await until('the first event', () => ev.ats().length)
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }
  assert.equal((await request(sub(placeUrl('g1', `main/:${head}`), 'viewport'), { method: 'POST', body: JSON.stringify({ session: 'session-1', ...box }) })).status, 204)
  const g0 = await newestOf('gy', 'main')
  const r = await runAll(`return yield cam.go('/g/g1/main', '/g/gy/main', { session: 'session-1' })`)
  assert.deepEqual(r.result, { pages: 1 })
  assert.equal('behind' in r, false, 'the page is at the newest view of gy')
  await until('the go', () => ev.ats().length === 2)
  assert.deepEqual(placeOfAt(ev.ats()[1]), { form: 'nameAt', graph: 'gy', name: 'main', view: g0 })
  assert.deepEqual(await runOk(`return yield view.pages('/g/g1')`), [], 'the page left g1')
  assert.deepEqual((await runOk(`return yield view.pages('/g/gy')`)).map(p => [p.path, p.pages]), [[`/g/gy/main/:${g0}`, 1]])
  assert.deepEqual(await runOk(`return yield cam.viewport('/g/gy/main', { session: 'session-1' })`), { tag: 'some', value: box }, 'the stream keeps its viewport')
  await runOk(`yield* task('r', function* () { yield view.refresh('/g/g1/main') })`)
  const g1 = await runOk(`return yield* task('r', function* () { return yield view.refresh('/g/gy/main') })`)
  await until('the move of gy', () => ev.ats().length === 3)
  await sleep(300)
  assert.deepEqual(atsOf(ev).slice(2), [['main', g1, g1]], 'a move of g1 does not reach it, a move of gy does')
  // The browser opens a dropped stream again at the URL that it first had, in g1, with the SSE id of the last event.
  const lastId = ev.ats().at(-1).raw
  assert.match(lastId, /^main\/\d+\/1\/\d+$/, 'the SSE id ends with the commit that the server had seen')
  await closeAll(ev)
  const again = events(url, { lastId })
  await until('its first event', () => again.ats().length)
  assert.deepEqual(placeOfAt(again.ats()[0]), { form: 'nameAt', graph: 'gy', name: 'main', view: g1 }, 'it stays in gy')
  // A go to a place with no name: the page then follows no name. The only op of the run is the cam op, so its places
  // must mark g1 as used for behind to name the page there.
  const back = await runAll(`return yield cam.go('/g/gy/main', '/g/g1/:${older}', { session: 'session-1' })`)
  assert.deepEqual(back.result, { pages: 1 })
  assert.deepEqual(back.behind?.map(b => [b.graph, b.path, b.name]), [['g1', `/g/g1/:${older}`, { tag: 'none' }]], 'the go used g1')
  await until('the go back', () => again.ats().length === 2)
  assert.deepEqual(placeOfAt(again.ats()[1]), { form: 'view', graph: 'g1', view: older })
  await closeAll(again)
})

test('cam.go sends the pages of a web session at a selector to a place, keeps their viewport, and gives the number of pages', async () => {
  const head = await newestOf('g1', 'main')
  await runOk(`yield* task('other', function* () { yield view.name('/g/g1/other/:${older}') })`)
  const [p1, p2, p3] = [`main/:${head}`, `main/:${older}`, `:${older}`].map(seg => events(`${sub(placeUrl('g1', seg), 'events')}&s=session-1`))
  await until('the first events', () => [p1, p2, p3].every(ev => ev.ats().length))
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }
  const post = (seg, o) => request(sub(placeUrl('g1', seg), 'viewport'), { method: 'POST', body: JSON.stringify({ session: 'session-1', ...o }) })
  const seen = () => runOk(`return yield cam.viewport('/g/g1/main', { session: 'session-1' })`)
  for (const [seg, o] of [[`main/:${head}`, box], [`main/:${older}`, { ...box, x: 9 }], [`main/:${head}`, box]]) {
    assert.equal((await post(seg, o)).status, 204)
    assert.deepEqual(await seen(), { tag: 'some', value: o }, 'two pages of one web session at two views of the name: the viewport that came last')
  }
  const go = (from, to) => runOk(`return yield cam.go(${JSON.stringify(`/g/g1/${from}`)}, ${JSON.stringify(`/g/g1/${to}`)}, { session: 'session-1' })`)
  assert.deepEqual(await go(`main/:${older}`, `main/:${head}`), { pages: 1 }, 'name/:id')
  assert.deepEqual(await go(`:${older}`, 'other'), { pages: 1 }, 'a name: its newest view, and the page follows that name')
  assert.deepEqual(await go('main', `other/:${head}`), { pages: 2 }, 'name/:id, for each page of main at any view')
  assert.deepEqual(await go('nobody', `main/:${head}`), { pages: 0 })
  await until('the gos', () => p1.ats().length === 2 && p2.ats().length === 3 && p3.ats().length === 2)
  assert.deepEqual(atsOf(p1), [['main', head, head], ['other', head, older]])
  assert.deepEqual(atsOf(p2), [['main', older, head], ['main', head, head], ['other', head, older]])
  assert.deepEqual(atsOf(p3), [[null, older, head], ['other', older, older]], 'the writes on main made descendants of older, so its newest view is head, also while other is at older')
  assert.deepEqual(await runOk(`return yield cam.viewport('/g/g1/other/:${head}', { session: 'session-1' })`), { tag: 'some', value: box }, 'a go keeps the stream, so it keeps the viewport')
  for (const to of ['/g/g1/:999999', `/g/g1/:${foreign}`, `/g/g1/main/:${foreign}`, '/g/g1/nobody', `/g/g1/v/:${head}`, `/g/nograph/main`]) {
    const r = await a.call('run', { code: `return yield cam.go('/g/g1/main', ${JSON.stringify(to)}, { session: 'session-1' })` })
    assert.ok(r.isError, `cam.go to ${to} is an error`)
    assert.match(r.content[0].text, /is not a view of graph g1|no view named nobody|is not the path of a view|no view named main in graph nograph/)
  }
  assert.ok((await a.call('run', { code: `return yield cam.fly('/g/g1/:999999', { session: 'session-1', x: 0, y: 0, zoom: 1 })` })).isError, 'cam.fly refuses it too')
  // A page reads only committed views, so each cam op refuses to run inside a task: with a view id of the task, and also with a
  // name, whose pages would get the camera of the committed view.
  for (const op of [`cam.go('/g/g1/main', '/g/g1/:' + (yield view.make('/g/g1')), { session: 'session-1' })`, `cam.go('/g/g1/main', '/g/g1/main', { session: 'session-1' })`, `cam.fly('/g/g1/main', { session: 'session-1', x: 0, y: 0, zoom: 1 })`, `cam.viewport('/g/g1/main', { session: 'session-1' })`, `cam.render('/g/g1/main')`, `cam.snapshot('/g/g1/main', { session: 'session-1' })`]) {
    const open = await a.call('run', { code: `return yield* task('t', function* () { return yield ${op} })` })
    assert.ok(open.isError, op)
    assert.match(JSON.parse(open.content[0].text).error, /^Error: cam\.\w+ cannot run inside a task: a page reads only committed views, so call the cam op after the task ends$/, op)
  }
  await runOk(`yield* task('drop other', function* () { yield view.drop('/g/g1/other') })`)
  await closeAll(p1, p2, p3)
})

test('cam.fly, cam.viewport and cam.go act on the page of the web session that they name, and not on the other page at the same place', async () => {
  await runOk(`yield* task('two', function* () { yield g.addGraph('/g/two'); yield g.addNodes('/g/two', [{ id: 'a' }]); yield view.show('/g/two/main', ['a']); yield view.show('/g/two/side', ['a']) })`)
  const main = await newestOf('two', 'main'), side = await newestOf('two', 'side'), url = placeUrl('two', `main/:${main}`)
  const [one, two] = ['tab-one-1', 'tab-two-2'].map(s => events(`${sub(url, 'events')}&s=${s}`))
  await until('the first events', () => one.ats().length && two.ats().length)
  const each = (op, sessions = ['tab-one-1', 'tab-two-2', 'tab-none-3']) => runOk(`const got = []; for (const session of ${JSON.stringify(sessions)}) got.push(yield ${op}); return got`)
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }, none = { tag: 'none' }
  const post = (session, o) => request(sub(url, 'viewport'), { method: 'POST', body: JSON.stringify({ session, ...o }) })
  assert.equal((await post('tab-one-1', box)).status, 204)
  assert.deepEqual(await each(`cam.viewport('/g/two/main', { session })`), [{ tag: 'some', value: box }, none, none], 'the page of tab two sent no viewport')
  assert.equal((await post('tab-two-2', { ...box, x: 9 })).status, 204)
  assert.deepEqual((await each(`cam.viewport('/g/two/main', { session })`)).map(v => v.value?.x), [1, 9, undefined], 'the newer viewport is of the other page')
  const flies = ev => ev.all().filter(e => e.kind === 'fly').map(e => e.x)
  assert.deepEqual(await runOk(`return [yield cam.fly('/g/two/main', { session: 'tab-one-1', x: 1, y: 0, zoom: 1 }), yield cam.fly('/g/two/main', { session: 'tab-none-3', x: 3, y: 0, zoom: 1 }), yield cam.fly('/g/two/main', { session: 'tab-two-2', x: 2, y: 0, zoom: 1 })]`), [{ pages: 1 }, { pages: 0 }, { pages: 1 }])
  await until('the flies', () => flies(one).includes(1) && flies(two).includes(2))
  assert.deepEqual([flies(one), flies(two)], [[1], [2]])
  assert.deepEqual(await each(`cam.go('/g/two/main', '/g/two/side', { session })`, ['tab-one-1', 'tab-none-3']), [{ pages: 1 }, { pages: 0 }])
  await until('the go', () => one.ats().length === 2)
  assert.deepEqual((await runOk(`return yield view.pages('/g/two')`)).map(p => [p.path, p.pages]).sort(), [[`/g/two/main/:${main}`, 1], [`/g/two/side/:${side}`, 1]], 'the page of tab two stays')
  assert.deepEqual(await each(`cam.fly('/g/two/main', { session, x: 4, y: 0, zoom: 1 })`), [{ pages: 0 }, { pages: 1 }, { pages: 0 }], 'the page of tab one is at another place')
  await until('the last fly', () => flies(two).length === 2)
  assert.deepEqual([flies(one), atsOf(two)], [[1], [['main', main, main]]])
  const now = await runOk(`return yield* task('move', function* () { return yield view.refresh('/g/two/main') })`)
  const old = events(`${sub(url, 'events')}&s=tab-old-4`)
  await until('the first event of the page that is behind', () => old.ats().length)
  const { behind } = await runAll(`return yield g.count('/g/two')`)
  assert.deepEqual(behind.map(r => r.path), [`/g/two/main/:${main}`])
  const [{ session }] = await runOk(`return yield cam.selection('${behind[0].path}')`)
  assert.deepEqual([session, await runOk(`return yield cam.go('${behind[0].path}', '/g/two/main', ${JSON.stringify({ session })})`)], ['tab-old-4', { pages: 1 }])
  await until('the go of the page that was behind', () => old.ats().at(-1).view === now)
  await closeAll(one, two, old)
})
