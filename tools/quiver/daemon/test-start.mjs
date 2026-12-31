// Daemon tests of quiver: the start and the end of the page server and of the daemon that holds the port (a copy of the
// wingman daemon, rules 1 to 9), and the text that the server gives to the agent:
// - idle until the first view call: no daemon, no socket;
// - one URL for each session, graph and view name, gated by the token of its session;
// - a session that ends removes its route at once; the other session keeps its page;
// - the daemon exits after the grace when the last session left, and releases the port;
// - the page does not refuse all framing (a later wingman iframe needs it).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { end, sleep, until, urlOf, GRACE } from '../harness.mjs'
import { daemonWorld } from './harness.mjs'
import { NAMESPACES } from '../../../plugins/quiver/server/reference.mjs'

// Each test has a data directory and a daemon of its own: these tests read whether a daemon runs.
async function fresh(t) { const w = await daemonWorld(); t.after(() => w.close()); return w }
// For a world of a test that went over its time limit.
after(end)

test('the text of the server fits the limits of Claude Code, and the tool reference gives one namespace', async t => {
  const { open } = await fresh(t), a = await open(), initA = a.hello
  assert.ok(initA.instructions.length <= 4096, `instructions: ${initA.instructions.length}`)
  const tools = await a.tools()
  assert.deepEqual(['run', 'reference', 'view'].filter(n => !tools.some(t => t.name === n)), [])
  for (const t of tools) assert.ok(t.description.length <= 4096, `${t.name}: ${t.description.length}`)
  const paragraphs = { g: ['Paths', 'Graphs', 'Edges', 'Words', 'Homomorphisms', 'Showing a hom', 'Undo', 'Stored data'], view: ['Views', 'Pages of a view', 'Looks', 'Boxes', 'Warnings'], io: ['Files'], cam: ['Pages', 'Places', 'Sessions', 'Camera', 'Pictures', 'Picture of the page', 'Picture of a view', 'Results of a picture', 'Selection'] }
  for (const topic of NAMESPACES) {
    const r = await a.call('reference', { topic })
    assert.ok(!r.isError && r.content[0].text.includes(`declare namespace ${topic}`), topic)
    const rules = r.content[0].text.split('\nRules:\n')[1].split('\n')
    assert.deepEqual(rules.map(line => line.match(/^([A-Z][a-z ]+): \S/)?.[1]), paragraphs[topic], `${topic}: the paragraphs of its rules`)
  }
  const camLines = (await a.call('reference', { topic: 'cam' })).content[0].text.split('\n')
  const pictures = camLines.find(line => line.startsWith('Pictures: '))
  assert.match(pictures, /Use cam\.snapshot when the user refers to what the page shows/)
  assert.match(camLines.find(line => line.startsWith('Sessions: ')), /First read cam\.selection\(at\), and take the session of the row of the page/)
  assert.match(pictures, /Use cam\.render to examine a layout, or a part that the user does not look at/)
  assert.match(tools.find(t => t.name === 'run').description, /call the quiver tool reference/)
  const rules = initA.instructions.split('\n- ').slice(1)
  const markers = ['Start each write from the newest view', 'does not have the nodes that the newest view of the name shows', 'only when the user names its id', 'the result of the run has behind', 'tell the user which page', 'is behind with cam.go only when the user agrees', 'has warnings', 'The result has selection']
  assert.ok(initA.instructions.split('\n')[0].includes('call it before the first run'))
  assert.deepEqual(rules.map(rule => markers.filter(m => rule.includes(m))), markers.map(m => [m]), 'one agent rule for each marker, in this order')
  const bad = await a.call('reference', { topic: 'x' })
  assert.equal(bad.isError, true)
})

test('idle until the first view call', async t => {
  const { open, daemons, sockets, listening } = await fresh(t)
  await open()
  await sleep(300)
  assert.deepEqual(daemons(), [], 'no daemon')
  assert.deepEqual(sockets(), [], 'no session socket')
  assert.equal(await listening(), false, 'the port is free')
})

