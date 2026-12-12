#!/usr/bin/env node
// Checks the page server of quiver and the daemon that holds the port (a copy of the wingman daemon, rules 1 to 9):
// - idle until the first view call: no daemon, no socket;
// - one URL per session, graph and view name, /<session id>/g/<graph id>/<name>?t=<token>, or view id,
//   /<session id>/g/<graph id>/v/<view id>?t=<token>, gated by the token of its session;
// - a page of a name gets each move of the name, with the version of the move as the event id;
// - two sessions share one daemon and one port;
// - a session that ends removes its route at once; the other session keeps its page;
// - the daemon exits after the grace when the last session left, and releases the port;
// - the page does not refuse all framing (a later wingman iframe needs it).
// Usage: node tools/quiver/test-daemon.mjs   (needs npm ci in plugins/quiver, bash and openssl)
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN = path.join(REPO, 'plugins/quiver')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-test-'))
const DATA = path.join(tmp, 'data'), TLS = path.join(tmp, 'tls')
// The CA script of wingman: the test needs a CA, and quiver uses a CA that the user already has.
execFileSync('bash', [path.join(REPO, 'plugins/wingman/bin/wingman-tls'), TLS, '127.0.0.1'], { stdio: 'ignore' })
const CA = fs.readFileSync(path.join(TLS, 'ca.pem'))

const GRACE = 1500
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const port = await freePort()
fs.mkdirSync(DATA, { recursive: true })
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  host: '127.0.0.1', port,
  tls: { cert: path.join(TLS, 'server.pem'), key: path.join(TLS, 'server-key.pem'), ca: path.join(TLS, 'ca.pem') },
}))

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return
  assert.fail(`timed out: ${what}`)
}
const listening = () => new Promise(resolve => {
  const c = net.connect(port, '127.0.0.1')
  c.on('connect', () => { c.destroy(); resolve(true) }).on('error', () => resolve(false))
})
function request(url, { method = 'GET', body: data } = {}) {
  return new Promise((resolve, reject) => {
    https.request(url, { method, ca: CA }, res => {
      let body = ''
      res.on('data', c => body += c).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject).end(data)
  })
}
// A page's event stream: the parsed events so far, each with its id (the version) when it has one.
// lastId: the Last-Event-ID header that a browser sends when it connects again.
function events(url, { lastId } = {}) {
  const parse = block => {
    const f = Object.fromEntries(block.split('\n').map(l => /^(id|data): (.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2]]))
    return f.data == null ? null : { ...JSON.parse(f.data), ...(f.id == null ? {} : { id: Number(f.id) }) }
  }
  const ev = { text: '', all: () => ev.text.split('\n\n').slice(0, -1).map(parse).filter(Boolean) }
  ev.req = https.get(url, { ca: CA, headers: lastId == null ? {} : { 'Last-Event-ID': String(lastId) } }, res => res.on('data', c => ev.text += c))
  ev.req.on('error', () => {})
  return ev
}
const sub = (pageUrl, part) => { const u = new URL(pageUrl); return `${u.origin}${u.pathname}/${part}${u.search}` }
const status = url => request(url).then(r => r.status, () => 0)
const procs = () => execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n')
  .map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), args: m[2].trim() }))
const daemons = () => procs().filter(p => p.args.startsWith(`${process.execPath} ${path.join(DATA, 'daemon')}/daemon-v`))
const sockets = () => { try { return fs.readdirSync(path.join(DATA, 'sessions')).filter(f => f.endsWith('.sock')) } catch { return [] } }

