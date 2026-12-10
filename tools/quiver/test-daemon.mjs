#!/usr/bin/env node
// Checks the page server of quiver and the daemon that holds the port (a copy of the wingman daemon, rules 1 to 9):
// - idle until the first view call: no daemon, no socket;
// - one URL per session and graph, /<session id>/g/<graph id>?t=<token>, gated by the token of its session;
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
function session() {
  const env = { ...process.env, QUIVER_DATA: DATA, QUIVER_GRACE_MS: String(GRACE) }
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

await test('view gives a token-gated URL for the graph', async () => {
  const r = await a.call('view', { graph: 'g1' })
  assert.ok(!r.isError, r.content[0].text)
  urlA = urlOf(r)
  assert.match(urlA, new RegExp(`^https://127\\.0\\.0\\.1:${port}/[0-9a-f]{12}/g/g1\\?t=[0-9a-f]{32}$`))
  const page = await request(urlA)
  assert.equal(page.status, 200)
  assert.match(page.body, /g1/)
  assert.notEqual(page.headers['x-frame-options']?.toUpperCase(), 'DENY', 'framing is not refused for all origins')
  assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the token in the URL does not leave in a Referer header')
  const u = new URL(urlA)
  assert.equal(await status(`${u.origin}${u.pathname}`), 403, 'no token')
  assert.equal(await status(`${u.origin}${u.pathname}?t=${'0'.repeat(32)}`), 403, 'wrong token')
})

await test('a graph id that is not legal is refused', async () => {
  const r = await a.call('view', { graph: '../x' })
  assert.ok(r.isError)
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

await test('run builds a graph from CSV, and the page gets its data, a change and a fly', async () => {
  fs.writeFileSync(path.join(tmp, 'n.csv'), 'id,kind\na,Person\nb,Person\nc,City\n')
  fs.writeFileSync(path.join(tmp, 'e.csv'), 'src,tgt\na,b\na,b\nb,c\n')
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  const r = await a.call('run', { code: `
    yield* task('import', function* () {
      yield g.addGraph('g1')
      yield g.addNodes('g1', [])
      yield io.importCsv('g1', { nodes: { path: ${JSON.stringify(path.join(tmp, 'n.csv'))}, label: 'kind' }, edges: { path: ${JSON.stringify(path.join(tmp, 'e.csv'))} } })
      yield g.layout('g1')
    })
    return yield g.count('g1')` })
  assert.ok(!r.isError, r.content[0].text)
  assert.deepEqual(JSON.parse(r.content[0].text).result, { nodes: 3, edges: 3 })
  const data = JSON.parse((await request(sub(urlA, 'data'))).body)
  assert.deepEqual(data.nodes.map(n => n.slice(0, 2)), [['a', 'Person'], ['b', 'Person'], ['c', 'City']])
  assert.ok(data.nodes.every(n => typeof n[2] === 'number' && typeof n[3] === 'number'), 'each node has a position')
  assert.deepEqual(data.edges, [[0, 1, null], [0, 1, null], [1, 2, null]])
  const fly = await a.call('run', { code: `return yield cam.fly('g1', { node: 'c' })` })
  assert.deepEqual(JSON.parse(fly.content[0].text).result, { pages: 1 })
  await sleep(200)
  const kinds = ev.all().map(e => e.kind)
  assert.ok(kinds.includes('changed') && kinds.includes('fly'), JSON.stringify(kinds))
  const c = data.nodes[2], f = ev.all().find(e => e.kind === 'fly')
  assert.deepEqual([f.x, f.y], [c[2], c[3]])
  ev.req.destroy()
})

await test('the agent reads the viewport that an open page sent, and no viewport of a graph with no page', async () => {
  const vp = JSON.stringify({ x: 1, y: 2, zoom: 3, width: 4, height: 5, evil: '<x>' })
  assert.equal((await request(sub(urlA, 'viewport'), { method: 'POST', body: vp })).status, 409, 'no page is open')
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result, { x: 0, y: 0, zoom: 1, width: 0, height: 0 }, 'no page: the empty viewport')
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result, { x: 0, y: 0, zoom: 1, width: 0, height: 0 }, 'an open page that shows no graph yet')
  assert.equal((await request(sub(urlA, 'viewport'), { method: 'POST', body: vp })).status, 204)
  const ev2 = events(sub(urlA, 'events'))
  await sleep(200)
  assert.equal(JSON.parse((await a.call('run', { code: `return yield cam.viewport('g1')` })).content[0].text).result.width, 4, 'a second page does not replace the viewport of the first')
  ev2.req.destroy()
  const r = await a.call('run', { code: `return yield cam.viewport('g1')` })
  assert.deepEqual(JSON.parse(r.content[0].text).result, { x: 1, y: 2, zoom: 3, width: 4, height: 5 })
  assert.equal((await request(`${sub(urlA, 'viewport').split('?')[0]}`, { method: 'POST', body: '{}' })).status, 403, 'no token')
  ev.req.destroy()
  await sleep(200)
})

await test('when the last page of a graph closes, the agent reads the empty viewport', async () => {
  const ev = events(sub(urlA, 'events'))
  await sleep(200)
  await request(sub(urlA, 'viewport'), { method: 'POST', body: JSON.stringify({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }) })
  ev.req.destroy()
  await sleep(200)
  const r = await a.call('run', { code: `return yield cam.viewport('g1')` })
  assert.deepEqual(JSON.parse(r.content[0].text).result, { x: 0, y: 0, zoom: 1, width: 0, height: 0 })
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
})

await test('another session cannot write the graph of this session', async () => {
  const r = await b.call('run', { code: `yield* task('steal', function* () { yield g.addNodes('g1', [{ id: 'q' }]) })` })
  assert.ok(r.isError)
  assert.match(r.content[0].text, /another session/)
})

await test('a page follows the writes of another session to its graph, and only to its graph', async () => {
  const ofGb = events(sub(urlA.replace('/g/g1?', '/g/gb?'), 'events')), ofG1 = events(sub(urlA, 'events'))
  await sleep(300)
  const r = await b.call('run', { code: `yield* task('other', function* () { yield g.addGraph('gb') })` })
  assert.ok(!r.isError, r.content[0].text)
  await sleep(1500)
  assert.ok(ofGb.all().some(e => e.kind === 'changed'), 'no changed event on the page of gb after a write of session b')
  assert.ok(!ofG1.all().some(e => e.kind === 'changed'), 'the page of g1 reloaded for a write to gb')
  ofGb.req.destroy(); ofG1.req.destroy()
})

await test('each changed event has the version as its id; a page that comes back gets the changes that it missed', async () => {
  const d = JSON.parse((await request(sub(urlA, 'data'))).body)
  assert.ok(Number.isInteger(d.version) && d.version > 0, `the data gives its version: ${d.version}`)
  const ev = events(`${sub(urlA, 'events')}&since=${d.version}`)
  await sleep(300)
  assert.deepEqual(ev.all(), [], 'a page at the head gets no event when it connects')
  const fly = await a.call('run', { code: `return yield cam.fly('g1', { x: 0, y: 0 })` })
  assert.ok(!fly.isError, fly.content[0].text)
  await sleep(300)
  assert.deepEqual(ev.all().map(e => e.kind), ['fly'], 'a run that writes nothing sends no changed event')
  const r = await a.call('run', { code: `yield* task('more', function* () { yield g.addNodes('g1', [{ id: 'm' }]) })` })
  assert.ok(!r.isError, r.content[0].text)
  await sleep(300)
  const changed = ev.all().filter(e => e.kind === 'changed')
  assert.equal(changed.length, 1)
  assert.ok(changed[0].id > d.version)
  ev.req.destroy()
  const back = events(sub(urlA, 'events'), { lastId: d.version })
  await sleep(300)
  assert.deepEqual(back.all().map(e => [e.kind, e.id]), [['changed', changed[0].id]], 'a page that comes back with an older version reads again')
  back.req.destroy()
  const now = events(sub(urlA, 'events'), { lastId: changed[0].id })
  await sleep(300)
  assert.deepEqual(now.all(), [], 'a page that comes back at the head does not read again')
  now.req.destroy()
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
