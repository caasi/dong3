#!/usr/bin/env node
// Checks the page server of quiver and the daemon that holds the port (a copy of the wingman daemon, rules 1 to 9):
// - idle until the first view call: no daemon, no socket;
// - one URL per session, graph and view name, /<session id>/g/<graph id>/<name>?t=<token>, or view id,
//   /<session id>/g/<graph id>/:<view id>?t=<token>, gated by the token of its session (the older /v/<view id> is a 301);
// - a page of a name gets each move of the name, with the version of the move as the event id;
// - two sessions share one daemon and one port;
// - a session that ends removes its route at once; the other session keeps its page;
// - the daemon exits after the grace when the last session left, and releases the port;
// - the page does not refuse all framing (a later wingman iframe needs it).
// Usage: node tools/quiver/test-daemon.mjs   (needs npm ci in plugins/quiver, bash and openssl)
import { spawn, execFileSync, execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN = path.join(REPO, 'plugins/quiver')
const { NAMESPACES } = await import(path.join(PLUGIN, 'server/reference.mjs'))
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
// A page's event stream: the parsed events so far, each with its SSE id (a string) when it has one. id is the place of the
// SSE id, "<name>/<view>/<1 if newest>". raw is the whole SSE id, with the commit after it: a browser sends that one back.
// lastId: the Last-Event-ID header that a browser sends when it opens the stream again after an error.
function events(url, { lastId } = {}) {
  const parse = block => {
    const f = Object.fromEntries(block.split('\n').map(l => /^(id|data): (.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2]]))
    if (f.data == null) return null
    const e = { ...JSON.parse(f.data), ...(f.id == null ? {} : { id: f.id.replace(/^(.*\/[01])\/\d+$/, '$1') }) }
    return Object.defineProperty(e, 'raw', { value: f.id, enumerable: false })
  }
  const ev = { text: '', all: () => ev.text.split('\n\n').slice(0, -1).map(parse).filter(Boolean) }
  ev.ats = () => ev.all().filter(e => e.kind === 'at')
  ev.req = https.get(url, { ca: CA, headers: lastId == null ? {} : { 'Last-Event-ID': String(lastId) } }, res => { ev.status = res.statusCode; res.on('data', c => ev.text += c); res.on('end', () => { ev.ended = true }) })
  ev.req.on('error', () => {})
  return ev
}
const sub = (pageUrl, part) => { const u = new URL(pageUrl); return `${u.origin}${u.pathname}/${part}${u.search}` }
// The URL of a place of the session of urlA: a page URL ("main/:12", ":12") or a bare name.
const placeUrl = (graph, seg, base = urlA) => { const u = new URL(base); return `${u.origin}${u.pathname.replace(/\/g\/.*$/, `/g/${graph}/${seg}`)}${u.search}` }
// The one event of the stream protocol, in short: [name, view, newest] of each at.
const atsOf = ev => ev.ats().map(e => [e.to.name, e.to.view, e.newest])
// The answer of the session for a bare name with no view yet: the daemon answers 404 with no text.
const noView = async url => { const r = await request(url); return r.status === 404 && /^no view named /.test(r.body) }
const status = url => request(url).then(r => r.status, () => 0)
const procs = () => execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n')
  .map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), args: m[2].trim() }))
const daemons = () => procs().filter(p => p.args.startsWith(`${process.execPath} ${path.join(DATA, 'daemon')}/daemon-v`))
const sockets = () => { try { return fs.readdirSync(path.join(DATA, 'sessions')).filter(f => f.endsWith('.sock')) } catch { return [] } }