// A minimal MCP client over stdio.
function session(data = DATA) {
  const env = { ...process.env, QUIVER_DATA: data, QUIVER_GRACE_MS: String(GRACE) }
  const child = spawn(process.execPath, [path.join(PLUGIN, 'server/quiver.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env })
  let buf = '', id = 0
  const waiting = new Map()
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id)
    }
  })
  const rpc = (method, params = {}) => new Promise(resolve => {
    waiting.set(++id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return {
    child,
    async init() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    },
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
    end: () => child.stdin.end(),
  }
}
const urlOf = result => /https:\/\/\S+/.exec(result.content[0].text)?.[0]

let failed = false
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`) } catch (e) { failed = true; console.log(`FAIL ${name}\n     ${e.message}`) }
}

const a = session(), b = session()
await a.init(); await b.init()
let urlA, urlB

await test('idle until the first view call', async () => {
  await sleep(300)
  assert.deepEqual(daemons(), [], 'no daemon')
  assert.deepEqual(sockets(), [], 'no session socket')
  assert.equal(await listening(), false, 'the port is free')
})

await test('two view calls at once share one start', async () => {
  // The second call comes while the first one waits for the daemon. With on, it also asks the daemon for an address.
  const [r1, r2] = await Promise.all([a.call('view', { graph: 'g0' }), a.call('view', { graph: 'g0', on: '127.0.0.1' })])
  assert.ok(!r1.isError, r1.content[0].text)
  assert.ok(!r2.isError, r2.content[0].text)
  assert.equal(urlOf(r1), urlOf(r2))
  assert.equal(await status(urlOf(r1)), 200)
})

await test('view gives a token-gated URL for a view name of the graph, main by default', async () => {
  const r = await a.call('view', { graph: 'g1' })
  assert.ok(!r.isError, r.content[0].text)
  urlA = urlOf(r)
  assert.match(urlA, new RegExp(`^https://127\\.0\\.0\\.1:${port}/[0-9a-f]{12}/g/g1/main\\?t=[0-9a-f]{32}$`))
  assert.match(r.content[0].text, /No view has this name yet/)
  const page = await request(urlA)
  assert.equal(page.status, 200)
  assert.match(page.body, /g1/)
  assert.notEqual(page.headers['x-frame-options']?.toUpperCase(), 'DENY', 'framing is not refused for all origins')
  assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the token in the URL does not leave in a Referer header')
  const u = new URL(urlA)
  assert.equal(await status(`${u.origin}${u.pathname}`), 403, 'no token')
  assert.equal(await status(`${u.origin}${u.pathname}?t=${'0'.repeat(32)}`), 403, 'wrong token')
})

await test('a graph id or a view name that is not legal is refused', async () => {
  for (const args of [{ graph: '../x' }, { graph: 'g1', name: 'v' }, { graph: 'g1', name: 'a/b' }, { graph: 'g1', view: 999 }, { graph: 'g1', name: 'main', view: 1 }]) {
    assert.ok((await a.call('view', args)).isError, JSON.stringify(args))
  }
  const u = new URL(urlA)
  for (const p of ['/g/g1/v', '/g/g1/v/0', '/g/g1/v/999', '/g/g1/main/x']) {
    assert.equal(await status(`${u.origin}${u.pathname.replace('/g/g1/main', p)}${u.search}`), 404, p)
  }
})

await test('two sessions share one daemon and one port', async () => {
  urlB = urlOf(await b.call('view', { graph: 'g1' }))
  assert.equal(new URL(urlB).port, String(port))
  assert.notEqual(new URL(urlB).pathname.split('/')[1], new URL(urlA).pathname.split('/')[1], 'one session id each')
  assert.equal(daemons().length, 1)
  assert.equal(await status(urlA), 200)
  assert.equal(await status(urlB), 200)
  const tokenB = new URL(urlB).searchParams.get('t'), u = new URL(urlA)
  assert.equal(await status(`${u.origin}${u.pathname}?t=${tokenB}`), 403, 'the token of one session does not open the other')
})

