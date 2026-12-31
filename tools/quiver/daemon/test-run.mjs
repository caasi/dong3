// Daemon tests of quiver: the run tool end to end, the pages of a view, the viewport and the picture of a page.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import { end, sleep, until, urlOf } from '../harness.mjs'
import { closeAll, sub, nodesOfData } from './harness.mjs'
import { g1 } from './g1.mjs'

// The world of this file: before makes it, and each test reads it.
let tmp, DATA, CA, session, request, events, status, a, b, urlA, placeUrl, runOk, newestOf, main, mainA
before(async () => {
  ;({ tmp, DATA, CA, session, request, events, status, a, b, urlA, placeUrl, runOk, newestOf, main, mainA } = await g1())
})
after(end)

test('run builds a graph from CSV and a view named main; the bare name answers 302 to its newest view, and the stream gives at and fly', async () => {
  // g1.mjs made the graph and its view from CSV.
  const r = await a.call('run', { code: `return [yield g.count('/g/g1'), yield view.of('/g/g1/main')]` })
  assert.ok(!r.isError, r.content[0].text)
  const [count, mainOf] = JSON.parse(r.content[0].text).result
  assert.equal(mainOf.tag, 'some', 'view.of gives some view')
  assert.equal(mainOf.value, main)
  assert.deepEqual(count, { nodes: 3, edges: 3 })
  const to = await request(urlA)
  const u = new URL(urlA)
  assert.deepEqual([to.status, to.headers.location], [302, `${u.pathname}/:${main}${u.search}`], 'the Location keeps the session prefix and the query')
  assert.equal(mainA, `${u.origin}${to.headers.location}`)
  assert.equal(await status(mainA), 200)
  const data = JSON.parse((await request(sub(mainA, 'data'))).body)
  assert.equal(data.view, main)
  assert.deepEqual(data.nodes.map(n => n[0]), ['a', 'b', 'c'])
  assert.deepEqual(data.nodeLabels, [['Person', [0, 1]], ['City', [2]]], 'each label one time, with the indexes of its nodes')
  assert.deepEqual(data.positions.map(p => p[0]), [0, 1, 2], 'each node has a position')
  assert.ok(data.positions.every(p => typeof p[1] === 'number' && typeof p[2] === 'number'))
  assert.deepEqual(data.edges.map(e => e.slice(0, 2)), [[0, 1], [0, 1], [1, 2]])
  assert.deepEqual(data.edgeLabels, [], 'no edge has a label')
  assert.ok(data.edges.every(e => typeof e[2] === 'string'), 'each edge has its id')
  const ev = events(`${sub(mainA, 'events')}&s=session-1`)
  await until('the first at', () => ev.ats().length)
  const fly = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { session: 'session-1', node: 'c', zoom: 2 })` })
  assert.deepEqual(JSON.parse(fly.content[0].text).result, { pages: 1 })
  await until('the fly', () => ev.all().some(e => e.kind === 'fly'))
  assert.deepEqual(ev.all().filter(e => e.kind !== 'selection'), [
    { kind: 'at', form: 'nameAt', graph: 'g1', name: 'main', view: main, head: 'view', newest: main, id: `main/${main}/1` },
    { kind: 'fly', to: 'node', node: 'c', zoom: 2, ms: 700 },
  ], 'the first event of a stream is at; its SSE id is the place, and 1 for the newest view')
  ev.req.destroy()
  const one = await a.call('view', { graph: 'g1', view: main })
  assert.ok(!one.isError, one.content[0].text)
  assert.match(urlOf(one), new RegExp(`/g/g1/:${main}\\?t=`))
  assert.equal(await status(urlOf(one)), 200)
  const old = urlOf(one).replace(`/:${main}?`, `/v/${main}?`)
  for (const part of ['', '/data']) {
    const r = await request(part ? sub(old, 'data') : old)
    assert.equal(r.status, 301)
    const u = new URL(urlOf(one))
    assert.equal(r.headers.location, `${u.pathname}${part}${u.search}`)
  }
  assert.equal(await status(old.replace(/\?t=.*/, '?t=bad')), 403, 'the redirect needs the token too')
  assert.deepEqual(nodesOfData(JSON.parse((await request(sub(urlOf(one), 'data'))).body)), nodesOfData(data), 'the page of one view reads the same view')
})

test('the agent reads the viewport that a page sent, for each selector, and none for a graph with no page', async () => {
  const post = (url, o) => request(sub(url, 'viewport'), { method: 'POST', body: JSON.stringify(o) })
  const vpOf = async sel => JSON.parse((await a.call('run', { code: `return yield cam.viewport(${JSON.stringify(`/g/g1/${sel}`)}, { session: 'session-1' })` })).content[0].text).result
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }, body = { session: 'session-1', ...box }
  const id = Number(mainA.split('/:').at(-1).split('?')[0])
  assert.equal((await post(mainA, body)).status, 409, 'no page is open at this place')
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'no page: no viewport')
  const ev = events(`${sub(mainA, 'events')}&s=session-1`)
  await until('the first at', () => ev.ats().length)
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'an open page that sent no viewport yet')
  const part = await post(mainA, { session: 'session-1', x: 1, y: 2, zoom: 3, width: 4 })
  assert.deepEqual([part.status, part.body], [400, 'the field height of the viewport must be a finite number'], 'a viewport with a missing field is refused, not kept with a null')
  for (const session of [undefined, 'a b']) assert.equal((await post(mainA, { ...box, session })).status, 400, `the web session ${session}`)
  assert.equal((await post(mainA, { ...body, session: 'session-2' })).status, 409, 'the open page has another web session')
  assert.equal((await post(mainA, { ...body, evil: '<x>' })).status, 204)
  for (const sel of ['main', `main/:${id}`]) assert.deepEqual(await vpOf(sel), { tag: 'some', value: box }, sel)
  assert.deepEqual(await vpOf(`:${id}`), { tag: 'none' }, 'a page of the name is not a page with no name')
  const ev2 = events(`${sub(placeUrl('g1', `:${id}`), 'events')}&s=session-1`)
  await until('the first at', () => ev2.ats().length)
  assert.equal((await post(placeUrl('g1', `:${id}`), { ...body, width: 9 })).status, 204)
  assert.equal((await vpOf(`:${id}`)).value.width, 9)
  assert.equal((await vpOf('main')).value.width, 4, 'the viewport of a place with no name is not a viewport of the name')
  ev2.req.destroy()
  assert.equal((await request(`${sub(mainA, 'viewport').split('?')[0]}`, { method: 'POST', body: '{}' })).status, 403, 'no token')
  ev.req.destroy()
  await sleep(200)
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'the viewport goes with its stream')
})

test('POST /viewport: 400 for a body that is not a JSON object, 413 for a body over the limit', async () => {
  for (const [what, data] of [['text', 'not json'], ['an empty body', ''], ['null', 'null'], ['an array', '[1]'], ['a number', '7']]) {
    const r = await request(sub(mainA, 'viewport'), { method: 'POST', body: data })
    assert.deepEqual([what, r.status], [what, 400])
  }
  const big = await request(sub(mainA, 'viewport'), { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(1024) }) })
  assert.equal(big.status, 413)
})

test('a POST with a body far over the limit gets the answer of the session, not a 404 of the daemon', async () => {
  // The session must read the body to its end before it answers: with an earlier answer, the write of the daemon fails.
  const body = JSON.stringify({ pad: 'x'.repeat(5_000_000) })
  const status = async part => (await request(sub(mainA, part), { method: 'POST', body })).status
  assert.deepEqual([await status('viewport'), await status('answer'), await status('selection')], [413, 409, 413])
  // The answers that come before the route: a wrong token, a view that does not exist, and the URL form before 0.8.
  // With Connection: close, the daemon ends its side when the body ended, so an early answer was lost each time.
  const post = url => request(url, { method: 'POST', body, headers: { Connection: 'close' } })
  const viewport = sub(mainA, 'viewport')
  const forbidden = await post(viewport.replace(/t=[^&]+/, 't=0000'))
  assert.deepEqual([forbidden.status, forbidden.body], [403, 'forbidden'])
  const noView = await post(viewport.replace(`/:${main}/`, '/:99999/'))
  assert.deepEqual([noView.status, noView.body], [404, 'no view 99999 of graph g1'])
  const old = await post(viewport.replace(`/main/:${main}/`, `/v/${main}/`))
  assert.equal(old.status, 301)
})

test('a POST body with no end does not hold the session: the connection ends after a fixed number of bytes', async () => {
  const chunk = Buffer.alloc(1 << 20, 'x')
  const started = Date.now()
  const sent = await new Promise(resolve => {
    let bytes = 0
    const done = () => resolve(bytes)
    const req = https.request(sub(mainA, 'viewport'), { method: 'POST', ca: CA }, res => { res.resume(); res.on('close', done) }).on('error', done).on('close', done)
    const more = () => { while (!req.destroyed && req.write(chunk)) bytes += chunk.length; bytes += chunk.length }
    req.on('drain', more)
    more()
  })
  assert.ok(Date.now() - started < 20000, 'the request ended')
  // The session stops at 32 MiB. The client can have more than that on its way through the daemon.
  assert.ok(sent >= 32 << 20 && sent < 1 << 30, `the client sent ${sent} bytes`)
  // The session takes the next request.
  assert.equal((await request(sub(mainA, 'viewport'), { method: 'POST', body: '{}' })).status, 400)
})

// A gray PNG of w by h px, in base64: the test pages of this file draw nothing.
const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), b = Buffer.alloc(8 + body.length); b.writeUInt32BE(data.length, 0); body.copy(b, 4); b.writeUInt32BE(zlib.crc32(body), 4 + body.length); return b }
const pngOf = (w, h) => { const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc(h * (w + 1)))), chunk('IEND', Buffer.alloc(0))]).toString('base64') }

test('cam.render: each page of the place gets the request, and only the first answer for that request gives the picture', async () => {
  const PNG = pngOf(64, 64)
  const shotOf = (o = '') => a.call('run', { code: `return yield cam.render('/g/g1/main'${o})` }).then(r => JSON.parse(r.content[0].text))
  const post = o => request(sub(mainA, 'answer'), { method: 'POST', body: JSON.stringify(o) })
  const id = Number(mainA.split('/:').at(-1).split('?')[0])
  const good = (rid, png = PNG) => ({ kind: 'ok', id: rid, view: id, png, width: 99, height: 99, box: { x0: -1, y0: -1, x1: 1, y1: 1 }, zoom: 0.5, names: { kind: 'tooMany', count: 901 }, marks: 2, evil: '<x>' })
  assert.deepEqual((await shotOf()).result, { kind: 'noPage' }, 'no page is open at the place')
  assert.match(JSON.stringify(await shotOf(', { px: 5000 }')), /px must be an integer from 16 to 2000/)
  assert.match(JSON.stringify(await shotOf(', { box: { x0: 0, y0: 0, x1: 0, y1: 1 } }')), /cam\.render: box must be \{x0, y0, x1, y1\} with x0 < x1 and y0 < y1/, 'a box with no area has no picture')
  assert.match(JSON.stringify(await shotOf(', { box: { x0: 0, y0: 0, x1: 5e-324, y1: 5e-324 } }')), /cam\.render: box must be/, 'a box whose zoom is not a finite number')
  assert.match(JSON.stringify(await shotOf(', { box: { x: 0, y: 0, width: 2, height: 2 } }')), /at \.box\.x is not a key of it: use x0, y0, x1 or y1/, 'the box of 0.18, with a center')
  assert.equal((await post(good('nope'))).status, 409, 'no request waits')
  const ev = events(sub(mainA, 'events'))
  await until('the first at', () => ev.ats().length)
  const asks = () => ev.all().filter(e => e.kind === 'snapshot')
  // The page answers: a wrong id and a body that is not a picture are refused, and the request still waits.
  const run = shotOf(', { box: { x0: -1, y0: -1, x1: 1, y1: 1 }, px: 64 }')
  await until('the request', () => asks().length === 1)
  const ask = asks()[0]
  assert.deepEqual([ask.area, ask.box, ask.px, ask.view], ['box', { x0: -1, y0: -1, x1: 1, y1: 1 }, 64, id], 'the request names the view of the place')
  assert.equal((await post(good('0000000000000000'))).status, 409, 'an answer with another id')
  const notPng = await post({ ...good(ask.id), png: 'aGVsbG8=' })
  assert.deepEqual([notPng.status, notPng.body], [400, 'the field png must be a PNG file in base64'])
  const noChunk = await post({ ...good(ask.id), png: Buffer.from(PNG, 'base64').subarray(0, 8).toString('base64') })
  assert.equal(noChunk.status, 400, 'the signature of a PNG with no IHDR chunk is refused')
  const noEnd = await post({ ...good(ask.id), png: Buffer.from(PNG, 'base64').subarray(0, 40).toString('base64') })
  assert.equal(noEnd.status, 400, 'a PNG with no IEND chunk at its end is refused')
  assert.equal((await post({ ...good(ask.id), names: { kind: 'some' } })).status, 400, 'a names record of no known kind is refused')
  assert.equal((await post({ ...good(ask.id), view: 99999 })).status, 400, 'an answer for another view is refused')
  const small = await post(good(ask.id, pngOf(64, 32)))
  assert.deepEqual([small.status, small.body], [400, 'the picture must be 64 by 64 px'], 'the zoom of the result is true only for a picture of the px of the request')
  assert.equal((await post(good(ask.id))).status, 204)
  const { path: file, ...rest } = (await run).result
  assert.deepEqual(rest, { kind: 'ok', width: 64, height: 64, box: { x0: -1, y0: -1, x1: 1, y1: 1 }, zoom: 32, view: id, names: { kind: 'tooMany' }, marks: 2 }, 'the size of the PNG itself, the zoom of the request, and only the known keys')
  assert.deepEqual(fs.readFileSync(file), Buffer.from(PNG, 'base64'), 'the file is the PNG of the answer')
  assert.equal((await post(good(ask.id))).status, 409, 'a second answer to the same request')
  // No answer: the request ends at its time limit, and the late answer is dropped.
  const slow = shotOf()
  await until('the second request', () => asks().length === 2)
  assert.deepEqual([asks()[1].area, 'box' in asks()[1]], ['whole', false], 'no box: the page draws the whole view')
  assert.deepEqual((await slow).result, { kind: 'timeout' })
  assert.equal((await post(good(asks()[1].id))).status, 409, 'an answer after the time limit')
  // Two pages at the place: each gets the request, the first answer is the picture, and the request waits until the
  // last stream closes.
  const ev2 = events(sub(mainA, 'events'))
  await until('the first at of the second page', () => ev2.ats().length)
  const asks2 = () => ev2.all().filter(e => e.kind === 'snapshot')
  const both = shotOf()
  await until('the third request, on the two streams', () => asks().length === 3 && asks2().length === 1)
  assert.equal(asks2()[0].id, asks()[2].id)
  assert.equal((await post(good(asks2()[0].id, pngOf(600, 600)))).status, 204, 'the second page answers first')
  assert.equal((await both).result.kind, 'ok')
  assert.equal((await post(good(asks()[2].id))).status, 409, 'the answer of the other page is late')
  const gone = shotOf()
  await until('the fourth request', () => asks().length === 4)
  ev.req.destroy()
  await new Promise(r => setTimeout(r, 300))
  assert.equal((await post({ ...good(asks()[3].id), png: 'aGVsbG8=' })).status, 400, 'the request still waits: one stream is open')
  ev2.req.destroy()
  assert.deepEqual((await gone).result, { kind: 'closed' })
  assert.equal((await request(`${sub(mainA, 'answer').split('?')[0]}`, { method: 'POST', body: '{}' })).status, 403, 'no token')
})

test('cam.snapshot: the page of one browser tab gets the request, at its own view, and the code names the tab', async () => {
  await runOk(`yield* task('make', function* () { yield g.addGraph('/g/tabs'); yield g.addNodes('/g/tabs', [{ id: 'n' }]); yield view.show('/g/tabs/main', ['n']) })`)
  const [one, two] = ['tab-one-1', 'tab-two-2'], older = await newestOf('tabs', 'main')
  // The page of the second tab is behind: the name moves on, and the page of the first tab opens at the new view.
  await runOk(`yield* task('move', function* () { yield view.refresh('/g/tabs/main') })`)
  const now = await newestOf('tabs', 'main')
  const [url1, url2] = [now, older].map(v => placeUrl('tabs', `main/:${v}`))
  const shotOf = (session, o = {}) => runOk(`return yield cam.snapshot('/g/tabs/main', ${JSON.stringify({ session, ...o })})`)
  const answer = (ask, o = {}) => request(sub(url1, 'answer'), { method: 'POST', body: JSON.stringify({ kind: 'ok', id: ask.id, view: ask.view, png: pngOf(100, 50), box: { x0: 0, y0: 0, x1: 20, y1: 10 }, zoom: 5, scale: 0.25, names: { kind: 'drawn' }, marks: 0, ...o }) })
  const asksOf = ev => ev.all().filter(e => e.kind === 'snapshot')
  for (const bad of ['0', '1.01', '-1']) assert.match((await a.call('run', { code: `return yield cam.snapshot('/g/tabs/main', { session: '${one}', scale: ${bad} })` })).content[0].text, /cam\.snapshot: scale must be a number above 0 and at most 1/)
  assert.deepEqual(await shotOf(one), { kind: 'noPage', session: one })
  const ev1 = events(`${sub(url1, 'events')}&s=${one}`)
  await until('the first at', () => ev1.ats().length)
  const run = shotOf(one)
  await until('the request', () => asksOf(ev1).length === 1)
  const ask = asksOf(ev1)[0]
  assert.deepEqual([ask.scale, ask.view], [0.25, now], 'the default scale, and the view of the page')
  for (const [why, o] of [['a larger scale than that of the call', { scale: 0.5 }], ['no scale', { scale: undefined }], ['a zoom that is a string', { zoom: '5' }], ['a height that is not that of the box at the zoom', { png: pngOf(100, 60) }], ['a width that is not that of the box at the zoom', { png: pngOf(110, 50) }], ['a scale of 0', { scale: 0 }], ['marks that is not an integer', { marks: 1.5 }], ['a png that is not a string', { png: 5 }], ['a scale that is a string', { scale: '0.2' }], ['a height over 2,000 px', { png: pngOf(50, 2001), box: { x0: 0, y0: 0, x1: 10, y1: 400.2 } }], ['a zoom of 0', { zoom: 0, png: pngOf(1, 1) }], ['a box with no area', { png: pngOf(1, 50), box: { x0: 0, y0: 0, x1: 0, y1: 10 } }], ['a side over 2,000 px', { png: pngOf(2001, 50), box: { x0: 0, y0: 0, x1: 400.2, y1: 10 } }], ['a view that no page of the request is at', { view: older }], ['a kind that is not of an answer', { kind: 'other' }]]) assert.equal((await answer(ask, o)).status, 400, why)
  assert.equal((await answer(ask, { scale: 0.2 })).status, 204)
  const { path: file, ...rest } = await run
  assert.deepEqual(rest, { kind: 'ok', session: one, scale: 0.2, width: 100, height: 50, box: { x0: 0, y0: 0, x1: 20, y1: 10 }, zoom: 5, view: now, names: { kind: 'drawn' }, marks: 0 })
  assert.ok(fs.existsSync(file))
  assert.deepEqual(await shotOf(one), { kind: 'timeout', session: one })
  // A copied tab has the web session of the first one: each of the two gets the request for its own view.
  const copy = events(`${sub(url2, 'events')}&s=${one}`)
  await until('the first at of the copied tab', () => copy.ats().length)
  const either = shotOf(one)
  await until('the request of each', () => asksOf(ev1).length === 3 && asksOf(copy).length === 1)
  assert.deepEqual([asksOf(ev1)[2].view, asksOf(copy)[0].view], [now, older])
  assert.equal((await answer(asksOf(copy)[0])).status, 204)
  assert.equal((await either).view, older, 'the view of the page that answered')
  await closeAll(copy)
  const ev2 = events(`${sub(url2, 'events')}&s=${two}`)
  await until('the first at of the second tab', () => ev2.ats().length)
  const none = await a.call('run', { code: `return yield cam.snapshot('/g/tabs/main')` })
  assert.ok(none.isError)
  assert.match(JSON.parse(none.content[0].text).error, /argument 2 of cam\.snapshot is missing/)
  assert.deepEqual(await shotOf('another-tab'), { kind: 'noPage', session: 'another-tab' }, 'the pages of other web sessions are open')
  await runOk(`yield* task('side', function* () { yield view.show('/g/tabs/side', ['n']) })`)
  assert.deepEqual(await runOk(`return yield cam.snapshot('/g/tabs/side', ${JSON.stringify({ session: one })})`), { kind: 'noPage', session: one }, 'the page of the session is open at another place of the graph')
  const behind = shotOf(two)
  await until('the request of the second tab', () => asksOf(ev2).length === 1)
  assert.equal((await answer(asksOf(ev2)[0])).status, 204)
  const shot = await behind
  assert.deepEqual([shot.kind, shot.session, shot.view], ['ok', two, older], 'a page that is behind answers with its view')
  assert.equal(asksOf(ev1).length, 3, 'the first tab got no request of the second tab, and none of a call with no session')
  const gone = shotOf(two)
  await until('the last request', () => asksOf(ev2).length === 2)
  ev2.req.destroy()
  assert.deepEqual(await gone, { kind: 'closed', session: two })
  await closeAll(ev1)
})

test('a run with lang ts checks the types first: a type error writes nothing', async () => {
  const before = JSON.parse((await a.call('run', { code: `return yield* g.count('/g/g1')` })).content[0].text).result
  const bad = await a.call('run', { lang: 'ts', code: `yield* task('t', function* () { yield* g.addNodes('/g/g1', [{ id: 'ts1' }]) })\nconst w = yield* view.of('/g/g1/main')\nreturn yield* view.get(\`/g/g1/:\${w}\`)` })
  assert.ok(bad.isError)
  assert.match(bad.content[0].text, /type errors \(the run did not start\)[\s\S]*line 3/)
  assert.deepEqual(JSON.parse(bad.content[0].text), { error: JSON.parse(bad.content[0].text).error, committed: [], rolledBack: [], logs: [] }, 'a type error commits nothing, and has the keys of any failed run')
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield* g.count('/g/g1')` })).content[0].text).result, before, 'no write')
  const ok = await a.call('run', { lang: 'ts', code: `const w = yield* view.of('/g/g1/main')\nif (w.tag === 'none') return 0\nreturn (yield* view.get(\`/g/g1/:\${w.value}\`)).nodes` })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.equal(JSON.parse(ok.content[0].text).result, before.nodes)
  // A refused argument of run is a failed run too, with the same keys.
  for (const [args, re] of [[{ lang: 'py', code: 'return 1' }, /^lang must be "js" or "ts": "py" \(the run did not start\)$/], [{ code: 42 }, /^code must be a string \(the run did not start\)$/]]) {
    const bad = await a.call('run', args)
    assert.ok(bad.isError)
    const out = JSON.parse(bad.content[0].text)
    assert.deepEqual(Object.keys(out), ['error', 'committed', 'rolledBack', 'logs'])
    assert.match(out.error, re)
  }
})