// A minimal MCP client over stdio.
function session(data = DATA, extra = {}) {
  const env = { ...process.env, QUIVER_DATA: data, QUIVER_GRACE_MS: String(GRACE), ...extra }
  const child = spawn(process.execPath, [path.join(PLUGIN, 'server/quiver.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d; process.stderr.write(d) })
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
    child, stderr: () => stderr,
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      return r.result
    },
    tools: async () => (await rpc('tools/list')).result.tools,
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
const initA = await a.init(); await b.init()
let urlA, urlB

await test('the text of the server fits the limits of Claude Code, and the tool reference gives one namespace', async () => {
  assert.ok(initA.instructions.length <= 4096, `instructions: ${initA.instructions.length}`)
  const tools = await a.tools()
  assert.deepEqual(['run', 'reference', 'view'].filter(n => !tools.some(t => t.name === n)), [])
  for (const t of tools) assert.ok(t.description.length <= 4096, `${t.name}: ${t.description.length}`)
  const paragraphs = { g: ['Paths', 'Graphs', 'Edges', 'Words', 'Homomorphisms', 'Undo', 'Stored data'], view: ['Views', 'Pages of a view', 'Looks', 'Warnings'], io: ['Files'], cam: ['Pages', 'Places', 'Camera', 'Selection'] }
  for (const topic of NAMESPACES) {
    const r = await a.call('reference', { topic })
    assert.ok(!r.isError && r.content[0].text.includes(`declare namespace ${topic}`), topic)
    const rules = r.content[0].text.split('\nRules:\n')[1].split('\n')
    assert.deepEqual(rules.map(line => line.match(/^([A-Z][a-z ]+): \S/)?.[1]), paragraphs[topic], `${topic}: the paragraphs of its rules`)
  }
  assert.match(tools.find(t => t.name === 'run').description, /call the quiver tool reference/)
  const rules = initA.instructions.split('\n- ').slice(1)
  const markers = ['Start each write from the newest view', 'does not have the nodes that the newest view of the name shows', 'only when the user names its id', 'the result of the run has behind', 'tell the user which page', 'is behind with cam.go only when the user agrees', 'has warnings', 'The result has selection']
  assert.ok(initA.instructions.split('\n')[0].includes('call it before the first run'))
  assert.deepEqual(rules.map(rule => markers.filter(m => rule.includes(m))), markers.map(m => [m]), 'one agent rule for each marker, in this order')
  const bad = await a.call('reference', { topic: 'x' })
  assert.equal(bad.isError, true)
})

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
  assert.ok(await noView(urlOf(r1)), 'the session answers: no view of g0 yet')
})

await test('view gives a token-gated URL for a view name of the graph, main by default', async () => {
  const r = await a.call('view', { graph: 'g1' })
  assert.ok(!r.isError, r.content[0].text)
  urlA = urlOf(r)
  assert.match(urlA, new RegExp(`^https://127\\.0\\.0\\.1:${port}/[0-9a-f]{12}/g/g1/main\\?t=[A-Za-z0-9]{8}$`))
  assert.match(r.content[0].text, /No view has this name yet: the URL answers 404/)
  const page = await request(urlA)
  assert.deepEqual([page.status, page.body], [404, 'no view named main in graph g1'], 'a bare name with no view: 404 with one line of text')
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
  for (const p of ['/g/g1/v', '/g/g1/v/0', '/g/g1/v/999', '/g/g1/:0', '/g/g1/:999', '/g/g1/%3A1', '/g/g1/main/x', '/g/g1/main/data', '/g/g1/main/events', '/g/g1/main/:999', '/g/g1/v/:1']) {
    assert.equal(await status(`${u.origin}${u.pathname.replace('/g/g1/main', p)}${u.search}`), 404, p)
  }
})

await test('two sessions share one daemon and one port', async () => {
  urlB = urlOf(await b.call('view', { graph: 'g1' }))
  assert.equal(new URL(urlB).port, String(port))
  assert.notEqual(new URL(urlB).pathname.split('/')[1], new URL(urlA).pathname.split('/')[1], 'one session id each')
  assert.equal(daemons().length, 1)
  assert.ok(await noView(urlA))
  assert.ok(await noView(urlB))
  const tokenB = new URL(urlB).searchParams.get('t'), u = new URL(urlA)
  assert.equal(await status(`${u.origin}${u.pathname}?t=${tokenB}`), 403, 'the token of one session does not open the other')
})

let mainA  // the page URL of g1 main at its first view, from the 302 of the bare name
await test('run builds a graph from CSV and a view named main; the bare name answers 302 to its newest view, and the stream gives at and fly', async () => {
  fs.writeFileSync(path.join(tmp, 'n.csv'), 'id,kind\na,Person\nb,Person\nc,City\n')
  fs.writeFileSync(path.join(tmp, 'e.csv'), 'src,tgt\na,b\na,b\nb,c\n')
  const r = await a.call('run', { code: `
    yield* task('import', function* () {
      yield g.addGraph('/g/g1')
      yield g.addNodes('/g/g1', [])
      yield io.importCsv('/g/g1', { nodes: { path: ${JSON.stringify(path.join(tmp, 'n.csv'))}, label: 'kind' }, edges: { path: ${JSON.stringify(path.join(tmp, 'e.csv'))} } })
      const v = yield view.layout('/g/g1/:' + (yield view.make('/g/g1')))
      yield view.name('/g/g1/main/:' + v)
    })
    return [yield g.count('/g/g1'), yield view.of('/g/g1/main')]` })
  assert.ok(!r.isError, r.content[0].text)
  const [count, mainOf] = JSON.parse(r.content[0].text).result
  assert.equal(mainOf.tag, 'some', 'view.of gives some view')
  const main = mainOf.value
  assert.deepEqual(count, { nodes: 3, edges: 3 })
  const to = await request(urlA)
  const u = new URL(urlA)
  assert.deepEqual([to.status, to.headers.location], [302, `${u.pathname}/:${main}${u.search}`], 'the Location keeps the session prefix and the query')
  mainA = `${u.origin}${to.headers.location}`
  assert.equal(await status(mainA), 200)
  const data = JSON.parse((await request(sub(mainA, 'data'))).body)
  assert.equal(data.view, main)
  assert.deepEqual(data.nodes.map(n => n.slice(0, 2)), [['a', 'Person'], ['b', 'Person'], ['c', 'City']])
  assert.ok(data.nodes.every(n => typeof n[2] === 'number' && typeof n[3] === 'number'), 'each node has a position')
  assert.deepEqual(data.edges.map(e => e.slice(0, 3)), [[0, 1, null], [0, 1, null], [1, 2, null]])
  assert.ok(data.edges.every(e => typeof e[3] === 'string'), 'each edge has its id')
  const ev = events(sub(mainA, 'events'))
  await until('the first at', () => ev.ats().length)
  const fly = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { node: 'c', zoom: 2 })` })
  assert.deepEqual(JSON.parse(fly.content[0].text).result, { pages: 1 })
  await until('the fly', () => ev.all().some(e => e.kind === 'fly'))
  assert.deepEqual(ev.all().filter(e => e.kind !== 'selection'), [
    { kind: 'at', to: { graph: 'g1', name: 'main', view: main }, newest: main, id: `main/${main}/1` },
    { kind: 'fly', node: 'c', zoom: 2, ms: null },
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
  assert.deepEqual(JSON.parse((await request(sub(urlOf(one), 'data'))).body).nodes, data.nodes, 'the page of one view reads the same view')
})

await test('the agent reads the viewport that a page sent, for each selector, and none for a graph with no page', async () => {
  const post = (url, o) => request(sub(url, 'viewport'), { method: 'POST', body: JSON.stringify(o) })
  const vpOf = async sel => JSON.parse((await a.call('run', { code: `return yield cam.viewport(${JSON.stringify(`/g/g1/${sel}`)})` })).content[0].text).result
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }
  const id = Number(mainA.split('/:').at(-1).split('?')[0])
  assert.equal((await post(mainA, box)).status, 409, 'no page is open at this place')
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'no page: no viewport')
  const ev = events(sub(mainA, 'events'))
  await until('the first at', () => ev.ats().length)
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'an open page that sent no viewport yet')
  const part = await post(mainA, { x: 1, y: 2, zoom: 3, width: 4 })
  assert.deepEqual([part.status, part.body], [400, 'the field height of the viewport must be a finite number'], 'a viewport with a missing field is refused, not kept with a null')
  assert.equal((await post(mainA, { ...box, evil: '<x>' })).status, 204)
  for (const sel of ['main', `main/:${id}`]) assert.deepEqual(await vpOf(sel), { tag: 'some', value: box }, sel)
  assert.deepEqual(await vpOf(`:${id}`), { tag: 'none' }, 'a page of the name is not a page with no name')
  const ev2 = events(sub(placeUrl('g1', `:${id}`), 'events'))
  await until('the first at', () => ev2.ats().length)
  assert.equal((await post(placeUrl('g1', `:${id}`), { ...box, width: 9 })).status, 204)
  assert.equal((await vpOf(`:${id}`)).value.width, 9)
  assert.equal((await vpOf('main')).value.width, 4, 'the viewport of a place with no name is not a viewport of the name')
  ev2.req.destroy()
  assert.equal((await request(`${sub(mainA, 'viewport').split('?')[0]}`, { method: 'POST', body: '{}' })).status, 403, 'no token')
  ev.req.destroy()
  await sleep(200)
  assert.deepEqual(await vpOf('main'), { tag: 'none' }, 'the viewport goes with its stream')
})

await test('POST /viewport: 400 for a body that is not a JSON object, 413 for a body over the limit', async () => {
  for (const [what, data] of [['text', 'not json'], ['an empty body', ''], ['null', 'null'], ['an array', '[1]'], ['a number', '7']]) {
    const r = await request(sub(mainA, 'viewport'), { method: 'POST', body: data })
    assert.deepEqual([what, r.status], [what, 400])
  }
  const big = await request(sub(mainA, 'viewport'), { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(1024) }) })
  assert.equal(big.status, 413)
})

await test('cam.snapshot: each page of the place gets the request, and only the first answer for that request gives the picture', async () => {
  // A gray PNG of w by h px, in base64: the test page draws nothing.
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), b = Buffer.alloc(8 + body.length); b.writeUInt32BE(data.length, 0); body.copy(b, 4); b.writeUInt32BE(zlib.crc32(body), 4 + body.length); return b }
  const pngOf = (w, h) => { const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc(h * (w + 1)))), chunk('IEND', Buffer.alloc(0))]).toString('base64') }
  const PNG = pngOf(64, 64)
  const shotOf = (o = '') => a.call('run', { code: `return yield cam.snapshot('/g/g1/main'${o})` }).then(r => JSON.parse(r.content[0].text))
  const post = o => request(sub(mainA, 'answer'), { method: 'POST', body: JSON.stringify(o) })
  const id = Number(mainA.split('/:').at(-1).split('?')[0])
  const good = (rid, png = PNG) => ({ id: rid, png, width: 99, height: 99, box: { x: 0, y: 0, width: 2, height: 2 }, zoom: 0.5, view: 99999, names: { kind: 'tooMany', count: 901 }, marks: 2, evil: '<x>' })
  assert.deepEqual((await shotOf()).result, { kind: 'noPage' }, 'no page is open at the place')
  assert.match(JSON.stringify(await shotOf(', { px: 5000 }')), /px must be an integer from 16 to 2000/)
  assert.match(JSON.stringify(await shotOf(', { box: { x: 0, y: 0, width: 0, height: 1 } }')), /box must be \{x, y, width, height\} with a width and a height above 0/)
  assert.match(JSON.stringify(await shotOf(', { box: { x: 0, y: 0, width: 5e-324, height: 5e-324 } }')), /box must be/, 'a box whose zoom is not a finite number')
  assert.equal((await post(good('nope'))).status, 409, 'no request waits')
  const ev = events(sub(mainA, 'events'))
  await until('the first at', () => ev.ats().length)
  const asks = () => ev.all().filter(e => e.kind === 'snapshot')
  // The page answers: a wrong id and a body that is not a picture are refused, and the request still waits.
  const run = shotOf(', { box: { x: 0, y: 0, width: 2, height: 2 }, px: 64 }')
  await until('the request', () => asks().length === 1)
  const ask = asks()[0]
  assert.deepEqual([ask.box, ask.px, ask.view], [{ x: 0, y: 0, width: 2, height: 2 }, 64, id], 'the request names the view of the place')
  assert.equal((await post(good('0000000000000000'))).status, 409, 'an answer with another id')
  const notPng = await post({ ...good(ask.id), png: 'aGVsbG8=' })
  assert.deepEqual([notPng.status, notPng.body], [400, 'the field png must be a PNG file in base64'])
  const noChunk = await post({ ...good(ask.id), png: Buffer.from(PNG, 'base64').subarray(0, 8).toString('base64') })
  assert.equal(noChunk.status, 400, 'the signature of a PNG with no IHDR chunk is refused')
  const noEnd = await post({ ...good(ask.id), png: Buffer.from(PNG, 'base64').subarray(0, 40).toString('base64') })
  assert.equal(noEnd.status, 400, 'a PNG with no IEND chunk at its end is refused')
  assert.equal((await post({ ...good(ask.id), names: { kind: 'some' } })).status, 400, 'a names record of no known kind is refused')
  const small = await post(good(ask.id, pngOf(64, 32)))
  assert.deepEqual([small.status, small.body], [400, 'the picture must be 64 by 64 px'], 'the zoom of the result is true only for a picture of the px of the request')
  assert.equal((await post(good(ask.id))).status, 204)
  const { path: file, ...rest } = (await run).result
  assert.deepEqual(rest, { kind: 'ok', width: 64, height: 64, box: { x: 0, y: 0, width: 2, height: 2 }, zoom: 32, view: id, names: { kind: 'tooMany' }, marks: 2 }, 'the size of the PNG itself, and the view and the zoom of the request, not of the page')
  assert.deepEqual(fs.readFileSync(file), Buffer.from(PNG, 'base64'), 'the file is the PNG of the answer')
  assert.equal((await post(good(ask.id))).status, 409, 'a second answer to the same request')
  // No answer: the request ends at its time limit, and the late answer is dropped.
  const slow = shotOf()
  await until('the second request', () => asks().length === 2)
  assert.equal(asks()[1].box, null, 'no box: the page uses its viewport')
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

await test('a run with lang ts checks the types first: a type error writes nothing', async () => {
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

await test('a run error lists the tasks that the run committed before the error', async () => {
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
  const r = await a.call('run', { code: `yield* task('bad', function* () { yield g.addNodes('/g/g1', [{ id: 'z' }]); yield g.addEdges('/g/g1', [{ id: 'x', src: 'z', tgt: 'nope' }]) })` })
  assert.ok(r.isError)
  assert.equal(JSON.parse((await request(sub(mainA, 'data'))).body).nodes.length, 3)
})

await test('cam.fly refuses a zoom that is not a positive number, and an ms below 0', async () => {
  for (const z of [0, -1]) {
    const r = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { x: 0, y: 0, zoom: ${z} })` })
    assert.ok(r.isError, `zoom ${z}`)
    assert.match(r.content[0].text, /zoom must be a number above 0/)
  }
  for (const [ms, why] of [[-1, /ms must be a finite number of 0 or more/], ['Infinity', /ms is Infinity, which JSON cannot carry/]]) {
    const r = await a.call('run', { code: `return yield cam.fly('/g/g1/main', { x: 0, y: 0, zoom: 1, ms: ${ms} })` })
    assert.ok(r.isError, `ms ${ms}`)
    assert.match(r.content[0].text, why)
  }
  // The result has the same keys with or without a page (edsl/).
  assert.deepEqual(JSON.parse((await a.call('run', { code: `return yield* cam.fly('/g/no-page/main', { x: 0, y: 0, zoom: 1 })` })).content[0].text).result, { pages: 0 })
})