await test('run builds a graph from CSV and a view named main, and the page gets the move, the view and a fly', async () => {
  fs.writeFileSync(path.join(tmp, 'n.csv'), 'id,kind\na,Person\nb,Person\nc,City\n')
  fs.writeFileSync(path.join(tmp, 'e.csv'), 'src,tgt\na,b\na,b\nb,c\n')
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  const r = await a.call('run', { code: `
    yield* task('import', function* () {
      yield g.addGraph('g1')
      yield g.addNodes('g1', [])
      yield io.importCsv('g1', { nodes: { path: ${JSON.stringify(path.join(tmp, 'n.csv'))}, label: 'kind' }, edges: { path: ${JSON.stringify(path.join(tmp, 'e.csv'))} } })
      const v = yield view.layout('g1', yield view.make('g1'))
      yield view.name('g1', 'main', v)
    })
    return [yield g.count('g1'), yield view.of('g1', 'main')]` })
  assert.ok(!r.isError, r.content[0].text)
  const [count, mainOf] = JSON.parse(r.content[0].text).result
  assert.equal(mainOf.tag, 'some', 'view.of gives some view')
  const main = mainOf.value
  assert.deepEqual(count, { nodes: 3, edges: 3 })
  const data = JSON.parse((await request(sub(urlA, 'data'))).body)
  assert.equal(data.view, main)
  assert.ok(data.moved > 0, 'the data gives the version of the move')
  assert.deepEqual(data.nodes.map(n => n.slice(0, 2)), [['a', 'Person'], ['b', 'Person'], ['c', 'City']])
  assert.ok(data.nodes.every(n => typeof n[2] === 'number' && typeof n[3] === 'number'), 'each node has a position')
  assert.deepEqual(data.edges.map(e => e.slice(0, 3)), [[0, 1, null], [0, 1, null], [1, 2, null]])
  assert.ok(data.edges.every(e => typeof e[3] === 'string'), 'each edge has its id')
  const fly = await a.call('run', { code: `return yield cam.fly('g1', { node: 'c' })` })
  assert.deepEqual(JSON.parse(fly.content[0].text).result, { pages: 1 })
  await sleep(200)
  // The page connected before the name had a view: the move carries no change, and the page reads the view.
  assert.deepEqual(ev.all(), [{ kind: 'moved', view: main, id: data.moved, from: null }, { kind: 'fly', node: 'c', zoom: null }])
  ev.req.destroy()
  const one = await a.call('view', { graph: 'g1', view: main })
  assert.ok(!one.isError, one.content[0].text)
  assert.match(urlOf(one), new RegExp(`/g/g1/v/${main}\\?t=`))
  assert.equal(await status(urlOf(one)), 200)
  assert.deepEqual(JSON.parse((await request(sub(urlOf(one), 'data'))).body).nodes, data.nodes, 'the page of one view reads the same view')
})

await test('the agent reads the viewport that an open page sent, and no viewport of a graph with no page', async () => {
  const vp = JSON.stringify({ x: 1, y: 2, zoom: 3, width: 4, height: 5, evil: '<x>' })
  assert.equal((await request(sub(urlA, 'viewport'), { method: 'POST', body: vp })).status, 409, 'no page is open')
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result, { tag: 'none' }, 'no page: no viewport')
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result, { tag: 'none' }, 'an open page that sent no viewport yet')
  const part = await request(sub(urlA, 'viewport'), { method: 'POST', body: JSON.stringify({ x: 1, y: 2, zoom: 3, width: 4 }) })
  assert.deepEqual([part.status, part.body], [400, 'the field height of the viewport must be a finite number'], 'a viewport with a missing field is refused, not kept with a null')
  assert.equal((await request(sub(urlA, 'viewport'), { method: 'POST', body: vp })).status, 204)
  const ev2 = events(sub(urlA, 'events'))
  await sleep(200)
  assert.equal(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result.value.width, 4, 'a second page does not replace the viewport of the first')
  ev2.req.destroy()
  const r = await a.call('run', { code: `return yield cam.viewport('g1')` })
  assert.deepEqual(JSON.parse(r.content[0].text).result, { tag: 'some', value: { x: 1, y: 2, zoom: 3, width: 4, height: 5 } })
  assert.equal((await request(`${sub(urlA, 'viewport').split('?')[0]}`, { method: 'POST', body: '{}' })).status, 403, 'no token')
  ev.req.destroy()
  await sleep(200)
})