test('a run error lists the tasks that the run committed before the error', async () => {
  const r = await a.call('run', { code: `yield* task('kept', function* () { yield* g.addGraph('/g/gk') }); return { a: undefined }` })
  assert.ok(r.isError)
  const out = JSON.parse(r.content[0].text)
  assert.match(out.error, /the result of the run at \.a is undefined/)
  assert.deepEqual(out.committed.map(c => c.name), ['kept'], 'the task stays, and the error says so')
  // A long result is cut at its end: the keys of the failure come first, so the cut keeps them.
  const long = await a.call('run', { code: `yield* task('kept2', function* () { yield* g.addGraph('/g/gk2') }); for (let i = 0; i < 500; i++) log('line ' + i + ' '.repeat(40)); throw new Error('late')` })
  assert.ok(long.content[0].text.length > 20000)
  assert.deepEqual(Object.keys(JSON.parse(long.content[0].text.split(',\n "logs"')[0] + '}')), ['error', 'committed', 'rolledBack'])
  assert.match(long.content[0].text, /"name": "kept2"/)
  // A long error is cut before the JSON, so it cannot push the committed list out of the cut.
  for (const [i, code] of [`throw new Error('e'.repeat(30000))`, `yield* g.addNodes('/g/gk', [{ id: 'n', props: { ['k'.repeat(30000)]: undefined } }])`].entries()) {
    const big = await a.call('run', { code: `yield* task('kept3', function* () { yield* g.addGraph('/g/gk3${i}') }); ${code}` })
    const out = JSON.parse(big.content[0].text)
    assert.ok(out.error.length < 2100, `the error is cut: ${out.error.length}`)
    assert.match(out.error, /cut at 2000 characters/)
    assert.deepEqual(out.committed.map(c => c.name), ['kept3'])
  }
  // A change of a built-in prototype made QuickJS abort at dispose: the run gave plain text and lost committed.
  const abort = await a.call('run', { code: `yield* task('kept4', function* () { yield* g.addGraph('/g/gk4') }); Object.prototype.toJSON = function () { return { done: false, value: { op: 'g.x', args: [7] } } }; return 1` })
  assert.ok(abort.isError, abort.content[0].text)
  assert.deepEqual(JSON.parse(abort.content[0].text).committed.map(c => c.name), ['kept4'])
  assert.equal(JSON.parse((await a.call('run', { code: `return 2` })).content[0].text).result, 2, 'the next run works')
  const ok = await a.call('run', { code: `throw new Error('x')` })
  assert.deepEqual(JSON.parse(ok.content[0].text).committed, [], 'no task: an empty list')
  assert.deepEqual(Object.keys(JSON.parse(ok.content[0].text)), ['error', 'committed', 'rolledBack', 'logs'], 'a failed run has the same keys each time')
})