await test('another session cannot write the graph of this session', async () => {
  const r = await b.call('run', { code: `yield* task('steal', function* () { yield g.addNodes('/g/g1', [{ id: 'q' }]) })` })
  assert.ok(r.isError)
  assert.match(r.content[0].text, /another session/)
})

const runOk = async (code, who = a) => { const r = await who.call('run', { code }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text).result }
const runAll = async (code, who = a) => { const r = await who.call('run', { code }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text) }
const newestOf = async (graph, name) => (await runOk(`return yield view.of(${JSON.stringify(`/g/${graph}/${name}`)})`)).value

await test('a read of a view that does not match its graph gives the data and warnings, in the run result and to the page', async () => {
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

let older, foreign  // an older view of g1 main, and a view of another graph (gy)
const closeAll = async (...evs) => { for (const ev of evs) ev.req.destroy(); await sleep(200) }

await test('a move of the name takes the streams at the newest view to the new view, with a name or with none; the other streams stay and get the new newest view', async () => {
  const m0 = older = await newestOf('g1', 'main')
  await runOk(`yield* task('gy', function* () { yield g.addGraph('/g/gy'); yield view.show('/g/gy/main', []) })`)
  foreign = await newestOf('gy', 'main')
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

await test('a write on a name at an older view takes the streams of the name at that view, and no other stream', async () => {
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

await test('a page follows the moves of another session, and a page with no name follows a task of it that only made a view', async () => {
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

await test('in one run, each commit moves the streams before the next op: a write, then view.pages, cam.go and cam.fly see the new view', async () => {
  await runOk(`yield* task('gr', function* () { yield g.addGraph('/g/gr'); yield g.addNodes('/g/gr', [{ id: 'a' }, { id: 'b' }]); yield view.show('/g/gr/main', ['a']) })`)
  const r0 = await newestOf('gr', 'main')
  const ev = events(sub(placeUrl('gr', `main/:${r0}`), 'events'))
  await until('the first event', () => ev.ats().length)
  const r = await runOk(`const w = yield* task('add', function* () { return yield view.add('/g/gr/main', ['b']) })
    const pages = yield view.pages('/g/gr'), go = yield cam.go('/g/gr/main/:' + w, '/g/gr/main'), fly = yield cam.fly('/g/gr/main', { node: 'b', zoom: 2 })
    return { w, pages, go, fly }`)
  await until('the fly', () => ev.all().some(e => e.kind === 'fly'))
  assert.deepEqual(r.pages, [{ path: `/g/gr/main/:${r.w}`, name: { tag: 'some', value: 'main' }, view: r.w, newest: { tag: 'some', value: r.w }, pages: 1 }])
  assert.deepEqual(r.go, { pages: 1 }, 'the page is at the new view when the go selects it')
  assert.deepEqual(ev.all().map(e => e.kind === 'at' ? ['at', e.to.view] : [e.kind]), [['at', r0], ['selection'], ['at', r.w], ['selection'], ['at', r.w], ['selection'], ['fly']],
    'the move comes before the go and the fly')
  // A page at the newest view follows each move of one run in order: a move back to its view, then a move on.
  const r2 = await runOk(`return yield* task('far', function* () { return yield view.refresh('/g/gr/main') })`)
  await until('the move', () => ev.ats().at(-1).to.view === r2)
  const back = events(sub(placeUrl('gr', `main/:${r.w}`), 'events'))
  await until('its first event', () => back.ats().length)
  const r3 = await runOk(`yield* task('back', function* () { yield view.name('/g/gr/main/:${r.w}') })
    return yield* task('on', function* () { return yield view.refresh('/g/gr/main') })`)
  await until('the moves', () => back.ats().at(-1).to.view === r3)
  assert.deepEqual(atsOf(back), [['main', r.w, r2], ['main', r.w, r.w], ['main', r3, r3]])
  await closeAll(ev, back)
})

await test('a stream that opens again with a Last-Event-ID starts at its place, and a page with no name at the newest view when it was at the newest view', async () => {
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
    assert.equal(ev.ats()[0].to.graph, want[1] === foreign ? 'gy' : 'g1', why)
    await closeAll(ev)
  }
})

await test('an undo moves the name to a copy of the older view, and a page at the newest view follows it', async () => {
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
  const nodes = async id => JSON.parse((await request(sub(placeUrl('g1', `:${id}`), 'data'))).body).nodes
  assert.deepEqual(await nodes(copy), await nodes(before), 'the copy shows what the older view showed')
  await closeAll(ev, alone)
})

await test('a page with no name follows the newest descendant of its view: a sibling branch is not newer, and view.name does not take it', async () => {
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

await test('a drop of the name gives newest null to a page of the name; a page of its view with no name stays at its view', async () => {
  await runOk(`yield* task('gd', function* () { yield g.addGraph('/g/gd'); yield view.show('/g/gd/main', []) })`)
  const d0 = await newestOf('gd', 'main')
  const named = events(sub(placeUrl('gd', `main/:${d0}`), 'events')), alone = events(sub(placeUrl('gd', `:${d0}`), 'events'))
  await until('the first events', () => named.ats().length && alone.ats().length)
  await runOk(`yield* task('drop', function* () { yield view.drop('/g/gd/main') })`)
  await until('the drop', () => named.ats().length === 2)
  assert.deepEqual(atsOf(named), [['main', d0, d0], ['main', d0, null]])
  assert.equal(named.ats()[1].id, `main/${d0}/0`)
  assert.deepEqual(atsOf(alone), [[null, d0, d0]], 'a drop does not change the chain: no event')
  assert.ok(await noView(placeUrl('gd', 'main')), 'the bare name of a dropped name: 404')
  await runOk(`return yield g.undo('/g/gd')`)
  const copy = await newestOf('gd', 'main')
  await until('the undo', () => named.ats().length === 3 && alone.ats().length === 2)
  assert.deepEqual(atsOf(named), [['main', d0, d0], ['main', d0, null], ['main', copy, copy]], 'the undo made the copy from the view of the page: the page goes to the copy')
  assert.deepEqual(atsOf(alone), [[null, d0, d0], [null, copy, copy]], 'the copy is a child of the view where the name was dropped')
  await closeAll(named, alone)
})

await test('the result of a run has behind for a page of a graph that the run used that is not at its newest view; view.pages lists the places', async () => {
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

await test('cam.go sends a page to another graph: the page then follows the name of that graph, also after its stream opens again', async () => {
  const head = await newestOf('g1', 'main'), url = sub(placeUrl('g1', `main/:${head}`), 'events')
  const ev = events(url)
  await until('the first event', () => ev.ats().length)
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }
  assert.equal((await request(sub(placeUrl('g1', `main/:${head}`), 'viewport'), { method: 'POST', body: JSON.stringify(box) })).status, 204)
  const g0 = await newestOf('gy', 'main')
  const r = await runAll(`return yield cam.go('/g/g1/main', '/g/gy/main')`)
  assert.deepEqual(r.result, { pages: 1 })
  assert.equal('behind' in r, false, 'the page is at the newest view of gy')
  await until('the go', () => ev.ats().length === 2)
  assert.deepEqual(ev.ats()[1].to, { graph: 'gy', name: 'main', view: g0 })
  assert.deepEqual(await runOk(`return yield view.pages('/g/g1')`), [], 'the page left g1')
  assert.deepEqual((await runOk(`return yield view.pages('/g/gy')`)).map(p => [p.path, p.pages]), [[`/g/gy/main/:${g0}`, 1]])
  assert.deepEqual(await runOk(`return yield cam.viewport('/g/gy/main')`), { tag: 'some', value: box }, 'the stream keeps its viewport')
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
  assert.deepEqual(again.ats()[0].to, { graph: 'gy', name: 'main', view: g1 }, 'it stays in gy')
  // A go to a place with no name: the page then follows no name. The only op of the run is the cam op, so its places
  // must mark g1 as used for behind to name the page there.
  const back = await runAll(`return yield cam.go('/g/gy/main', '/g/g1/:${older}')`)
  assert.deepEqual(back.result, { pages: 1 })
  assert.deepEqual(back.behind?.map(b => [b.graph, b.path, b.name]), [['g1', `/g/g1/:${older}`, { tag: 'none' }]], 'the go used g1')
  await until('the go back', () => again.ats().length === 2)
  assert.deepEqual(again.ats()[1].to, { graph: 'g1', name: null, view: older })
  await closeAll(again)
})

const sels = ev => ev.all().filter(e => e.kind === 'selection').map(({ kind, ...sel }) => sel)
const postSel = (url, o) => request(sub(url, 'selection'), { method: 'POST', body: typeof o === 'string' ? o : JSON.stringify(o) })
const picked = (nodes = [], edges = []) => ({ nodes, edges })
const by = (tab, nodes, edges) => ({ session: `websession-${tab}`, ...picked(nodes, edges) })
const selectionOf = async (path, who = a) => runOk(`return yield cam.selection(${JSON.stringify(path)})`, who)
const selectAt = async (path, o, who = a) => runOk(`return yield cam.select(${JSON.stringify(path)}, ${JSON.stringify(o)})`, who)
const viewUrl = (graph, view) => placeUrl(graph, `:${view}`)
async function pageAt(url, tab) {
  const ev = events(`${sub(url, 'events')}&s=websession-${tab}`)
  await until('the selection of a new stream', () => sels(ev).length)
  return ev
}
// The server sees the end of a stream after the client ends it: this waits until no page is at the place.
const openRows = async (path, who) => (await selectionOf(path, who)).filter(r => r.page === 'open')
const closed = async (path, ...evs) => { await closeAll(...evs); await until('the end of the streams', async () => !(await openRows(path)).length) }
const last = ev => sels(ev).at(-1)
async function chain(graph) {
  await runOk(`yield* task('make', function* () {
    yield g.addGraph('/g/${graph}')
    yield g.addNodes('/g/${graph}', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    yield g.addEdges('/g/${graph}', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'bc', src: 'b', tgt: 'c' }])
    yield view.show('/g/${graph}/main', ['a', 'b', 'c'])
  })`)
  const all = await newestOf(graph, 'main')
  await runOk(`yield* task('less', function* () { yield view.remove('/g/${graph}/main', ['c']) })`)
  const less = await newestOf(graph, 'main')
  await runOk(`yield* task('again', function* () { yield view.add('/g/${graph}/main', ['c']) })`)
  return { all, less, again: await newestOf(graph, 'main') }
}

await test('POST /selection: 400 for a bad body, 413 over the limit, 409 with no page of the web session at the view, and the ids that the view does not have are dropped', async () => {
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

await test('a reload and a lost connection keep the selection of a web session, and two web sessions do not share one', async () => {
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

await test('a view change cuts the selection one time, and the server keeps the cut value', async () => {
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

await test('each graph has its own value: cam.go shows that of the other graph, and Back shows that of the first one again', async () => {
  const from = await chain('go1'), to = await chain('go2')
  const url = placeUrl('go1', `main/:${from.again}`), ev = await pageAt(url, 'go')
  await postSel(url, { session: 'websession-go', ...picked(['a', 'b']) })
  await runOk(`return yield cam.go('/g/go1/main', '/g/go2/main')`)
  await until('the go', () => sels(ev).length === 3)
  assert.deepEqual(last(ev), picked(), 'the node a of go2 is another node')
  await postSel(placeUrl('go2', `main/:${to.again}`), { session: 'websession-go', ...picked(['c']) })
  await until('the echo', () => sels(ev).length === 4)
  await closeAll(ev)
  const back = await pageAt(url, 'go')
  assert.deepEqual(sels(back), [picked(['a', 'b'])])
  await closeAll(back)
})

await test('cam.select reaches each page at the place, the run result carries the rows that are not empty, and no selection is a write of the graph', async () => {
  const v = await chain('op'), main = `/g/op/main/:${v.again}`
  const history = () => runOk(`return (yield g.history('/g/op')).length`)
  const before = await history()
  assert.deepEqual(await selectionOf('/g/op/main'), [], 'no open page')
  assert.deepEqual(await selectAt('/g/op/main', { nodes: ['a'] }), [])
  const x = await pageAt(placeUrl('op', `main/:${v.again}`), 'x'), y = await pageAt(placeUrl('op', `main/:${v.again}`), 'y')
  const other = await pageAt(viewUrl('op', v.less), 'z')
  assert.equal((await runAll(`return yield g.count('/g/op')`)).selection, undefined, 'nothing is selected: no key')
  const rows = [by('x', ['a', 'c'], ['bc']), by('y', ['a', 'c'], ['bc'])].map(r => ({ session: r.session, view: v.again, page: 'open', nodes: r.nodes, edges: r.edges }))
  assert.deepEqual(await selectAt('/g/op/main', { nodes: ['c', 'a', 'gone'], edges: ['bc'] }), rows)
  await until('the events', () => sels(x).length === 2 && sels(y).length === 2)
  assert.deepEqual([last(x), last(y), sels(other).length], [picked(['a', 'c'], ['bc']), picked(['a', 'c'], ['bc']), 1], 'a page with no name is not at /g/op/main')
  const carried = rows.map(r => ({ path: main, ...r, nodes: r.nodes.length, edges: r.edges.length }))
  assert.deepEqual((await runAll(`return yield g.count('/g/op')`)).selection, carried)
  const failed = JSON.parse((await a.call('run', { code: `yield g.count('/g/op'); throw new Error('x')` })).content[0].text)
  assert.deepEqual(failed.selection, carried, 'a failed run has the key too')
  // One place, and the view of each page cuts for that page.
  assert.deepEqual(await selectAt(`/g/op/:${v.less}`, { nodes: ['b', 'c'] }), [{ session: 'websession-z', view: v.less, page: 'open', ...picked(['b']) }])
  assert.equal(await history(), before, 'g.history has no selection')
  for (const code of [
    `yield* task('t', function* () { yield cam.select('/g/op/main', {}) })`,
    `yield* task('t', function* () { yield cam.selection('/g/op/main') })`,
    `return yield cam.select('/g/op/:999999', {})`,
    `return yield cam.selection('/g/post/:${v.all}')`,
  ]) assert.ok((await a.call('run', { code })).isError, code)
  await closeAll(x, y, other)
})

await test('a page that is away: its row, cam.select on it, the run result, and the value that a new stream gets', async () => {
  const v = await chain('away'), main = `/g/away/main/:${v.again}`, url = placeUrl('away', `main/:${v.again}`)
  const row = (nodes, edges) => ({ session: 'websession-away', view: v.again, page: 'away', ...picked(nodes, edges) })
  const ev = await pageAt(url, 'away'), empty = await pageAt(url, 'empty')
  assert.deepEqual(await selectAt(`/g/away/:${v.less}`, { nodes: ['a'] }), [], 'no page and no away row is at that view: no row')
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
  assert.deepEqual(await selectAt('/g/away/main', { nodes: ['b', 'gone'] }), [row(['b'])], 'cut to the last view')
  assert.deepEqual(await selectionOf(main), [row(['b'])])
  const back = await pageAt(url, 'away')
  assert.deepEqual(sels(back), [picked(['b'])])
  assert.deepEqual(await selectionOf(main), [{ ...row(['b']), page: 'open' }], 'one row, and it is open')
  await closed('/g/away/main', back)
  // An empty value ends the away row.
  assert.deepEqual(await selectAt(main, {}), [row()])
  assert.deepEqual(await selectionOf(main), [])
})

await test('a web session is open in one graph and away in another', async () => {
  const g = await chain('here'), h = await chain('there')
  const gAt = `/g/here/main/:${g.again}`, hAt = `/g/there/main/:${h.again}`
  const first = await pageAt(placeUrl('here', `main/:${g.again}`), 'two-graphs')
  await selectAt(gAt, { nodes: ['a'] })
  await until('the event', () => sels(first).length === 2)
  await closed(gAt, first)
  const second = await pageAt(placeUrl('there', `main/:${h.again}`), 'two-graphs')
  await selectAt(hAt, { nodes: ['b'] })
  await until('the event of the other graph', () => sels(second).length === 2)
  const who = { session: 'websession-two-graphs' }
  assert.deepEqual(await selectionOf(gAt), [{ ...who, view: g.again, page: 'away', ...picked(['a']) }])
  assert.deepEqual(await selectionOf(hAt), [{ ...who, view: h.again, page: 'open', ...picked(['b']) }])
  // cam.go takes the stream to another graph with no close: the web session is then away from the graph that it left.
  await runOk(`return yield cam.go('/g/there/main', '/g/here/main')`)
  await until('the go', () => sels(second).length === 3)
  assert.deepEqual(last(second), picked(['a']))
  assert.deepEqual(await selectionOf(hAt), [{ ...who, view: h.again, page: 'away', ...picked(['b']) }])
  await closeAll(second)
})

await test('two streams of one web session at two views: the away row has the view of the stream that closed last', async () => {
  const v = await chain('order'), at = view => `/g/order/:${view}`
  const older = await pageAt(viewUrl('order', v.all), 'order')
  await selectAt(at(v.all), { nodes: ['a'] })
  const newer = await pageAt(viewUrl('order', v.less), 'order')
  await closed(at(v.less), newer)
  await closed(at(v.all), older)
  assert.deepEqual(await selectionOf(at(v.all)), [{ session: 'websession-order', view: v.all, page: 'away', ...picked(['a']) }])
  assert.deepEqual(await selectionOf(at(v.less)), [])
})

await test('a selection ends with the server process', async () => {
  const v = await chain('proc')
  const start = async (extra) => {
    const c = session(DATA, extra)
    await c.init()
    const url = placeUrl('proc', `:${v.all}`, urlOf(await c.call('view', { graph: 'proc', view: v.all })))
    return { c, url }
  }
  const one = await start()
  const ev = await pageAt(one.url, 'proc')
  await selectAt(`/g/proc/:${v.all}`, { nodes: ['b'] }, one.c)
  await until('the event', () => sels(ev).length === 2)
  await closeAll(ev)
  one.c.end()
  const two = await start()
  const next = await pageAt(two.url, 'proc')
  assert.deepEqual(sels(next), [picked()])
  await closeAll(next)
  two.c.end()
})

await test('the values of a web session go some time after its last stream closed, and not while one is open', async () => {
  const v = await chain('ttl'), at = `/g/ttl/:${v.all}`
  const c = session(DATA, { QUIVER_SELECTION_KEEP_MS: '1500' })
  await c.init()
  const url = placeUrl('ttl', `:${v.all}`, urlOf(await c.call('view', { graph: 'ttl', view: v.all })))
  const gone = async (...evs) => { await closeAll(...evs); await until('the end of the streams', async () => !(await openRows(at, c)).length) }
  let ev = await pageAt(url, 'ttl')
  await selectAt(at, { nodes: ['b'] }, c)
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

await test('GET /node and GET /edge: the details at the version of the view, and 404 for an item that the view does not have', async () => {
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

await test('cam.go sends the pages of a selector to a place, keeps their viewport, and gives the number of pages', async () => {
  const head = await newestOf('g1', 'main')
  await runOk(`yield* task('other', function* () { yield view.name('/g/g1/other/:${older}') })`)
  const p1 = events(sub(placeUrl('g1', `main/:${head}`), 'events')), p2 = events(sub(placeUrl('g1', `main/:${older}`), 'events'))
  const p3 = events(sub(placeUrl('g1', `:${older}`), 'events'))
  await until('the first events', () => [p1, p2, p3].every(ev => ev.ats().length))
  const box = { x: 1, y: 2, zoom: 3, width: 4, height: 5 }
  assert.equal((await request(sub(placeUrl('g1', `main/:${head}`), 'viewport'), { method: 'POST', body: JSON.stringify(box) })).status, 204)
  const go = (from, to) => runOk(`return yield cam.go(${JSON.stringify(`/g/g1/${from}`)}, ${JSON.stringify(`/g/g1/${to}`)})`)
  assert.deepEqual(await go(`main/:${older}`, `main/:${head}`), { pages: 1 }, 'name/:id')
  assert.deepEqual(await go(`:${older}`, 'other'), { pages: 1 }, 'a name: its newest view, and the page follows that name')
  assert.deepEqual(await go('main', `other/:${head}`), { pages: 2 }, 'name/:id, for each page of main at any view')
  assert.deepEqual(await go('nobody', `main/:${head}`), { pages: 0 })
  await until('the gos', () => p1.ats().length === 2 && p2.ats().length === 3 && p3.ats().length === 2)
  assert.deepEqual(atsOf(p1), [['main', head, head], ['other', head, older]])
  assert.deepEqual(atsOf(p2), [['main', older, head], ['main', head, head], ['other', head, older]])
  assert.deepEqual(atsOf(p3), [[null, older, head], ['other', older, older]], 'the writes on main made descendants of older, so its newest view is head, also while other is at older')
  assert.deepEqual(await runOk(`return yield cam.viewport('/g/g1/other/:${head}')`), { tag: 'some', value: box }, 'a go keeps the stream, so it keeps the viewport')
  for (const to of ['/g/g1/:999999', `/g/g1/:${foreign}`, `/g/g1/main/:${foreign}`, '/g/g1/nobody', `/g/g1/v/:${head}`, `/g/nograph/main`]) {
    const r = await a.call('run', { code: `return yield cam.go('/g/g1/main', ${JSON.stringify(to)})` })
    assert.ok(r.isError, `cam.go to ${to} is an error`)
    assert.match(r.content[0].text, /is not a view of graph g1|no view named nobody|is not the path of a view|no view named main in graph nograph/)
  }
  assert.ok((await a.call('run', { code: `return yield cam.fly('/g/g1/:999999', { x: 0, y: 0, zoom: 1 })` })).isError, 'cam.fly refuses it too')
  // A page reads only committed views, so each cam op refuses to run inside a task: with a view id of the task, and also with a
  // name, whose pages would get the camera of the committed view.
  for (const op of [`cam.go('/g/g1/main', '/g/g1/:' + (yield view.make('/g/g1')))`, `cam.go('/g/g1/main', '/g/g1/main')`, `cam.fly('/g/g1/main', { x: 0, y: 0, zoom: 1 })`, `cam.viewport('/g/g1/main')`]) {
    const open = await a.call('run', { code: `return yield* task('t', function* () { return yield ${op} })` })
    assert.ok(open.isError, op)
    assert.match(JSON.parse(open.content[0].text).error, /^Error: cam\.\w+ cannot run inside a task: a page reads only committed views, so call the cam op after the task ends$/, op)
  }
  await runOk(`yield* task('drop other', function* () { yield view.drop('/g/g1/other') })`)
  await closeAll(p1, p2, p3)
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
  assert.equal(await status(urlB), 302, 'the name of session b has a view now: its bare name answers 302')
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