await test('when the last page of a graph closes, the agent reads no viewport', async () => {
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  await request(sub(urlA, 'viewport'), { method: 'POST', body: JSON.stringify({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }) })
  ev.req.destroy()
  await sleep(200)
  const r = await a.call('run', { code: `return yield cam.viewport('g1')` })
  assert.deepEqual(JSON.parse(r.content[0].text).result, { tag: 'none' })
})

await test('a run with lang ts checks the types first: a type error writes nothing', async () => {
  const before = JSON.parse((await a.call('run', { code: `return yield* g.count('g1')` })).content[0].text).result
  const bad = await a.call('run', { lang: 'ts', code: `yield* task('t', function* () { yield* g.addNodes('g1', [{ id: 'ts1' }]) })\nconst w = yield* view.of('g1', 'main')\nreturn yield* view.get('g1', w)` })
  assert.ok(bad.isError)
  assert.match(bad.content[0].text, /type errors \(the run did not start\)[\s\S]*line 3/)
  assert.deepEqual(JSON.parse(bad.content[0].text), { error: JSON.parse(bad.content[0].text).error, committed: [], rolledBack: [], logs: [] }, 'a type error commits nothing, and has the keys of any failed run')
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield* g.count('g1')` })).content[0].text).result, before, 'no write')
  const ok = await a.call('run', { lang: 'ts', code: `const w = yield* view.of('g1', 'main')\nif (w.tag === 'none') return 0\nreturn (yield* view.get('g1', w.value)).nodes` })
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

await test('a run error lists the tasks that the run committed before the error', async () => {
  const r = await a.call('run', { code: `yield* task('kept', function* () { yield* g.addGraph('gk') }); return { a: undefined }` })
  assert.ok(r.isError)
  const out = JSON.parse(r.content[0].text)
  assert.match(out.error, /the result of the run at \.a is undefined/)
  assert.deepEqual(out.committed.map(c => c.name), ['kept'], 'the task stays, and the error says so')
  // A long result is cut at its end: the keys of the failure come first, so the cut keeps them.
  const long = await a.call('run', { code: `yield* task('kept2', function* () { yield* g.addGraph('gk2') }); for (let i = 0; i < 500; i++) log('line ' + i + ' '.repeat(40)); throw new Error('late')` })
  assert.ok(long.content[0].text.length > 20000)
  assert.deepEqual(Object.keys(JSON.parse(long.content[0].text.split(',\n "logs"')[0] + '}')), ['error', 'committed', 'rolledBack'])
  assert.match(long.content[0].text, /"name": "kept2"/)
  // A long error is cut before the JSON, so it cannot push the committed list out of the cut.
  for (const [i, code] of [`throw new Error('e'.repeat(30000))`, `yield* g.addNodes('gk', [{ id: 'n', props: { ['k'.repeat(30000)]: undefined } }])`].entries()) {
    const big = await a.call('run', { code: `yield* task('kept3', function* () { yield* g.addGraph('gk3${i}') }); ${code}` })
    const out = JSON.parse(big.content[0].text)
    assert.ok(out.error.length < 2100, `the error is cut: ${out.error.length}`)
    assert.match(out.error, /cut at 2000 characters/)
    assert.deepEqual(out.committed.map(c => c.name), ['kept3'])
  }
  // A change of a built-in prototype made QuickJS abort at dispose: the run gave plain text and lost committed.
  const abort = await a.call('run', { code: `yield* task('kept4', function* () { yield* g.addGraph('gk4') }); Object.prototype.toJSON = function () { return { done: false, value: { op: 'g.x', args: [7] } } }; return 1` })
  assert.ok(abort.isError, abort.content[0].text)
  assert.deepEqual(JSON.parse(abort.content[0].text).committed.map(c => c.name), ['kept4'])
  assert.equal(JSON.parse((await a.call('run', { code: `return 2` })).content[0].text).result, 2, 'the next run works')
  const ok = await a.call('run', { code: `throw new Error('x')` })
  assert.deepEqual(JSON.parse(ok.content[0].text).committed, [], 'no task: an empty list')
  assert.deepEqual(Object.keys(JSON.parse(ok.content[0].text)), ['error', 'committed', 'rolledBack', 'logs'], 'a failed run has the same keys each time')
})

await test('a store that does not open gives a failed run, with its keys', async () => {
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

await test('a run error comes back as a tool error, and the graph does not change', async () => {
  const r = await a.call('run', { code: `yield* task('bad', function* () { yield g.addNodes('g1', [{ id: 'z' }]); yield g.addEdges('g1', [{ id: 'x', src: 'z', tgt: 'nope' }]) })` })
  assert.ok(r.isError)
  assert.equal(JSON.parse((await request(sub(urlA, 'data'))).body).nodes.length, 3)
})

await test('cam.fly refuses a zoom that is not a positive number', async () => {
  for (const z of [0, -1]) {
    const r = await a.call('run', { code: `return yield cam.fly('g1', { x: 0, y: 0, zoom: ${z} })` })
    assert.ok(r.isError, `zoom ${z}`)
    assert.match(r.content[0].text, /zoom must be a number above 0/)
  }
  // The result has the same keys with or without a page (edsl.d.ts).
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield* cam.fly('no-page', { x: 0, y: 0 })` })).content[0].text).result, { pages: 0 })
})