test('two view calls at once share one start', async t => {
  const { open, noView } = await fresh(t), a = await open()
  // The second call comes while the first one waits for the daemon. With on, it also asks the daemon for an address.
  const [r1, r2] = await Promise.all([a.call('view', { graph: 'g0' }), a.call('view', { graph: 'g0', on: '127.0.0.1' })])
  assert.ok(!r1.isError, r1.content[0].text)
  assert.ok(!r2.isError, r2.content[0].text)
  assert.equal(urlOf(r1), urlOf(r2))
  assert.ok(await noView(urlOf(r1)), 'the session answers: no view of g0 yet')
})

test('view gives a token-gated URL for a view name of the graph, main by default', async t => {
  const { open, port, request, status } = await fresh(t), a = await open()
  const r = await a.call('view', { graph: 'g1' })
  assert.ok(!r.isError, r.content[0].text)
  const urlA = urlOf(r)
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

test('a graph id or a view name that is not legal is refused', async t => {
  const { open, status } = await fresh(t), a = await open(), urlA = urlOf(await a.call('view', { graph: 'g1' }))
  for (const args of [{ graph: '../x' }, { graph: 'g1', name: 'v' }, { graph: 'g1', name: 'a/b' }, { graph: 'g1', view: 999 }, { graph: 'g1', name: 'main', view: 1 }]) {
    assert.ok((await a.call('view', args)).isError, JSON.stringify(args))
  }
  const u = new URL(urlA)
  for (const p of ['/g/g1/v', '/g/g1/v/0', '/g/g1/v/999', '/g/g1/:0', '/g/g1/:999', '/g/g1/%3A1', '/g/g1/main/x', '/g/g1/main/data', '/g/g1/main/events', '/g/g1/main/:999', '/g/g1/v/:1']) {
    assert.equal(await status(`${u.origin}${u.pathname.replace('/g/g1/main', p)}${u.search}`), 404, p)
  }
})

test('two sessions share one daemon and one port', async t => {
  const { open, port, daemons, status, noView } = await fresh(t), a = await open(), b = await open()
  const urlA = urlOf(await a.call('view', { graph: 'g1' })), urlB = urlOf(await b.call('view', { graph: 'g1' }))
  assert.equal(new URL(urlB).port, String(port))
  assert.notEqual(new URL(urlB).pathname.split('/')[1], new URL(urlA).pathname.split('/')[1], 'one session id each')
  assert.equal(daemons().length, 1)
  assert.ok(await noView(urlA))
  assert.ok(await noView(urlB))
  const tokenB = new URL(urlB).searchParams.get('t'), u = new URL(urlA)
  assert.equal(await status(`${u.origin}${u.pathname}?t=${tokenB}`), 403, 'the token of one session does not open the other')
})

test('the CA certificate is served', async t => {
  const { open, port, request, CA } = await fresh(t), a = await open()
  await a.call('view', { graph: 'g1' })
  const r = await request(`https://127.0.0.1:${port}/ca.pem`)
  assert.equal(r.status, 200)
  assert.equal(r.body, CA.toString())
})

test('a session that ends removes its route; the other page stays', async t => {
  const { open, sockets, status } = await fresh(t), a = await open(), b = await open()
  const urlA = urlOf(await a.call('view', { graph: 'g1' })), urlB = urlOf(await b.call('view', { graph: 'g1' }))
  const made = await a.call('run', { code: `yield* task('make', function* () { yield g.addGraph('/g/g1'); yield g.addNodes('/g/g1', [{ id: 'n' }]); yield view.show('/g/g1/main', ['n']) })` })
  assert.ok(!made.isError, made.content[0].text)
  a.end()
  await until('session a exits', () => a.child.exitCode !== null)
  assert.equal(a.child.exitCode, 0)
  await until('the page of a is gone', async () => await status(urlA) === 404)
  assert.equal(await status(urlB), 302, 'the name of session b has a view now: its bare name answers 302')
  assert.equal(sockets().length, 1)
})

test('the daemon exits after the grace when the last session left', async t => {
  const { open, daemons, sockets, listening } = await fresh(t), b = await open()
  await b.call('view', { graph: 'g1' })
  assert.equal(daemons().length, 1)
  b.end()
  await until('session b exits', () => b.child.exitCode !== null)
  assert.deepEqual(sockets(), [])
  await until('the daemon exits', () => !daemons().length, GRACE + 5000)
  assert.equal(await listening(), false, 'the port is released')
})