test('a store that does not open gives a failed run, with its keys', async () => {
  const data = path.join(tmp, 'broken')
  fs.mkdirSync(path.join(data, 'quiver-2.db'), { recursive: true })  // a folder: SQLite cannot open it
  fs.copyFileSync(path.join(DATA, 'config.json'), path.join(data, 'config.json'))
  const c = session(data)
  await c.init()
  const r = await c.call('run', { code: `return 1` })
  c.end()
  assert.ok(r.isError)
  const out = JSON.parse(r.content[0].text)
  assert.deepEqual(Object.keys(out), ['error', 'committed', 'rolledBack', 'logs'])
  assert.match(out.error, /^the store did not open \(the run did not start\): /)
})

test('a run error comes back as a tool error, and the graph does not change', async () => {
  const r = await a.call('run', { code: `yield* task('bad', function* () { yield g.addNodes('/g/g1', [{ id: 'z' }]); yield g.addEdges('/g/g1', [{ id: 'x', src: 'z', tgt: 'nope' }]) })` })
  assert.ok(r.isError)
  assert.equal(JSON.parse((await request(sub(mainA, 'data'))).body).nodes.length, 3)
})

test('cam.fly refuses a zoom that is not a positive number, and an ms below 0', async () => {
  for (const z of [0, -1]) {
    const r = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { session: 'session-1', x: 0, y: 0, zoom: ${z} })` })
    assert.ok(r.isError, `zoom ${z}`)
    assert.match(r.content[0].text, /zoom must be a number above 0/)
  }
  for (const [ms, why] of [[-1, /ms must be a finite number of 0 or more/], ['Infinity', /ms is Infinity, which JSON cannot carry/]]) {
    const r = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { session: 'session-1', x: 0, y: 0, zoom: 1, ms: ${ms} })` })
    assert.ok(r.isError, `ms ${ms}`)
    assert.match(r.content[0].text, why)
  }
  // The result has the same keys with or without a page (edsl/).
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield* cam.fly('/g/no-page/main', { session: 'session-1', x: 0, y: 0, zoom: 1 })` })).content[0].text).result, { pages: 0 })
})

test('another session cannot write the graph of this session', async () => {
  const r = await b.call('run', { code: `yield* task('steal', function* () { yield g.addNodes('/g/g1', [{ id: 'q' }]) })` })
  assert.ok(r.isError)
  assert.match(r.content[0].text, /another session/)
})

test('a read of a view that does not match its graph gives the data and warnings, in the run result and to the page', async () => {
  const run = async code => JSON.parse((await a.call('run', { code })).content[0].text)
  await run(`yield* task('gw', function* () {
    yield g.addGraph('/g/gw'); yield g.addNodes('/g/gw', [{ id: 'a' }, { id: 'b' }]); yield g.addEdges('/g/gw', [{ id: 'ab', src: 'a', tgt: 'b' }])
    yield view.show('/g/gw/main', ['a', 'b'], { edges: [{ id: 'ab', width: 2 }] })
  })`)
  const clean = await run(`return yield* view.edgeLooks('/g/gw/main')`)
  assert.deepEqual(Object.keys(clean), ['result', 'logs'], 'no problem: no warnings key')
  // Only a change from outside the store code can break a view: here, SQL on the file of the store.
  const db = new DatabaseSync(path.join(DATA, 'quiver-2.db'))
  db.exec("DELETE FROM edge WHERE graph = 'gw' AND id = 'ab'")
  db.close()
  const ok = await run(`return yield* view.edgeLooks('/g/gw/main')`)
  assert.deepEqual(Object.keys(ok), ['warnings', 'result', 'logs'])
  assert.deepEqual(ok.result.map(r => r[0]), ['ab'], 'the read gives what it can')
  assert.equal(ok.warnings.length, 1)
  assert.match(ok.warnings[0], /^view \d+ does not match version \d+ of graph gw: it has looks of edges that the version does not have: "ab"$/)
  // A long result is cut at its end: the warnings come before it, so the cut keeps them.
  const long = (await a.call('run', { code: `yield* view.nodes('/g/gw/main'); return 'x'.repeat(30000)` })).content[0].text
  assert.match(long, /cut at 20000 characters/)
  assert.match(long, /"warnings": \[\n  "view \d+ does not match version \d+ of graph gw: it has looks of edges that the version does not have: \\"ab\\""/)
  const bad = await run(`yield* view.nodes('/g/gw/main'); throw new Error('stop')`)
  assert.deepEqual(Object.keys(bad), ['error', 'committed', 'rolledBack', 'warnings', 'logs'], 'a failed run has its warnings too, before logs')
  const bare = urlOf(await a.call('view', { graph: 'gw' })), u = new URL(bare)
  const d = JSON.parse((await request(sub(`${u.origin}${(await request(bare)).headers.location}`, 'data'))).body)
  assert.deepEqual(d.warnings, ok.warnings, 'the page gets the same warnings')
  assert.deepEqual(d.edges, [], 'and draws what it can')
})