await test('another session cannot write the graph of this session', async () => {
  const r = await b.call('run', { code: `yield* task('steal', function* () { yield g.addNodes('g1', [{ id: 'q' }]) })` })
  assert.ok(r.isError)
  assert.match(r.content[0].text, /another session/)
})

await test('a page follows the moves of another session to its name, and only to its name', async () => {
  const ofGb = events(sub(urlA.replace('/g/g1/main?', '/g/gb/main?'), 'events')), ofG1 = events(sub(urlA, 'events'))
  const ofOther = events(sub(urlA.replace('/g/g1/main?', '/g/gb/other?'), 'events'))
  await sleep(300)
  const r = await b.call('run', { code: `yield* task('other', function* () { yield g.addGraph('gb'); yield view.name('gb', 'main', yield view.make('gb')) })` })
  assert.ok(!r.isError, r.content[0].text)
  await sleep(1500)
  assert.ok(ofGb.all().some(e => e.kind === 'moved'), 'no moved event on the page of gb after a move of session b')
  assert.deepEqual(ofG1.all(), [], 'the page of g1 got an event for a write to gb')
  assert.deepEqual(ofOther.all(), [], 'the page of another name got an event')
  ofGb.req.destroy(); ofG1.req.destroy(); ofOther.req.destroy()
})

await test('each move has its version as its id; a page that comes back gets the newest move that it missed', async () => {
  const d = JSON.parse((await request(sub(urlA, 'data'))).body)
  const ev = events(`${sub(urlA, 'events')}&since=${d.moved}`)
  await sleep(300)
  assert.deepEqual(ev.all(), [], 'a page at the head gets no event when it connects')
  const fly = await a.call('run', { code: `return yield cam.fly('g1', { x: 0, y: 0 })` })
  assert.ok(!fly.isError, fly.content[0].text)
  const add = await a.call('run', { code: `yield* task('more', function* () { yield g.addNodes('g1', [{ id: 'm' }]) })` })
  assert.ok(!add.isError, add.content[0].text)
  await sleep(300)
  assert.deepEqual(ev.all().map(e => e.kind), ['fly'], 'a write that does not move the name sends no event: a view never changes')
  const r = await a.call('run', { code: `return yield* task('refresh', function* () { return yield view.refresh('g1', 'main') })` })
  assert.ok(!r.isError, r.content[0].text)
  const fresh = JSON.parse(r.content[0].text).result
  const undo = await a.call('run', { code: `return yield g.undo('g1')` })
  assert.ok(!undo.isError, undo.content[0].text)
  await sleep(300)
  const moves = ev.all().filter(e => e.kind === 'moved')
  assert.deepEqual(moves.map(e => e.view), [fresh, d.view], 'the refresh, then the undo of it')
  assert.ok(d.moved < moves[0].id && moves[0].id < moves[1].id)
  // The refresh keeps the nodes and the positions, so the change is empty; the undo goes back from the refresh.
  assert.deepEqual(moves.map(e => [e.from, e.change]), [[d.view, { nodes: [], drop: [], edges: [], cut: [] }], [fresh, { nodes: [], drop: [], edges: [], cut: [] }]])
  ev.req.destroy()
  const back = events(sub(urlA, 'events'), { lastId: d.moved })
  await sleep(300)
  assert.deepEqual(back.all(), [{ kind: 'moved', view: d.view, id: moves[1].id, from: d.view, change: { nodes: [], drop: [], edges: [], cut: [] } }], 'only the newest move, as a change from the view of the id that the page sent')
  back.req.destroy()
  const now = events(sub(urlA, 'events'), { lastId: moves[1].id })
  await sleep(300)
  assert.deepEqual(now.all(), [], 'a page that comes back at the head does not read again')
  now.req.destroy()
})

