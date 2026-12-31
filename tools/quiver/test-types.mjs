#!/usr/bin/env node
// Checks the types of the eDSL (plugins/quiver/server/edsl/) and the run with lang 'ts' (typecheck.mjs).
// Usage: node --test tools/quiver/test-types.mjs   (needs npm ci in plugins/quiver)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SERVER = path.join(REPO, 'plugins/quiver/server')
const { openStore } = await import(path.join(SERVER, 'store.mjs'))
const { makeOps } = await import(path.join(SERVER, 'ops.mjs'))
const { RUN_DESCRIPTION, TOPICS } = await import(path.join(SERVER, 'reference.mjs'))
const { runCode } = await import(path.join(SERVER, 'runtime.mjs'))
const { compileTs } = await import(path.join(SERVER, 'typecheck.mjs'))
// The directory, not NAMESPACES of reference.mjs: a file that NAMESPACES leaves out must fail these tests.
const EDSL = new Map(fs.readdirSync(path.join(SERVER, 'edsl')).map(f => [f.replace(/\.d\.ts$/, ''), fs.readFileSync(path.join(SERVER, 'edsl', f), 'utf8')]))
const OPS = [...EDSL].filter(([name]) => name !== 'types' && name !== 'run').flatMap(([ns, text]) => [...text.matchAll(/function (\w+)(?:<[^(]*>)?\(/g)].map(m => [ns, m[1]]))

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ts-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  const ops = makeOps(s, { fly: () => ({ pages: 0 }), viewport: () => ({ tag: 'none' }) })
  const abort = () => { const n = []; while (s.openTasks()) { n.push('task'); s.rollback() } return n }
  const run = async code => runCode(await compileTs(code), ops, abort, { wrapped: true })
  return { s, run, done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('each op has a type, and each type is an op', () => {
  const declared = OPS.map(([ns, fn]) => `${ns}.${fn}`)
  const ops = Object.keys(makeOps(null, null)).filter(k => k.includes('.'))
  assert.deepEqual(declared.sort(), ops.sort())
})

test('each line of edsl/ is in the description of run or in a topic', () => {
  const texts = [RUN_DESCRIPTION, ...TOPICS.values()]
  const lines = [...EDSL.values()].flatMap(text => text.split('\n')).filter(l => l.trim() !== '')
  const missing = lines.filter(l => !texts.some(t => t.includes(l)))
  assert.deepEqual(missing, [])
})

test('each file of edsl/ declares only its own part: some and none in types.d.ts, task and log in run.d.ts', () => {
  const parts = text => [...text.matchAll(/\bdeclare\s+(\w+)\s+(\w+)/g)].map(m => `${m[1]} ${m[2]}`)
  for (const [name, text] of EDSL) {
    const own = name === 'types' ? ['function some', 'const none'] : name === 'run' ? ['function task', 'function log'] : [`namespace ${name}`]
    assert.deepEqual(parts(text), own, `${name}.d.ts`)
  }
})

test('the types of each text check alone: types.d.ts with the file of one namespace, or with run.d.ts', () => {
  const tsc = path.join(path.dirname(createRequire(path.join(SERVER, 'typecheck.mjs')).resolve('typescript/package.json')), 'bin', 'tsc')
  const file = name => path.join(SERVER, 'edsl', `${name}.d.ts`)
  for (const name of [...new Set(OPS.map(([ns]) => ns)), 'run']) {
    const r = spawnSync(process.execPath, [tsc, '--noEmit', '--noResolve', '--strict', '--lib', 'es2024', '--types', '', '--pretty', 'false', file('types'), file(name)], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`)
  }
})

test('each op is in the topic of its namespace', () => {
  for (const [ns, fn] of OPS) assert.match(TOPICS.get(ns) ?? '', new RegExp(`function ${fn}(?:<[^(]*>)?\\(`), `${ns}.${fn}`)
})

test('the types refuse the misuse of options, null, sets and the old shapes', async () => {
  const misuse = `
  const w = yield* view.of('/g/G/main')
  // @ts-expect-error an Option is not a view id: the path is a string
  yield* view.get(\`/g/G/:\${w}\`)
  // A view id that the user gave is a part of the path.
  yield* view.get('/g/G/:3'); yield* view.get('/g/G/main/:3'); yield* view.place('/g/G/main/:3', [])
  // @ts-expect-error a graph is /g/<graph>, not its id
  yield* g.count('G')
  // @ts-expect-error a view is not a graph
  yield* g.count('/g/G/main')
  // @ts-expect-error a graph is not a view
  yield* view.get('/g/G')
  // @ts-expect-error a view id is a number
  yield* view.get('/g/G/main/:x')
  // @ts-expect-error the token is not a part of the path
  yield* view.get('/g/G/main?t=abc')
  // @ts-expect-error the two arguments of 0.13
  yield* view.show('G', 'main', [])
  yield* view.name('/g/G/main/:3')
  // @ts-expect-error view.name takes one path, the name at its view id
  yield* view.name('/g/G/main', 3 as ViewId)
  // @ts-expect-error view.name needs the view id
  yield* view.name('/g/G/main')
  // @ts-expect-error view.name needs the name
  yield* view.name('/g/G/:3')
  yield* view.make('/g/G', { from: '/g/G/main' }); yield* view.make('/g/G', { from: '/g/G/:3' })
  // @ts-expect-error from is the path of a view
  yield* view.make('/g/G', { from: 3 as ViewId })
  // @ts-expect-error from has the segments of a view path
  yield* view.make('/g/G', { from: '/g/G/main/extra' })
  // @ts-expect-error from is not a graph
  yield* view.make('/g/G', { from: '/g/G' })
  const made = yield* view.make('/g/G', { ids: ['a'] })
  yield* view.make('/g/G', { from: \`/g/G/:\${made}\`, positions: [] })
  for (const r of yield* view.names()) yield* view.make('/g/G', { from: r.path })
  for (const r of yield* view.pages('/g/G')) yield* view.make('/g/G', { from: r.path })
  // @ts-expect-error a hom is /h/<hom>
  yield* g.mapOf('h')
  // @ts-expect-error the target of 0.13
  yield* g.undo({ hom: 'h' })
  yield* g.undo('/h/h'); yield* g.undo('/g/G'); yield* g.undo()
  yield* g.addHom('/h/h2', '/g/G', '/g/T', { from: '/h/h' })
  // @ts-expect-error from is the path of a hom
  yield* g.addHom('/h/h2', '/g/G', '/g/T', { from: 'h' })
  // @ts-expect-error from has one segment after /h
  yield* g.addHom('/h/h2', '/g/G', '/g/T', { from: '/h/h/extra' })
  for (const r of yield* g.homs()) yield* g.addHom('/h/h3', '/g/G', '/g/T', { from: r.path })
  // The path of a row is the argument of an op.
  for (const r of yield* g.graphs()) yield* g.count(r.path)
  for (const r of yield* g.homs()) yield* g.mapOf(r.path)
  for (const r of yield* view.names()) { yield* view.layout(r.path); yield* view.of(r.path) }
  yield* view.layout('/g/G/main', { keep: 'none' }); yield* view.layout('/g/G/main', { keep: 'among' }); yield* view.layout('/g/G/main', { keep: 'beside' })
  // @ts-expect-error the keep of 0.17
  yield* view.layout('/g/G/main', { keep: true })
  for (const r of yield* view.pages('/g/G')) {
    yield* view.get(r.path); yield* cam.viewport(r.path, { session: 's' })
    // @ts-expect-error the path of a page has a view id: view.of takes a name
    yield* view.of(r.path)
    // @ts-expect-error the same for view.drop
    yield* view.drop(r.path)
  }
  const pick = (yield* g.count('/g/G')).nodes > 0
  yield* view.get(pick ? '/g/G/main' : '/g/G/:3')
  // @ts-expect-error each member of a union must be a path of the kind
  yield* view.get(pick ? '/g/G/main' : '/g/G')
  // @ts-expect-error the same for a graph
  yield* g.count(pick ? '/g/G' : '/h/H')
  // @ts-expect-error the same for a target, when one member is a view
  yield* g.undo(pick ? '/g/G' : '/g/G/main')
  yield* g.undo(pick ? '/g/G' : '/h/H')
  const gid: string = 'G'
  yield* g.count(\`/g/\${gid}\`)
  // @ts-expect-error a template with a name is not a graph
  yield* g.count(\`/g/\${gid}/main\`)
  // @ts-expect-error let gives a string: use const with as const
  let wide = \`/g/\${gid}\`; yield* g.count(wide)
  const narrow = \`/g/\${gid}\` as const; yield* g.count(narrow)
  // @ts-expect-error null is not an argument
  yield* g.nodes('/g/G', { where: { k: null } })
  // @ts-expect-error the patch of 0.4
  yield* g.setNodeProps('/g/G', [['a', { k: 1 }]])
  const rows = yield* view.nodes(w.tag === 'some' ? \`/g/G/:\${w.value}\` : '/g/G/main')
  // @ts-expect-error the rows of 0.4: [id, x, y]
  const [id, x, y] = rows[0]; void id; void x; void y
  // @ts-expect-error a label is an Option
  ;(yield* g.edges('/g/G'))[0].label.toUpperCase()
  const e0 = (yield* g.edges('/g/G'))[0]
  if (e0 !== undefined) {
    // @ts-expect-error an undirected edge has no src: test 'ends' in e first
    const from: string = e0.src; void from
    const pair: [string, string] = 'ends' in e0 ? e0.ends : [e0.src, e0.tgt]; void pair
    const [a, b] = e0.ends ?? [e0.src, e0.tgt]; void a; void b
  }
  // @ts-expect-error an edge has one shape: src and tgt, or ends
  yield* g.addEdges('/g/G', [{ id: 'e', src: 'a', tgt: 'b', ends: ['a', 'b'] }])
  // @ts-expect-error a directed edge needs its tgt
  yield* g.addEdges('/g/G', [{ id: 'e', src: 'a' }])
  // @ts-expect-error an undirected edge has two ends
  yield* g.addEdges('/g/G', [{ id: 'e', ends: ['a'] }])
  const d0 = (yield* g.darts('/g/G'))[0]
  // @ts-expect-error the rev of a dart is an Option: a directed edge has none
  if (d0 !== undefined) { const h: number = d0.rev.value; void h }
  // @ts-expect-error a Set is not JSON
  yield* g.removeNodes('/g/G', new Set(['a']))
  // @ts-expect-error undefined in a list
  yield* g.removeNodes('/g/G', ['a', undefined])
  const vp = yield* cam.viewport('/g/G/main', { session: 's' })
  // @ts-expect-error the value of an Option needs a check of the tag
  vp.value.width
  // @ts-expect-error a plain yield gives unknown
  ;(yield g.count('/g/G')).nodes
  const first = (yield* g.nodes('/g/G'))[0]
  // @ts-expect-error a list can be empty: read a row after a check
  first.id
  // @ts-expect-error a prop can be missing
  const k: Json = first !== undefined ? first.props.k : 0; void k
  // @ts-expect-error an option that you give is not undefined: leave it out
  yield* g.nodes('/g/G', { label: undefined })
  // @ts-expect-error the same for an option of the camera
  yield* cam.fly('/g/G/main', { session: 's', node: 'a', zoom: 1, ms: undefined })
  // @ts-expect-error a fly needs its zoom: the target of a fly is absolute
  yield* cam.fly('/g/G/main', { session: 's', node: 'a' })
  // @ts-expect-error a node and a point together: the op refuses it, so the type does too
  yield* cam.fly('/g/G/main', { session: 's', node: 'a', zoom: 1, x: 1, y: 2 })
  const bx = yield* view.bounds('/g/G/main', { ids: ['a'] })
  if (bx.tag === 'some') { yield* cam.fly('/g/G/main', { session: 's', box: bx.value }); yield* cam.fly('/g/G/main', { session: 's', box: bx.value, ms: 0 }); yield* cam.render('/g/G/main', { box: bx.value, px: 800 }) }
  // @ts-expect-error view.bounds gives an Option: read the box after a check of the tag
  yield* cam.fly('/g/G/main', { session: 's', box: bx })
  // @ts-expect-error a box target has no zoom: each page fits the box in its own window
  yield* cam.fly('/g/G/main', { session: 's', box: { x0: 0, y0: 0, x1: 1, y1: 1 }, zoom: 1 })
  // @ts-expect-error a box and a node together
  yield* cam.fly('/g/G/main', { session: 's', box: { x0: 0, y0: 0, x1: 1, y1: 1 }, node: 'a', zoom: 1 })
  const tab = (yield* cam.selection('/g/G/main')).find(r => r.page === 'open')
  if (!tab) return
  const seen = yield* cam.snapshot('/g/G/main', { session: tab.session, scale: 0.5 })
  const of: string = seen.session
  if (seen.kind === 'ok') { log(of, seen.scale) }
  // @ts-expect-error a snapshot is of one web session, which the code names
  yield* cam.snapshot('/g/G/main')
  // @ts-expect-error the same with other options
  yield* cam.snapshot('/g/G/main', { scale: 0.5 })
  // @ts-expect-error a viewport is of one web session too
  yield* cam.viewport('/g/G/main')
  // @ts-expect-error the same for a go
  yield* cam.go('/g/G/main', '/g/G/main')
  // @ts-expect-error the same for a selection
  yield* cam.select('/g/G/main', { nodes: ['a'] })
  // @ts-expect-error the same for a fly to a point
  yield* cam.fly('/g/G/main', { x: 0, y: 0, zoom: 1 })
  // @ts-expect-error the same for a fly to a node
  yield* cam.fly('/g/G/main', { node: 'a', zoom: 1 })
  // @ts-expect-error the same for a fly to a box
  yield* cam.fly('/g/G/main', { box: { x0: 0, y0: 0, x1: 1, y1: 1 } })
  // @ts-expect-error a picture has no list of its nodes
  if (seen.kind === 'ok') log(seen.nodes)
  // @ts-expect-error px is of cam.render: the size of a snapshot is a scale of the window
  yield* cam.snapshot('/g/G/main', { session: 's', px: 600 })
  // @ts-expect-error a render is of a view, not of the page of a browser tab
  yield* cam.render('/g/G/main', { session: 's' })
  // @ts-expect-error box is of cam.render: a snapshot shows the whole window
  yield* cam.snapshot('/g/G/main', { session: 's', box: { x0: 0, y0: 0, x1: 1, y1: 1 } })
  // @ts-expect-error the box of 0.18, with a center
  yield* cam.render('/g/G/main', { box: { x: 0, y: 0, width: 1, height: 1 } })
  // @ts-expect-error a view is a path that starts with /g/
  yield* cam.go('G', '/g/G/main', { session: 's' })
  const vw: ViewId = yield* view.make('/g/G')
  yield* cam.go('/g/G/main', \`/g/G/main/:\${vw}\`, { session: 's' })
  const pl = \`/g/G/:\${vw}\` as const
  yield* cam.fly(pl, { session: 's', x: 0, y: 0, zoom: 1 })
  // @ts-expect-error + gives a string, not a path
  yield* cam.go('/g/G/main', '/g/G/main/:' + vw, { session: 's' })
  // @ts-expect-error a where value is a string, a number or a boolean
  yield* g.nodes('/g/G', { where: { k: [1] } })
  const sel = yield* cam.selection('/g/G/main')
  // The recipe of the reference for a selection: the items as the page of the row shows them.
  for (const row of sel) { const { version } = yield* view.get(\`/g/G/:\${row.view}\`); yield* g.nodes('/g/G', { ids: row.nodes, version, limit: row.nodes.length }); yield* g.edges('/g/G', { ids: row.edges, version, limit: row.edges.length }) }
  for (const row of sel) { yield* g.nodes('/g/G', { ids: row.nodes, version: 1 }); yield* g.edges('/g/G', { ids: row.edges, label: 'r' }); yield* g.darts('/g/G', { ids: row.edges }) }
  // @ts-expect-error ids is a list of strings
  yield* g.nodes('/g/G', { ids: 'a' })
  // @ts-expect-error neighbors reads one node: it takes a page, not ids
  yield* g.neighbors('/g/G', 'a', { ids: ['a'] })
  // @ts-expect-error undefined in a prop, at any depth
  yield* g.addNodes('/g/G', [{ id: 'a', props: { a: { b: undefined } } }])
  // @ts-expect-error undefined in the result
  return { b: undefined }`
  await compileTs(misuse)
})

test('a run with lang ts: a type error stops the run before any op, with the line in the code', async () => {
  const { s, run, done } = fresh()
  await assert.rejects(run(`yield* task('g', function* () { yield* g.addGraph('/g/G') })\nconst w = yield* view.of('/g/G/main')\nreturn yield* view.get(\`/g/G/:\${w}\`)`),
    /line 3, column \d+: .*'string'.*Give<"\/g\/<graph>\/<name>/s)
  assert.deepEqual(s.graphs(), [], 'no op ran')
  const r = await run(`yield* task('g', function* () {
    yield* g.addGraph('/g/G')
    yield* g.addNodes('/g/G', [{ id: 'a' }])
    const v: ViewId = yield* view.make('/g/G')
    yield* view.name(\`/g/G/main/:\${v}\`)
  })
  const label: string | undefined = undefined
  const named = yield* g.nodes('/g/G', label === undefined ? {} : { label })
  const opt: { ms?: number } = {}
  yield* cam.fly('/g/G/main', { session: 'session-1', node: 'a', zoom: 2, ...opt })
  const w = yield* view.of('/g/G/main')
  if (w.tag === 'none' || named.length !== 1) return 'none'
  const info = yield* view.get(\`/g/G/:\${w.value}\`)
  return info.nodes`)
  assert.deepEqual(r, { result: 1, logs: [] })
  done()
})

test('a run with lang ts reads both sorts of edge, and counts the degrees on the darts', async () => {
  const { run, done } = fresh()
  const r = await run(`yield* task('g', function* () {
    yield* g.addGraph('/g/G')
    yield* g.addNodes('/g/G', [{ id: 'a' }, { id: 'b' }])
    yield* g.addEdges('/g/G', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'u', ends: ['b', 'a'] }, { id: 'l', ends: ['a', 'a'] }])
  })
  const ends = (e: Edge): [string, string] => 'ends' in e ? e.ends : [e.src, e.tgt]
  const edges = yield* g.edges('/g/G')
  const darts = yield* g.darts('/g/G')
  const degree = (v: string) => darts.filter(d => d.src === v).length + darts.filter(d => d.rev.tag === 'none' && d.tgt === v).length
  return { ends: edges.map(e => [e.id, ...ends(e)]), undirected: edges.filter(e => 'ends' in e).length, a: degree('a'), b: degree('b') }`)
  assert.deepEqual(r, { result: { ends: [['ab', 'a', 'b'], ['l', 'a', 'a'], ['u', 'b', 'a']], undirected: 2, a: 3, b: 2 }, logs: [] })
  done()
})

test('a run with lang ts writes back the looks that it reads, with no conversion', async () => {
  const { run, done } = fresh()
  const r = await run(`yield* task('g', function* () {
    yield* g.addGraph('/g/G')
    yield* g.addNodes('/g/G', [{ id: 'a' }, { id: 'b' }])
    yield* g.addEdges('/g/G', [{ id: 'ab', src: 'a', tgt: 'b' }])
    yield* view.show('/g/G/main', [{ id: 'a', radius: 2, title: 'A' }, 'b'], { edges: [{ id: 'ab', color: '#fff' }] })
    yield* view.show('/g/G/copy', ['a', 'b'])
  })
  const nodes = yield* view.nodeLooks('/g/G/main'), edges = yield* view.edgeLooks('/g/G/main')
  yield* task('back', function* () {
    yield* view.look('/g/G/copy', { nodes: nodes.map(([id, l]) => ({ id, ...l })), edges: edges.map(([id, l]) => ({ id, ...l })) })
  })
  return [yield* view.nodeLooks('/g/G/copy'), yield* view.edgeLooks('/g/G/copy')]`)
  assert.deepEqual(r, { result: [[['a', { radius: 2, color: { tag: 'none' }, title: 'A' }]], [['ab', { width: { tag: 'none' }, color: '#fff', title: { tag: 'none' } }]]], logs: [] })
  done()
})

test('a failure of tsc itself is not reported as type errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-tsc-'))
  const fake = path.join(dir, 'tsc.mjs')
  fs.writeFileSync(fake, "process.stderr.write('boom'); process.exit(3)")
  await assert.rejects(compileTs('return 1', { tsc: fake }), /^Error: the type check failed \(the run did not start\): boom/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the time limit stops a tsc that does not stop on SIGTERM', async () => {
  // The native tsc ignores SIGTERM: it finishes the check and exits 0.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-tsc-'))
  const fake = path.join(dir, 'tsc.mjs')
  fs.writeFileSync(fake, "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)")
  const t0 = Date.now()
  await assert.rejects(compileTs('return 1', { tsc: fake, timeoutMs: 300 }), /the type check took longer than 0.3 s/)
  assert.ok(Date.now() - t0 < 3000, 'the check stops at its time limit')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the time limit also stops a child of tsc', async () => {
  // Without process.execve, the wrapper of tsc runs the native tsc as its child: a kill of the wrapper alone leaves it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-tsc-'))
  const fake = path.join(dir, 'tsc.mjs'), pidFile = path.join(dir, 'pid')
  fs.writeFileSync(fake, `
    import { spawn } from 'node:child_process'
    import fs from 'node:fs'
    const c = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)"], { stdio: 'ignore' })
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))
    setTimeout(() => {}, 20000)`)
  await assert.rejects(compileTs('return 1', { tsc: fake, timeoutMs: 500 }), /the type check took longer than 0.5 s/)
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  await new Promise(r => setTimeout(r, 200))
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  const was = alive()
  if (was) process.kill(pid, 'SIGKILL')
  assert.equal(was, false, 'the child of tsc is stopped too')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the types know the methods of ES2024 that QuickJS has', async () => {
  const { s, run, done } = fresh()
  const r = await run(`const xs = [3, 1, 2]
  const g = Object.groupBy(xs, x => (x % 2 === 0 ? 'even' : 'odd'))
  return [xs.toSorted(), xs.findLast(x => x > 1) ?? 0, xs.with(0, 9), (g.odd ?? []).length, 'a'.isWellFormed(), [...Map.groupBy(xs, x => x > 1).keys()]]`)
  assert.deepEqual(r, { result: [[1, 2, 3], 2, [9, 1, 2], 2, true, [true, false]], logs: [] })
  void s
  done()
})

test('an exit of the server stops a type check that still runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-tsc-'))
  const fake = path.join(dir, 'tsc.mjs'), pidFile = path.join(dir, 'pid'), main = path.join(dir, 'main.mjs')
  fs.writeFileSync(fake, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 20000)`)
  fs.writeFileSync(main, `
    const { compileTs } = await import(${JSON.stringify(path.join(SERVER, 'typecheck.mjs'))})
    compileTs('return 1', { tsc: ${JSON.stringify(fake)}, timeoutMs: 20000 }).catch(() => {})
    setTimeout(() => process.exit(0), 500)`)
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.execPath, [main])
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  await new Promise(r => setTimeout(r, 200))
  const alive = (() => { try { process.kill(pid, 0); return true } catch { return false } })()
  if (alive) process.kill(pid, 'SIGKILL')
  assert.equal(alive, false, 'the check stops with the server')
  fs.rmSync(dir, { recursive: true, force: true })
})