await test('a write on the name sends the change to the page, and view.pages lists the open pages', async () => {
  const d = JSON.parse((await request(sub(urlA, 'data'))).body)
  const ev = events(`${sub(urlA, 'events')}&since=${d.moved}`)
  await sleep(300)
  const pages = await a.call('run', { code: `return yield view.pages('g1')` })
  assert.ok(!pages.isError, pages.content[0].text)
  assert.deepEqual(JSON.parse(pages.content[0].text).result, [{ name: { tag: 'some', value: 'main' }, view: { tag: 'some', value: d.view } }])
  // m is in the newest version (the task "more" above), and not in the view of main.
  const r = await a.call('run', { code: `return yield* task('add', function* () { return yield view.add('g1', 'main', ['m']) })` })
  assert.ok(!r.isError, r.content[0].text)
  const w = JSON.parse(r.content[0].text).result
  await sleep(300)
  const moves = ev.all().filter(e => e.kind === 'moved')
  assert.deepEqual(moves.map(({ id, ...e }) => e), [{ kind: 'moved', view: w, from: d.view, change: { nodes: [['m', null, null, null, []]], drop: [], edges: [], cut: [] } }])
  ev.req.destroy()
})

await test('each move sends the nodes and edges that changed, went or came, and a drop sends no change', async () => {
  const run = async code => { const r = await a.call('run', { code }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text).result }
  const ev = events(sub(urlA.replace('/g/g1/main?', '/g/gd/main?'), 'events'))
  await sleep(300)
  await run(`yield* task('gd', function* () {
    yield g.addGraph('gd')
    yield g.addNodes('gd', [{ id: 'p', labels: ['P'] }, { id: 'q' }, { id: 'r' }])
    yield g.addEdges('gd', [{ id: 'pq', src: 'p', tgt: 'q', label: 'L' }])
    yield view.show('gd', 'main', ['p', 'q', 'r'])
    yield view.place('gd', 'main', [['p', 0, 0], ['q', 1, 0], ['r', 2, 0]])
  })`)
  await until('the first event', () => ev.all().length === 1)
  const moved = () => ev.all().slice(1).map(({ id, view, from, ...e }) => e)
  // A new edge of the newest version, and a node that moved.
  await run(`yield* task('edge', function* () { yield g.addEdges('gd', [{ id: 'qr', src: 'q', tgt: 'r' }]); yield view.place('gd', 'main', [['p', 5, 5]]) })`)
  await until('the edge event', () => moved().length === 1)
  assert.deepEqual(moved()[0], { kind: 'moved', change: { nodes: [['p', 'P', 5, 5, []]], drop: [], edges: [['qr', 'q', 'r', null, []]], cut: [] } })
  // A node that went, and the edge that it cuts.
  await run(`yield* task('rm', function* () { yield view.remove('gd', 'main', ['r']) })`)
  await until('the remove event', () => moved().length === 2)
  assert.deepEqual(moved()[1], { kind: 'moved', change: { nodes: [], drop: ['r'], edges: [], cut: ['qr'] } })
  // A drop: the page shows no view, so there is no change to apply.
  await run(`yield* task('drop', function* () { yield view.drop('gd', 'main') })`)
  await until('the drop event', () => moved().length === 3)
  assert.deepEqual(ev.all().at(-1).view, null)
  assert.deepEqual(moved()[2], { kind: 'moved' })
  ev.req.destroy()
})

await test('a read of a view that does not match its graph gives the data and warnings, in the run result and to the page', async () => {
  const run = async code => JSON.parse((await a.call('run', { code })).content[0].text)
  await run(`yield* task('gw', function* () {
    yield g.addGraph('gw'); yield g.addNodes('gw', [{ id: 'a' }, { id: 'b' }]); yield g.addEdges('gw', [{ id: 'ab', src: 'a', tgt: 'b' }])
    yield view.show('gw', 'main', ['a', 'b'], { edges: [{ id: 'ab', width: 2 }] })
  })`)
  const clean = await run(`return yield* view.edgeLooks('gw', 'main')`)
  assert.deepEqual(Object.keys(clean), ['result', 'logs'], 'no problem: no warnings key')
  // Only a change from outside the store code can break a view: here, SQL on the file of the store.
  const db = new DatabaseSync(path.join(DATA, 'quiver-2.db'))
  db.exec("DELETE FROM edge WHERE graph = 'gw' AND id = 'ab'")
  db.close()
  const ok = await run(`return yield* view.edgeLooks('gw', 'main')`)
  assert.deepEqual(Object.keys(ok), ['warnings', 'result', 'logs'])
  assert.deepEqual(ok.result.map(r => r[0]), ['ab'], 'the read gives what it can')
  assert.equal(ok.warnings.length, 1)
  assert.match(ok.warnings[0], /^view \d+ does not match version \d+ of graph gw: it has looks of edges that the version does not have: "ab"$/)
  // A long result is cut at its end: the warnings come before it, so the cut keeps them.
  const long = (await a.call('run', { code: `yield* view.nodes('gw', 'main'); return 'x'.repeat(30000)` })).content[0].text
  assert.match(long, /cut at 20000 characters/)
  assert.match(long, /"warnings": \[\n  "view \d+ does not match version \d+ of graph gw: it has looks of edges that the version does not have: \\"ab\\""/)
  const bad = await run(`yield* view.nodes('gw', 'main'); throw new Error('stop')`)
  assert.deepEqual(Object.keys(bad), ['error', 'committed', 'rolledBack', 'warnings', 'logs'], 'a failed run has its warnings too, before logs')
  const page = urlOf(await a.call('view', { graph: 'gw' }))
  const d = JSON.parse((await request(sub(page, 'data'))).body)
  assert.deepEqual(d.warnings, ok.warnings, 'the page gets the same warnings')
  assert.deepEqual(d.edges, [], 'and draws what it can')
})

await test('the CA certificate is served', async () => {
  const r = await request(`https://127.0.0.1:${port}/ca.pem`)
  assert.equal(r.status, 200)
  assert.equal(r.body, CA.toString())
})

await test('a session that ends removes its route; the other page stays', async () => {
  a.end()
  await until('session a exits', () => a.child.exitCode !== null)
  assert.equal(a.child.exitCode, 0)
  await until('the page of a is gone', async () => await status(urlA) === 404)
  assert.equal(await status(urlB), 200)
  assert.equal(sockets().length, 1)
})

await test('the daemon exits after the grace when the last session left', async () => {
  b.end()
  await until('session b exits', () => b.child.exitCode !== null)
  assert.deepEqual(sockets(), [])
  await until('the daemon exits', () => !daemons().length, GRACE + 5000)
  assert.equal(await listening(), false, 'the port is released')
})

for (const s of [a, b]) if (s.child.exitCode === null) s.child.kill()
for (const d of daemons()) process.kill(d.pid)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
