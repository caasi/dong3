#!/usr/bin/env node
// Checks the ops of the eDSL (plugins/quiver/server/ops.mjs): CSV, import, filters, views and layout.
// Usage: node --test tools/quiver/test-ops.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
const ops_module = await import(path.join(REPO, 'plugins/quiver/server/ops.mjs'))
const { makeOps, parseCsv, forceLayout, some, none } = ops_module
const { DatabaseSync } = await import('node:sqlite')

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ops-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  const cam = { open: 0, pages: () => [], fly: () => ({ pages: 0 }), go: () => ({ pages: 0 }), viewport: () => cam.open ? some({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }) : none,
    snapshot: async (p, o = {}) => cam.open ? { kind: 'ok', path: '/tmp/x.png', width: o.px ?? 600, height: 300, box: o.box ?? { x: 0, y: 0, width: 2, height: 1 }, zoom: 300, view: 1, names: { kind: 'drawn' }, marks: 0 } : { kind: 'noPage' } }
  const ops = makeOps(s, cam)
  return { dir, s, ops, cam, done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

// The CSV ops are async, and the task of the store is sync: the run drives begin and commit the same way.
async function atask(s, name, body) {
  s.begin(name)
  try { const r = await body(); s.commit(); return r } catch (e) { s.rollback(); throw e }
}

test('CSV: quotes, commas and line breaks in a field, CRLF, and a byte order mark', () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n"two\nlines",3\n'), [['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', '3']])
})

test('import CSV: nodes with a label column, edges with parallel edges and a self-loop', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id,kind,name\na,Person,Ann\nb,Person,Bob\nc,City,Taipei\n')
  fs.writeFileSync(path.join(dir, 'e.csv'), 'from,to,type\na,b,KNOWS\na,b,KNOWS\nb,b,LIKES\na,c,LIVES_IN\n')
  await atask(s, 'import', async () => {
    ops['g.addGraph']('G')
    assert.deepEqual(await ops['io.importCsv']('G', { nodes: { path: path.join(dir, 'n.csv'), label: 'kind' }, edges: { path: path.join(dir, 'e.csv'), src: 'from', tgt: 'to', label: 'type' } }), { nodes: 3, edges: 4 })
  })
  assert.deepEqual(s.nodes('G', { label: 'Person' }).map(n => n.id), ['a', 'b'])
  assert.deepEqual(s.nodes('G', { where: { name: 'Taipei' } }).map(n => n.id), ['c'])
  assert.deepEqual(s.edges('G', { label: 'KNOWS' }).map(e => e.id), ['e0', 'e1'])
  assert.deepEqual(s.neighbors('G', 'c').map(e => e.id), ['e3'])
  assert.deepEqual(s.count('G'), { nodes: 3, edges: 4 })
  done()
})

test('a key of a filter is a parameter, not SQL', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a', props: { "x') OR 1=1 --": 1 } }, { id: 'b' }]) })
  assert.deepEqual(s.nodes('G', { where: { "x') OR 1=1 --": 1 } }).map(n => n.id), ['a'])
  done()
})

test('layout: two clusters joined by one edge end up apart, and each node gets a position', () => {
  const ids = [], edges = []
  for (let c = 0; c < 2; c++) for (let i = 0; i < 20; i++) { ids.push(`${c}-${i}`); for (let j = 0; j < i; j++) edges.push([`${c}-${i}`, `${c}-${j}`]) }
  edges.push(['0-0', '1-0'])
  const pos = new Map(forceLayout(ids, edges).map(([id, x, y]) => [id, [x, y]]))
  const mean = c => [0, 1].map(k => ids.filter(id => id.startsWith(`${c}-`)).reduce((a, id) => a + pos.get(id)[k], 0) / 20)
  const spread = c => Math.max(...ids.filter(id => id.startsWith(`${c}-`)).map(id => Math.hypot(pos.get(id)[0] - mean(c)[0], pos.get(id)[1] - mean(c)[1])))
  const gap = Math.hypot(mean(0)[0] - mean(1)[0], mean(0)[1] - mean(1)[1])
  assert.equal(pos.size, 40)
  assert.ok(gap > spread(0) && gap > spread(1), `the clusters overlap: gap ${gap}, spreads ${spread(0)} ${spread(1)}`)
})

// G: a -> b, and c alone.
function abc(s) { s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]); s.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }]) }) }

test('view.layout makes a new view with positions, and keep holds placed nodes', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('G', { ids: ['a', 'b'], positions: [['a', 5, 5]] }))
  const v2 = s.task('layout', () => ops['view.layout']('G', v1, { keep: true }))
  assert.notEqual(v2, v1)
  const pos = s.viewNodes(v2)
  assert.deepEqual(pos[0], ['a', 5, 5])
  assert.ok(pos[1][1] != null && pos[1][2] != null)
  assert.deepEqual(s.viewNodes(v1), [['a', 5, 5], ['b', null, null]], 'the old view stays')
  assert.equal(s.view(v2).version, s.view(v1).version, 'the same version of the graph')
  done()
})

test('view.place makes a new view with some positions changed', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('G', { positions: [['a', 1, 1], ['b', 2, 2]] }))
  const v2 = s.task('place', () => ops['view.place']('G', v1, [['b', 9, 9], ['c', 3, 3]]))
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['b', 9, 9], ['c', 3, 3]])
  assert.throws(() => s.task('bad', () => ops['view.place']('G', v1, [['zz', 1, 1]])), /position of node "zz", which is not in the view/)
  for (const bad of [[null, 5], [1, NaN], ['1', 2]]) {
    // A position that is not a number is refused by the shape, NaN by the store.
    assert.throws(() => s.task('bad', () => ops['view.place']('G', v1, [['a', ...bad]])), /position of node "a" must be two finite numbers|at \[0\]\[[12]\] must be a number/)
  }
  assert.deepEqual(s.viewNodes(v1)[0], ['a', 1, 1], 'a bad position does not remove the old one')
  for (const bad of ['a', [1], [['a']].concat(null)]) assert.throws(() => s.task('bad', () => ops['view.place']('G', v1, bad)), /^Error: argument 3 of view\.place( at \[0\])? must be a list/)
  done()
})

test('a write on a name makes a view of the newest version and moves the name; a write on an id keeps its version and moves no name', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]) })
  const v1 = s.task('show', () => ops['view.show']('G', 'tsai', ['a', 'b', 'a']))
  assert.equal(typeof v1, 'number')
  assert.deepEqual(ops['view.of']('G', 'tsai'), some(v1))
  assert.deepEqual(ops['view.nodes']('G', 'tsai'), [['a', none], ['b', none]])
  const v2 = s.task('place', () => ops['view.place']('G', 'tsai', [['a', 1, 1]]))
  const v3 = s.task('add', () => ops['view.add']('G', 'tsai', ['c', 'a']))
  assert.deepEqual(ops['view.nodes']('G', 'tsai'), [['a', some({ x: 1, y: 1 })], ['b', none], ['c', none]])
  // The newest version: b is gone, so the next write on the name leaves it out.
  s.task('rm', () => ops['g.removeNodes']('G', ['b']))
  // b is gone from the newest version and still in the old view: its removal is not an error.
  const v4 = s.task('remove', () => ops['view.remove']('G', 'tsai', ['c', 'b']))
  assert.deepEqual(ops['view.nodes']('G', 'tsai'), [['a', some({ x: 1, y: 1 })]])
  // Pinned to the head of the graph when the view was made: the version of rm, which g.history lists.
  assert.equal(ops['view.get']('G', 'tsai').version, s.history('G').find(c => c.name === 'rm').version)
  // An id: the new view keeps the version of v3 (b is still there) and the name stays on v4.
  const d = s.task('detached', () => ops['view.place']('G', v3, [['b', 2, 2]]))
  assert.equal(typeof d, 'number')
  assert.equal(ops['view.get']('G', d).version, ops['view.get']('G', v3).version)
  assert.deepEqual(ops['view.nodes']('G', d), [['a', some({ x: 1, y: 1 })], ['b', some({ x: 2, y: 2 })], ['c', none]])
  assert.deepEqual(ops['view.of']('G', 'tsai'), some(v4))
  assert.ok(new Set([v1, v2, v3, v4, d]).size === 5)
  assert.throws(() => s.task('typo', () => ops['view.remove']('G', 'tsai', ['zz'])), /node "zz" is not in the view/)
  for (const [op, ...a] of [['view.remove', ['a']], ['view.place', [['a', 1, 1]]], ['view.layout'], ['view.refresh'], ['view.get'], ['view.nodes']])
    assert.throws(() => s.task('none', () => ops[op]('G', 'other', ...a)), /no view named other in graph G/, op)
  s.task('h', () => ops['g.addGraph']('H'))
  assert.throws(() => s.task('bad', () => ops['view.add']('H', v1, ['a'])), /view \d+ is a view of graph G, not of H/)
  assert.throws(() => s.task('bad', () => ops['view.show']('G', 'tsai', ['zz'])), /no node "zz" in graph G/)
  done()
})

// A page with no name follows the newest descendant of its view (store.mjs, newestDescendant). A write on a ref makes a
// child of the view of the ref, as a git commit on a branch or on a detached HEAD. view.make starts no chain, also with
// from, and view.name moves a name with no new view, as git branch -f.
test('a write on a name or an id makes a child of the view of the ref; view.make and view.name make none', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('show', () => ops['view.show']('G', 'main', ['a']))
  const v2 = s.task('add', () => ops['view.add']('G', 'main', ['b']))
  assert.equal(s.newestDescendant(v1), v2, 'a write on a name')
  const d = s.task('detached', () => ops['view.place']('G', v1, [['a', 1, 1]]))
  assert.equal(s.newestDescendant(v1), d, 'a write on an id: a fork')
  assert.equal(s.newestDescendant(v2), v2, 'a sibling is not newer')
  const r = s.task('refresh', () => ops['view.refresh']('G', d))
  assert.equal(s.newestDescendant(d), r, 'view.refresh on an id')
  const m = s.task('make', () => ops['view.make']('G', { from: r }))
  assert.equal(s.newestDescendant(r), r, 'view.make with from is not a child')
  s.task('name', () => ops['view.name']('G', 'main', m))
  const n = s.task('look', () => ops['view.look']('G', 'main', { nodes: [{ id: 'a', radius: 2 }] }))
  assert.deepEqual([s.newestDescendant(v2), s.newestDescendant(m)], [v2, n], 'view.name moves the branch: the next write is a child of m')
  done()
})

test('view.drop removes a name, and an undo gives it back on a copy of its view; view.names() lists the names of all graphs', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addGraph']('H'); ops['g.addNodes']('G', [{ id: 'a' }]) })
  const w = s.task('show', () => { ops['view.show']('H', 'main', []); return ops['view.show']('G', 'tsai', ['a']) })
  const h = ops['view.of']('H', 'main').value
  assert.deepEqual(ops['view.names'](), [{ graph: 'G', name: 'tsai', view: w }, { graph: 'H', name: 'main', view: h }])
  s.task('drop', () => ops['view.drop']('G', 'tsai'))
  assert.deepEqual(ops['view.of']('G', 'tsai'), none)
  assert.deepEqual(ops['view.names']('G'), [])
  assert.deepEqual(ops['view.get']('G', w).nodes, 1, 'the view stays')
  assert.throws(() => s.task('again', () => ops['view.drop']('G', 'tsai')), /no view named tsai in graph G/)
  ops['g.undo']('G')
  const back = ops['view.of']('G', 'tsai').value
  assert.ok(back > w, 'a new view id')
  assert.deepEqual(ops['view.nodes']('G', back), ops['view.nodes']('G', w))
  // In one task, the moves apply in order: a name that the task made can be removed, and a second removal fails.
  s.task('made and removed', () => { ops['view.show']('G', 'tmp', ['a']); ops['view.drop']('G', 'tmp') })
  assert.deepEqual(ops['view.of']('G', 'tmp'), none)
  s.task('named and removed', () => { ops['view.name']('G', 'tmp', w); ops['view.drop']('G', 'tmp') })
  assert.deepEqual(ops['view.of']('G', 'tmp'), none)
  assert.throws(() => s.task('twice', () => { ops['view.name']('G', 'tmp', w); ops['view.drop']('G', 'tmp'); ops['view.drop']('G', 'tmp') }), /no view named tmp in graph G/)
  // A task that moves a name away and back changes no row, so it makes no version.
  const w2 = s.task('another', () => ops['view.make']('G'))
  const versions = s.history('G').length
  s.task('there and back', () => { ops['view.name']('G', 'tsai', w2); ops['view.name']('G', 'tsai', back) })
  assert.deepEqual([s.viewOf('G', 'tsai'), s.history('G').length], [back, versions])
  done()
})

test('view.make copies the positions of another view with from', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('G', { positions: [['a', 1, 1], ['c', 3, 3]] }))
  const v2 = s.task('v2', () => ops['view.make']('G', { ids: ['a', 'b'], from: v1 }))
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['b', null, null]])
  s.task('h', () => { s.addGraph('H'); s.addNodes('H', [{ id: 'a' }]) })
  assert.throws(() => s.task('bad', () => ops['view.make']('H', { from: v1 })), /view \d+ is a view of graph G, not of H/)
  assert.throws(() => s.task('bad', () => ops['view.make']('G', { from: v1, positions: 'x' })), /at \.positions must be a list/)
  done()
})

test('view.refresh makes a view of the newest version with the nodes and positions that are still there, and moves the name', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => { const w = ops['view.make']('G', { positions: [['a', 1, 1], ['b', 2, 2]] }); ops['view.name']('G', 'main', w); return w })
  s.task('change', () => { s.removeNodes('G', ['b']); s.addNodes('G', [{ id: 'd' }]) })
  const v2 = s.task('refresh', () => ops['view.refresh']('G', 'main'))
  assert.equal(s.viewOf('G', 'main'), v2)
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['c', null, null]], 'b is gone, d was not in the view')
  assert.ok(s.view(v2).version > s.view(v1).version)
  assert.throws(() => s.task('none', () => ops['view.refresh']('G', 'other')), /no view named other in graph G/)
  done()
})

test('the read ops of views', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v = s.task('v', () => { const w = ops['view.make']('G'); ops['view.name']('G', 'main', w); return w })
  assert.deepEqual(ops['view.of']('G', 'main'), some(v))
  assert.deepEqual(ops['view.of']('G', 'other'), none)
  assert.deepEqual(ops['view.names']('G'), [{ graph: 'G', name: 'main', view: v }])
  assert.equal(ops['view.get']('G', v).nodes, 3)
  assert.deepEqual(ops['view.nodes']('G', v, { limit: 1, offset: 1 }), [['b', none]])
  const w = s.task('p', () => ops['view.place']('G', v, [['b', 1, 2]]))
  assert.deepEqual(ops['view.nodes']('G', w, { limit: 1, offset: 1 }), [['b', some({ x: 1, y: 2 })]])
  done()
})

test('the layout stops at the deadline of the run, and its task rolls back', () => {
  const { s, done } = fresh()
  const ops = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  abc(s)
  const v = s.task('v', () => s.makeView('G'))
  // The task writes before the layout throws, so the checks below fail if it does not roll back.
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); ops['view.layout']('G', v, { rounds: 1e9 }) }), /the layout passed the deadline of the run/)
  assert.throws(() => s.view(v + 1), /no view/, 'the task rolled back: no new view')
  assert.ok(!s.nodes('G').some(n => n.id === 'z'), 'the task rolled back: no new node')
  done()
})

test('a CSV import stops at the deadline of the run, and a path that is not a file is refused', async () => {
  const { dir, s, done } = fresh()
  const late = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id\na\nb\n')
  s.task('g', () => s.addGraph('G'))
  await assert.rejects(atask(s, 'imp', () => late['io.importCsv']('G', { nodes: { path: path.join(dir, 'n.csv') } })), /passed the deadline of the run/)
  await assert.rejects(late['io.readCsv'](path.join(dir, 'n.csv')), /passed the deadline of the run/)
  assert.deepEqual(s.count('G'), { nodes: 0, edges: 0 })
  const ops = makeOps(s, { fly: () => null, viewport: () => null })
  await assert.rejects(ops['io.readCsv'](dir), /not a regular file/)
  done()
})

test('readCsv takes limit and offset as the paged ops of the store do', async () => {
  const { dir, ops, done } = fresh()
  const f = path.join(dir, 't.csv')
  fs.writeFileSync(f, 'k\na\nb\nc\n')
  for (const [opts, re] of [[{ offset: -1 }, /offset must be an integer of 0 or more: -1/], [{ limit: -1 }, /limit must be an integer of 0 or more: -1/],
    [{ offset: 1.5 }, /offset must be an integer of 0 or more: 1.5/], [{ limit: '2' }, /at \.limit must be a number/]])
    await assert.rejects(async () => ops['io.readCsv'](f, opts), re, JSON.stringify(opts))
  assert.deepEqual(await ops['io.readCsv'](f, { limit: 0 }), [])
  assert.equal((await ops['io.readCsv'](f)).length, 3, 'no limit reads every row')
  done()
})

test('readCsv reads only the part of the file that offset and limit need', async () => {
  const { dir, ops, done } = fresh()
  const big = path.join(dir, 'big.csv')
  fs.writeFileSync(big, 'id,name\n' + Array.from({ length: 200000 }, (_, i) => `n${i},"name, ${i}"`).join('\n'))
  const open = fs.createReadStream, streams = []
  fs.createReadStream = (...a) => { const st = open(...a); streams.push(st); return st }
  try {
    assert.deepEqual(await ops['io.readCsv'](big, { offset: 1, limit: 2 }), [{ id: 'n1', name: 'name, 1' }, { id: 'n2', name: 'name, 2' }])
  } finally { fs.createReadStream = open }
  assert.equal(streams.length, 1)
  assert.ok(streams[0].bytesRead < fs.statSync(big).size / 4, `read ${streams[0].bytesRead} bytes`)
  await new Promise(r => setImmediate(r))
  assert.ok(streams[0].destroyed, 'the read stops')
  done()
})

test('a CSV field can cross the boundary of two chunks of the read', async () => {
  const { dir, ops, done } = fresh()
  const f = path.join(dir, 'b.csv')
  const long = 'x'.repeat(70000)
  fs.writeFileSync(f, `a,b\r\n"${long}""q",2\r\n"y\r\nz",3\r\n`)
  assert.deepEqual(await ops['io.readCsv'](f), [{ a: `${long}"q`, b: '2' }, { a: 'y\r\nz', b: '3' }])
  done()
})

test('the layout makes no view after the deadline of the run, also with no rounds', () => {
  const { s, done } = fresh()
  const late = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  abc(s)
  const v = s.task('v', () => s.makeView('G'))
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); late['view.layout']('G', v, { rounds: 0 }) }), /passed the deadline of the run/)
  assert.throws(() => s.view(v + 1), /no view/)
  assert.ok(!s.nodes('G').some(n => n.id === 'z'))
  done()
})

test('the ops pass a graph to undo and history, a version to the reads, and a source hom to addHom', async () => {
  const { s, ops, done } = fresh()
  await atask(s, 'one', async () => { ops['g.addGraph']('G'); ops['g.addGraph']('T'); ops['g.addNodes']('G', [{ id: 'a' }]); ops['g.addNodes']('T', [{ id: 'N' }]) })
  await atask(s, 'hom', async () => { ops['g.addHom']('h', 'G', 'T'); ops['g.mapNodes']('h', [['a', 'N']]) })
  const v = ops['g.history']('G').at(-1).version
  await atask(s, 'two', async () => ops['g.addNodes']('G', [{ id: 'b' }]))
  await atask(s, 'hom2', async () => ops['g.addHom']('h2', 'G', 'T', { from: 'h' }))
  assert.deepEqual(ops['g.mapOf']('h2').nodes, [['a', 'N']])
  assert.deepEqual(ops['g.count']('G', { version: v }), { nodes: 1, edges: 0 })
  assert.deepEqual(ops['g.nodes']('G', { version: v }).map(n => n.id), ['a'])
  assert.deepEqual(ops['g.history']('G').map(c => c.name), ['one', 'two'])
  assert.deepEqual(ops['g.undo']('G'), some('two'))
  assert.deepEqual(ops['g.undo'](), some('hom2'), 'with no graph: the last task of this session')
  assert.deepEqual(ops['g.history']('G').map(c => c.undo), [none, none, some(3)])
  assert.deepEqual(ops['g.undo']('T'), some('one'))
  assert.deepEqual(ops['g.undo']('T'), none, 'nothing left to take back')
  done()
})

// An absent value is a case of a sum type, never null (dong3 CLAUDE.md). The store keeps null inside;
// the ops change it at their boundary.
test('an edge label is some or none, also from a CSV with an empty label field', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'e.csv'), 'src,tgt,rel\na,b,\nb,a,K\n')
  await atask(s, 'g', async () => {
    ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a' }, { id: 'b' }])
    await ops['io.importCsv']('G', { edges: { path: path.join(dir, 'e.csv'), label: 'rel' } })
    ops['g.addEdges']('G', [{ id: 'x', src: 'a', tgt: 'a' }])
  })
  assert.deepEqual(ops['g.edges']('G').map(e => [e.id, e.label]), [['e0', none], ['e1', some('K')], ['x', none]])
  assert.deepEqual(ops['g.neighbors']('G', 'b').map(e => e.label), [none, some('K')])
  assert.deepEqual(ops['g.edges']('G', { label: 'K' }).map(e => e.id), ['e1'])
  done()
})

test('a prop patch is {set, remove}', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a', props: { k: 1, gone: 2 } }]); ops['g.addEdges']('G', [{ id: 'e', src: 'a', tgt: 'a', props: { w: 1 } }]) })
  s.task('p', () => {
    ops['g.setNodeProps']('G', [['a', { set: { k: 3, n: 'x' }, remove: ['gone'] }], ['a', { remove: ['n'] }]])
    ops['g.setEdgeProps']('G', [['e', { set: { w: 2 } }]])
  })
  assert.deepEqual(ops['g.nodes']('G')[0].props, { k: 3 })
  assert.deepEqual(ops['g.edges']('G')[0].props, { w: 2 })
  const bad = [
    [{ k: 1 }, /argument 2 of g.setNodeProps at \[0\]\[1\]\.k is not a key of it: use set or remove/],
    [{ set: { k: 1 }, remove: ['k'] }, /the patch of node a sets and removes k/],
    [{ remove: 'k' }, /at \[0\]\[1\]\.remove must be a list/],
    [{ set: [1] }, /at \[0\]\[1\]\.set must be an object/],
    ['k', /at \[0\]\[1\] must be an object/],
  ]
  for (const [p, re] of bad) assert.throws(() => s.task('bad', () => ops['g.setNodeProps']('G', [['a', p]])), re)
  done()
})

test('cam.viewport is some viewport, or none when no page shows the graph', () => {
  const { ops, cam, done } = fresh()
  assert.deepEqual(ops['cam.viewport']('/g/G/main'), none)
  cam.open = 1
  assert.deepEqual(ops['cam.viewport']('/g/G/main'), some({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }))
  done()
})

test('no op gives a null, at any depth of its result', async () => {
  const { dir, s, ops, cam, done } = fresh()
  cam.open = 1
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id,kind\na,\nb,P\n')
  fs.writeFileSync(path.join(dir, 'e.csv'), 'src,tgt,rel\na,b,\nb,a,K\n')
  const nulls = (v, at = '') => v === null ? [at || '(top)'] : typeof v !== 'object' || v === undefined ? [] : Object.entries(v).flatMap(([k, x]) => nulls(x, `${at}[${JSON.stringify(k)}]`))
  const called = new Set()
  const call = async (op, ...a) => { called.add(op); const r = await ops[op](...a); assert.deepEqual(nulls(r), [], `${op} gave ${JSON.stringify(r)}`); return r }
  await atask(s, 'g', async () => {
    await call('g.addGraph', 'G'); await call('g.addGraph', 'T')
    await call('io.importCsv', 'G', { nodes: { path: path.join(dir, 'n.csv'), label: 'kind' }, edges: { path: path.join(dir, 'e.csv'), label: 'rel' } })
    await call('g.addNodes', 'T', [{ id: 't' }]); await call('g.addEdges', 'T', [{ id: 'tt', src: 't', tgt: 't' }])
    await call('g.addEdges', 'G', [{ id: 'x', src: 'a', tgt: 'a' }, { id: 'u', ends: ['a', 'b'] }])
    await call('g.setNodeProps', 'G', [['a', { set: { k: 1 } }]]); await call('g.setEdgeProps', 'G', [['x', { set: { k: 1 } }]])
    await call('g.addHom', 'h', 'G', 'T'); await call('g.mapNodes', 'h', [['a', 't']]); await call('g.mapEdges', 'h', [['x', 'tt']])
  })
  await atask(s, 'v', async () => {
    const v = await call('view.make', 'G', { positions: [['a', 1, 2]] }); await call('view.name', 'G', 'main', v)
    const w = await call('view.place', 'G', v, [['b', 3, 4]]); await call('view.layout', 'G', w, { rounds: 1 }); await call('view.refresh', 'G', 'main')
    await call('view.show', 'G', 'tmp', ['a']); await call('view.add', 'G', 'tmp', ['b']); await call('view.remove', 'G', 'tmp', ['b']); await call('view.drop', 'G', 'tmp')
    await call('view.look', 'G', 'main', { nodes: [{ id: 'a', radius: 2, color: '#f80' }], edges: [{ id: 'x', title: 'self' }] })
  })
  await atask(s, 'rm', async () => { await call('g.removeEdges', 'G', ['x']); await call('g.addNodes', 'G', [{ id: 'z' }]); await call('g.removeNodes', 'G', ['z']) })
  for (const [op, ...a] of [['g.checkHom', 'h'], ['g.graphs'], ['g.homs'], ['g.mapOf', 'h'], ['g.count', 'G'], ['g.nodes', 'G'], ['g.edges', 'G'], ['g.neighbors', 'G', 'a'], ['g.darts', 'G'],
    ['view.get', 'G', 1], ['view.nodes', 'G', 1], ['view.nodeLooks', 'G', 'main'], ['view.edgeLooks', 'G', 'main'], ['view.pages', 'G'], ['view.names', 'G'], ['view.names'], ['view.of', 'G', 'nope'], ['io.readCsv', path.join(dir, 'n.csv')], ['cam.fly', '/g/G/main', { x: 0, y: 0, zoom: 1 }], ['cam.go', '/g/G/main', '/g/H/other'], ['cam.viewport', '/g/G/main'], ['cam.viewport', '/g/none/main'], ['cam.snapshot', '/g/G/main'], ['cam.snapshot', '/g/G/main', { box: { x: 0, y: 0, width: 4, height: 2 }, px: 800 }],
    ['g.undo', 'G'], ['g.history', 'G'], ['g.history'], ['g.undo'], ['g.undo'], ['g.undo'], ['g.undo']]) await call(op, ...a)
  cam.open = 0
  await call('cam.viewport', '/g/G/main')
  assert.deepEqual(await call('cam.snapshot', '/g/G/main'), { kind: 'noPage' })
  assert.deepEqual(Object.keys(ops).filter(k => k.includes('.') && !called.has(k)), [], 'each op is called')
  done()
})

// U: a - b (undirected, u), a -> b and b -> a (directed, d1 and d2), b - b (an undirected loop, l), a -> a (a directed loop, m).
function sorts(ops, s) {
  s.task('sorts', () => {
    ops['g.addGraph']('U'); ops['g.addNodes']('U', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    ops['g.addEdges']('U', [{ id: 'u', ends: ['a', 'b'], label: 'cooperates' }, { id: 'd1', src: 'a', tgt: 'b' }, { id: 'd2', src: 'b', tgt: 'a' }, { id: 'l', ends: ['b', 'b'] }, { id: 'm', src: 'a', tgt: 'a' }])
  })
}

test('an edge is directed {src, tgt} or undirected {ends}: a read gives the ends in the shape that g.addEdges takes', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const edges = ops['g.edges']('U')
  assert.deepEqual(edges.find(e => e.id === 'u'), { id: 'u', ends: ['a', 'b'], label: some('cooperates'), props: {} })
  assert.deepEqual(edges.find(e => e.id === 'd1'), { id: 'd1', src: 'a', tgt: 'b', label: none, props: {} })
  assert.deepEqual(edges.map(e => 'ends' in e), [false, false, true, false, true], 'd1, d2, l, m, u')
  assert.deepEqual(ops['g.count']('U'), { nodes: 3, edges: 5 })
  assert.deepEqual(ops['g.neighbors']('U', 'b').map(e => e.id), ['d1', 'd2', 'l', 'u'], 'each edge once, also the loop')
  // The ends of a read go back into a write with no change, in a second graph. The label is an Option in a read and a string in a write.
  s.task('copy', () => {
    ops['g.addGraph']('V'); ops['g.addNodes']('V', [{ id: 'a' }, { id: 'b' }])
    ops['g.addEdges']('V', edges.map(({ label, ...e }) => label.tag === 'some' ? { ...e, label: label.value } : e))
  })
  assert.deepEqual(ops['g.edges']('V'), edges)
  done()
})

test('g.addEdges refuses an edge with both shapes, with half a shape, or with ends that are not two node ids', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const add = e => () => s.task('bad', () => ops['g.addEdges']('U', [e]))
  const cases = [
    [{ id: 'x', ends: ['a', 'b'], src: 'a' }, /^Error: argument 2 of g\.addEdges at \[0\]\.src is not a key of it: use id, ends, label or props$/],
    [{ id: 'x', src: 'a' }, /^Error: argument 2 of g\.addEdges at \[0\]\.tgt is missing: it must be a string$/],
    [{ id: 'x', src: 'a', tgt: 'b', sort: 'undirected' }, /^Error: argument 2 of g\.addEdges at \[0\]\.sort is not a key of it: use id, src, tgt, label or props$/],
    [{ id: 'x', ends: ['a'] }, /^Error: argument 2 of g\.addEdges at \[0\]\.ends must be a list of 2$/],
    [{ id: 'x', ends: ['a', 'b', 'c'] }, /^Error: argument 2 of g\.addEdges at \[0\]\.ends must be a list of 2$/],
    [{ id: 'x', ends: ['a', 3] }, /^Error: argument 2 of g\.addEdges at \[0\]\.ends\[1\] must be a string$/],
    [{ id: 'x', ends: 'ab' }, /^Error: argument 2 of g\.addEdges at \[0\]\.ends must be a list of 2$/],
    [{ id: 'x', ends: ['a', 'zz'] }, /no node "zz" in graph U/],
    ['x', /^Error: argument 2 of g\.addEdges at \[0\] must be an object$/],
  ]
  for (const [e, re] of cases) assert.throws(add(e), re, JSON.stringify(e))
  assert.equal(ops['g.count']('U').edges, 5, 'no refused edge is in the graph')
  done()
})

test('g.darts: a directed edge is one dart, an undirected edge is two, and an undirected self-loop is its own rev', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const darts = ops['g.darts']('U')
  assert.deepEqual(darts, [
    { edge: 'd1', half: 0, src: 'a', tgt: 'b', rev: none },
    { edge: 'd2', half: 0, src: 'b', tgt: 'a', rev: none },
    { edge: 'l', half: 0, src: 'b', tgt: 'b', rev: some(0) },
    { edge: 'm', half: 0, src: 'a', tgt: 'a', rev: none },
    { edge: 'u', half: 0, src: 'a', tgt: 'b', rev: some(1) },
    { edge: 'u', half: 1, src: 'b', tgt: 'a', rev: some(0) },
  ])
  // The rules of a symmetric graph (bc.als): rev is an involution on the darts that have one, and it exchanges the ends.
  const at = (edge, half) => darts.find(d => d.edge === edge && d.half === half)
  for (const d of darts.filter(d => d.rev.tag === 'some')) {
    const r = at(d.edge, d.rev.value)
    assert.deepEqual([r.src, r.tgt], [d.tgt, d.src], `rev of ${d.edge}/${d.half} exchanges the ends`)
    assert.deepEqual(at(r.edge, r.rev.value), d, `rev of rev of ${d.edge}/${d.half}`)
    assert.equal(r === d, d.src === d.tgt, 'a dart is its own rev exactly when it is a loop')
  }
  // The degrees, as the reference tells the agent to count them.
  const degree = v => ({
    out: darts.filter(d => d.rev.tag === 'none' && d.src === v).length, in: darts.filter(d => d.rev.tag === 'none' && d.tgt === v).length,
    undirected: darts.filter(d => d.rev.tag === 'some' && d.src === v).length,
  })
  assert.deepEqual(degree('a'), { out: 2, in: 2, undirected: 1 }, 'the directed loop m counts 1 out and 1 in')
  assert.deepEqual(degree('b'), { out: 1, in: 1, undirected: 2 }, 'the undirected loop l counts 1')
  assert.deepEqual(degree('c'), { out: 0, in: 0, undirected: 0 })
  const sum = ['a', 'b', 'c'].map(degree).reduce((n, d) => n + d.out + d.in + d.undirected, 0)
  assert.equal(sum, 2 * ops['g.count']('U').edges - 1, 'the sum of the degrees is 2|E| minus the undirected self-loops')
  // A page is a page of edges, and a filter selects edges.
  assert.deepEqual(ops['g.darts']('U', { label: 'cooperates' }).map(d => [d.edge, d.half]), [['u', 0], ['u', 1]])
  assert.deepEqual(ops['g.darts']('U', { limit: 1, offset: 4 }).map(d => [d.edge, d.half]), [['u', 0], ['u', 1]], 'the two darts of an edge stay in one page')
  assert.deepEqual(ops['g.darts']('U', { limit: 2 }).map(d => d.edge), ['d1', 'd2'])
  s.task('more', () => ops['g.removeEdges']('U', ['u']))
  const older = ops['g.history']('U')[0].version
  assert.equal(ops['g.darts']('U', { version: older }).length, 6, 'the darts of an older version')
  assert.equal(ops['g.darts']('U').length, 4)
  done()
})

test('a hom through the ops: the ends of an undirected edge match in either order, and the sort is kept', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  s.task('kinds', () => {
    ops['g.addGraph']('K'); ops['g.addNodes']('K', [{ id: 'x' }, { id: 'y' }])
    ops['g.addEdges']('K', [{ id: 'U', ends: ['y', 'x'] }, { id: 'D', src: 'x', tgt: 'y' }])
  })
  s.task('typing', () => { ops['g.addHom']('t', 'U', 'K'); ops['g.mapNodes']('t', [['a', 'x'], ['b', 'y']]); ops['g.mapEdges']('t', [['u', 'U'], ['d1', 'D']]) })
  assert.deepEqual(ops['g.checkHom']('t').broken, [])
  assert.throws(() => s.task('bad', () => ops['g.mapEdges']('t', [['d2', 'U']])), /hom t: these mapped edges do not go to an edge of their sort between the images of their ends: d2/)
  assert.throws(() => s.task('bad', () => ops['g.mapEdges']('t', [['d2', 'D']])), /images of their ends: d2/, 'a directed edge keeps its order')
  done()
})

test('import CSV: undirected makes each row an undirected edge between its two columns', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id\na\nb\n')
  fs.writeFileSync(path.join(dir, 'e.csv'), 'id,from,to,rel,since\ne1,a,b,KNOWS,2020\ne2,b,b,KNOWS,2021\n')
  await atask(s, 'import', async () => {
    ops['g.addGraph']('G')
    assert.deepEqual(await ops['io.importCsv']('G', { nodes: { path: path.join(dir, 'n.csv') }, edges: { path: path.join(dir, 'e.csv'), id: 'id', src: 'from', tgt: 'to', label: 'rel', undirected: true } }), { nodes: 2, edges: 2 })
  })
  assert.deepEqual(ops['g.edges']('G'), [
    { id: 'e1', ends: ['a', 'b'], label: some('KNOWS'), props: { since: '2020' } },
    { id: 'e2', ends: ['b', 'b'], label: some('KNOWS'), props: { since: '2021' } },
  ])
  await atask(s, 'directed', async () => {
    ops['g.addGraph']('H'); ops['g.addNodes']('H', [{ id: 'a' }, { id: 'b' }])
    await ops['io.importCsv']('H', { edges: { path: path.join(dir, 'e.csv'), id: 'id', src: 'from', tgt: 'to', undirected: false } })
  })
  assert.deepEqual(ops['g.edges']('H').map(e => [e.src, e.tgt]), [['a', 'b'], ['b', 'b']], 'undirected: false, or no undirected: directed edges')
  done()
})

test('a where value that is not a scalar is refused, and the error names no null', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a', props: { k: 1 } }]) })
  assert.throws(() => ops['g.nodes']('G', { where: { k: [1] } }), /^Error: argument 2 of g.nodes at \.where\.k must be a string, a number or a boolean$/)
  done()
})

// Each param of each op in edsl/: the depth-aware split keeps a nested { a, b } as one param.
function declaredParams() {
  const dir = path.join(REPO, 'plugins/quiver/server/edsl')
  const out = new Map()
  for (const ns of fs.readdirSync(dir).map(f => f.replace(/\.d\.ts$/, '')).filter(n => n !== 'types' && n !== 'run'))
    for (const [, name, params] of fs.readFileSync(path.join(dir, `${ns}.d.ts`), 'utf8').matchAll(/function (\w+)\((.*)\): Op</g)) {
      const parts = []; let depth = 0, cur = ''
      for (const ch of params) {
        if ('{[(<'.includes(ch)) depth++
        if ('}])>'.includes(ch)) depth--
        if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = '' } else cur += ch
      }
      if (cur.trim()) parts.push(cur.trim())
      out.set(`${ns}.${name}`, parts.map(p => p.split(':')[0].trim()))
    }
  return out
}

test('each op has a shape for each param that edsl/ declares, and the optional ones match', () => {
  const { SHAPES } = ops_module
  const declared = declaredParams()
  assert.deepEqual([...Object.keys(SHAPES)].sort(), [...declared.keys()].sort())
  for (const [op, params] of declared) assert.deepEqual(SHAPES[op].map(p => p[0]), params, op)
})

test('an op refuses an unknown key, a wrong shape, an extra argument and a missing one, with the place', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a', props: { k: 1 } }, { id: 'b' }]) })
  const cases = [
    [() => ops['g.nodes']('G', { wher: { k: 1 } }), /^Error: argument 2 of g\.nodes at \.wher is not a key of it: use label, where, version, limit or offset$/],
    [() => ops['g.nodes']('G', { limt: 1 }), /at \.limt is not a key of it/],
    [() => ops['g.nodes']('G', { where: 'k=1' }), /^Error: argument 2 of g\.nodes at \.where must be an object$/],
    [() => ops['g.count']('G', {}, 'extra'), /^Error: g\.count takes up to 2 arguments, not 3$/],
    [() => ops['g.addGraph'](), /^Error: argument 1 of g\.addGraph is missing: it must be a string$/],
    [() => ops['g.addNodes']('G', [{ id: 'c', prop: { k: 1 } }]), /^Error: argument 2 of g\.addNodes at \[0\]\.prop is not a key of it: use id, labels or props$/],
    [() => ops['g.addNodes']('G', [{ labels: [] }]), /^Error: argument 2 of g\.addNodes at \[0\]\.id is missing: it must be a string$/],
    [() => ops['g.addNodes']('G', [{ id: 'c', labels: 'P' }]), /at \[0\]\.labels must be a list$/],
    [() => ops['g.setNodeProps']('G', [['a', { set: { k: 2 } }, 'x']]), /at \[0\] must be a list of 2$/],
    [() => ops['cam.fly']('/g/G/main', { node: 'a', zoom: 1, x: 1 }), /^Error: argument 2 of cam\.fly at \.x is not a key of it: use node, zoom or ms$/],
    [() => ops['cam.fly']('/g/G/main', { x: 1, zoom: 1 }), /^Error: argument 2 of cam\.fly at \.y is missing: it must be a number$/],
    [() => ops['cam.fly']('/g/G/main', { node: 'a' }), /^Error: argument 2 of cam\.fly at \.zoom is missing: it must be a number$/],
    [() => ops['view.place']('G', 1, [['a', 1]]), /at \[0\] must be a list of 3$/],
    [() => ops['cam.go']('/g/G/main'), /^Error: argument 2 of cam\.go is missing: it must be a place: a string such as \/g\/<graph>\/<name>\/:<id>$/],
    [() => ops['cam.go'](true, '/g/G/main'), /^Error: argument 1 of cam\.go must be a place: a string such as \/g\/<graph>\/<name>\/:<id>$/],
    [() => ops['cam.go']('G', '/g/G/main'), /^Error: G is not a place: give \/g\/<graph>\/<name>, \/g\/<graph>\/<name>\/:<id> or \/g\/<graph>\/:<id>$/],
    [() => ops['cam.go']('/g/G/main/:3?t=abc', '/g/G/main'), /is not a place: .*: give the path without the token \(\?t=\.\.\.\)$/],
    [() => ops['cam.viewport']('/g/G'), /^Error: \/g\/G is not a place/],
    [() => ops['cam.viewport']('/g/G/v/:3'), /^Error: \/g\/G\/v\/:3 is not a place/],
    [() => ops['g.undo']({ hom: 1 }), /^Error: argument 1 of g\.undo at \.hom must be a string$/],
    [() => ops['g.undo'](3), /^Error: argument 1 of g\.undo must be a string or an object$/],
  ]
  for (const [call, re] of cases) assert.throws(call, re)
  assert.equal(s.nodes('G').length, 2, 'no refused call wrote')
  done()
})

test('a prop value that is an Option is refused: the store keeps values, not Options', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('G'); ops['g.addNodes']('G', [{ id: 'a' }, { id: 'b' }]); ops['g.addEdges']('G', [{ id: 'e', src: 'a', tgt: 'b' }]) })
  const msg = 'is an Option: for some(v) give v, and for none leave the key out (in a patch, remove the key)'
  const cases = [
    [() => ops['g.addNodes']('G', [{ id: 'c', props: { note: none } }]), `argument 2 of g.addNodes at [0].props.note ${msg}`],
    [() => ops['g.addEdges']('G', [{ id: 'f', src: 'a', tgt: 'b', props: { w: some(1) } }]), `argument 2 of g.addEdges at [0].props.w ${msg}`],
    [() => ops['g.setNodeProps']('G', [['a', { set: { note: { value: 'x', tag: 'some' } } }]]), `argument 2 of g.setNodeProps at [0][1].set.note ${msg}`],
    [() => ops['g.setEdgeProps']('G', [['e', { set: { note: { tag: 'none' } } }]]), `argument 2 of g.setEdgeProps at [0][1].set.note ${msg}`],
  ]
  for (const [call, text] of cases) assert.throws(call, { message: text })
  // Only those two exact shapes: a value with a tag field and other keys, or an Option deeper inside, is a value.
  s.task('ok', () => ops['g.addNodes']('G', [{ id: 'd', props: { kind: { tag: 'none', why: 'x' }, list: [none], t: { tag: 'some' } } }]))
  assert.equal(s.nodes('G').length, 3)
  done()
})

test('SHAPES and edsl/ give each argument the same keys, optional keys and leaf types', async () => {
  // tsc compares them: for each object of a param, an assertion on keyof and on each optional key.
  const { compileTs } = await import(path.join(REPO, 'plugins/quiver/server/typecheck.mjs'))
  const lines = [], labels = []
  const uncovered = []
  const walk = (check, type, label) => {
    if (check.ts) { lines.push(`const _${lines.length}: Same<${type}, ${check.ts}> = true`); labels.push(`${label}: the type`) }
    else if (check.fields) {
      const keys = Object.keys(check.fields)
      const names = keys.map(k => k.replace(/\?$/, ''))
      lines.push(`const _${lines.length}: Same<keyof ${type}, ${names.map(k => `'${k}'`).join(' | ') || 'never'}> = true`); labels.push(`${label}: the keys`)
      for (const k of keys) {
        const name = k.replace(/\?$/, '')
        lines.push(`const _${lines.length}: Same<{} extends Pick<${type}, '${name}'> ? true : false, ${k.endsWith('?')}> = true`); labels.push(`${label}.${name}: optional or not`)
        walk(check.fields[k], `NonNullable<${type}['${name}']>`, `${label}.${name}`)
      }
    } else if (check.item) walk(check.item, `${type}[number]`, `${label}[]`)
    else if (check.items) check.items.forEach((c, i) => walk(c, `${type}[${i}]`, `${label}[${i}]`))
    else uncovered.push(label)
  }
  for (const [op, params] of Object.entries(ops_module.SHAPES))
    params.forEach(([name, check], i) => walk(check, `NonNullable<Parameters<typeof ${op}>[${i}]>`, `${op} ${name.replace(/\?$/, '')}`))
  assert.deepEqual(uncovered, [], 'each check of SHAPES has a type to compare')
  assert.ok(lines.length > 100, `${lines.length} assertions`)
  const code = `type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false\n${lines.join('\n')}`
  try { await compileTs(code) } catch (e) {
    const bad = [...e.message.matchAll(/line (\d+),/g)].map(m => labels[Number(m[1]) - 2])
    assert.fail(`edsl/ and SHAPES differ: ${bad.join('; ') || e.message}`)
  }
})

test('import CSV: a column that the file does not have is refused, with the columns of the file', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id,kind\na,P\n')
  fs.writeFileSync(path.join(dir, 'e.csv'), 'from,to,relation\na,a,K\n')
  s.task('g', () => ops['g.addGraph']('G'))
  const n = path.join(dir, 'n.csv'), e = path.join(dir, 'e.csv')
  for (const [o, col] of [[{ nodes: { path: n, label: 'knd' } }, 'knd'], [{ nodes: { path: n, id: 'key' } }, 'key'], [{ edges: { path: e, src: 'from', tgt: 'to', label: 'rel' } }, 'rel'], [{ edges: { path: e } }, 'src']])
    await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('G', o)), { message: new RegExp(`has no column "${col}": its columns are `) })
  assert.equal(s.nodes('G').length, 0)
  done()
})

test('CSV: a row with another number of fields than the header is refused, unless ragged is given', async () => {
  const { dir, s, ops, done } = fresh()
  const f = path.join(dir, 'r.csv')
  fs.writeFileSync(f, 'id,k,m\na,1\nb,2,3,4\n')
  const msg = /r\.csv: the row on line 2 has 2 fields, and the header \(line 1\) has 3: fix the file, or give ragged: true/
  await assert.rejects(ops['io.readCsv'](f), msg)
  assert.deepEqual(await ops['io.readCsv'](f, { ragged: true }), [{ id: 'a', k: '1', m: '' }, { id: 'b', k: '2', m: '3' }])
  s.task('g', () => ops['g.addGraph']('G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('G', { nodes: { path: f } })), msg)
  await atask(s, 'i', () => ops['io.importCsv']('G', { nodes: { path: f, ragged: true } }))
  assert.equal(s.nodes('G').length, 2)
  done()
})

test('CSV: only an empty line is skipped; "" is a row, and an error gives the line in the file', async () => {
  const { dir, ops, done } = fresh()
  const f = path.join(dir, 'b.csv')
  fs.writeFileSync(f, 'id\na\n""\n\nb\n')
  assert.deepEqual(await ops['io.readCsv'](f), [{ id: 'a' }, { id: '' }, { id: 'b' }])
  fs.writeFileSync(f, '\nid,k\r\na,"1\n2"\r\n\r\n""\r\n')
  await assert.rejects(ops['io.readCsv'](f), /b\.csv: the row on line 6 has 1 fields, and the header \(line 2\) has 2/)
  done()
})

test('CSV: a quote that is not closed is refused with the line where it opens', async () => {
  const { dir, ops, done } = fresh()
  const f = path.join(dir, 'q.csv')
  fs.writeFileSync(f, 'id,v\na,"x\nb,y\n')
  await assert.rejects(ops['io.readCsv'](f), /q\.csv: the quote that opens a field on line 2 is not closed: the rest of the file would be one field/)
  assert.throws(() => parseCsv('a\n"x'), /the quote that opens a field on line 2 is not closed/)
  done()
})

test('CSV: a repeated column name gets a number, and a name that JavaScript gives a meaning to is refused', async () => {
  const { dir, s, ops, done } = fresh()
  const f = path.join(dir, 'h.csv')
  fs.writeFileSync(f, 'id,k,k,k (2)\na,1,2,3\n')
  assert.deepEqual(await ops['io.readCsv'](f), [{ id: 'a', k: '1', 'k (3)': '2', 'k (2)': '3' }])
  s.task('g', () => ops['g.addGraph']('G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('G', { nodes: { path: f, label: 'k' } })),
    /h\.csv has the column "k" 2 times: rename one of them/)
  await atask(s, 'i', () => ops['io.importCsv']('G', { nodes: { path: f, label: 'k (2)' } }))
  assert.deepEqual(s.nodes('G').map(n => [n.labels, n.props]), [[['3'], { k: '1', 'k (3)': '2' }]])
  fs.writeFileSync(f, 'id,toJSON\na,1\n')
  await assert.rejects(ops['io.readCsv'](f), /h\.csv: the column "toJSON" has a name that JavaScript gives a meaning to: rename the column/)
  done()
})

test('CSV: numbering repeated column names takes linear time', async () => {
  const { dir, ops, done } = fresh()
  const f = path.join(dir, 'w.csv'), n = 20000
  fs.writeFileSync(f, `${Array(n).fill('k').join(',')},k (3)\n${Array(n + 1).fill('v').join(',')}\n`)
  const t = Date.now()
  const [row] = await ops['io.readCsv'](f, { limit: 1 })
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms: a search from 2 for each name took about 10 s`)
  const keys = Object.keys(row)
  assert.equal(new Set(keys).size, n + 1)
  assert.deepEqual(keys.slice(0, 4), ['k', 'k (2)', 'k (4)', 'k (5)'], 'k (3) is a name of the file, so the numbers skip it')
  done()
})

test('CSV: an empty column name in importCsv is a name, and the file must have it', async () => {
  const { dir, s, ops, done } = fresh()
  const f = path.join(dir, 'e.csv')
  fs.writeFileSync(f, 'id,kind\na,P\n')
  s.task('g', () => ops['g.addGraph']('G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('G', { nodes: { path: f, label: '' } })), /e\.csv has no column "": its columns are id, kind/)
  fs.writeFileSync(f, 'src,tgt\na,b\n')
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('G', { edges: { path: f, id: '' } })), /has no column ""/)
  done()
})

test('a paged read with no limit refuses more than 1000 rows, and a read with a limit gives its page', () => {
  const { s, ops, done } = fresh()
  const many = Array.from({ length: 1001 }, (_, i) => ({ id: `n${String(i).padStart(4, '0')}` }))
  s.task('g', () => {
    ops['g.addGraph']('G'); ops['g.addNodes']('G', [...many, { id: 'hub' }])
    ops['g.addEdges']('G', many.map((n, i) => ({ id: `e${i}`, src: 'hub', tgt: n.id })))
  })
  const v = s.task('v', () => ops['view.make']('G'))
  const msg = (what, more = '') => ({ message: `${what} gives more than 1000 rows: give limit (and offset) to read a page${more}` })
  assert.throws(() => ops['g.nodes']('G'), msg('g.nodes', '; g.count gives the number of nodes of the graph'))
  assert.throws(() => ops['g.edges']('G', {}), msg('g.edges', '; g.count gives the number of edges of the graph'))
  assert.throws(() => ops['g.neighbors']('G', 'hub'), msg('g.neighbors'))
  assert.throws(() => ops['view.nodes']('G', v), msg('view.nodes', '; view.get(graph, ref).nodes gives the number of nodes of the view'))
  assert.equal(ops['g.nodes']('G', { limit: 2000 }).length, 1002)
  assert.equal(ops['g.nodes']('G', { offset: 1000, limit: 1000 }).length, 2)
  assert.equal(ops['g.nodes']('G', { label: 'none' }).length, 0, 'a filter that gives few rows needs no limit')
  done()
})

// #164: a look for each node and edge of a view.
function looked() {
  const t = fresh()
  t.s.task('g', () => {
    t.ops['g.addGraph']('G')
    t.ops['g.addNodes']('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    t.ops['g.addEdges']('G', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'bc', src: 'b', tgt: 'c' }])
  })
  return t
}
const nodeLook = (radius, color, title) => ({ radius, color, title })

test('looks: view.show takes a look with an id, and view.nodeLooks gives each field as the value or none', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('G', 'main', ['a', { id: 'b', radius: 3, color: '#f80' }], { edges: [{ id: 'ab', width: 0.5, title: 'knows' }] }))
  assert.deepEqual(ops['view.nodeLooks']('G', 'main'), [['b', nodeLook(3, '#f80', none)]], 'a node with no look has no row')
  assert.deepEqual(ops['view.edgeLooks']('G', 'main'), [['ab', { width: 0.5, color: none, title: 'knows' }]])
  const d = s.drawView(s.viewOf('G', 'main'))
  assert.deepEqual(d.nodes.map(n => n[4]), [[], [['radius', 3], ['color', '#f80']]])
  assert.deepEqual(d.edges.map(e => e[4]), [[['width', 0.5], ['title', 'knows']]])
  done()
})

test('looks: a write on a view keeps the looks of the items that stay, and an edge that leaves loses its look', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('G', 'main', [{ id: 'a', title: 'A' }, 'b', 'c'], { edges: [{ id: 'ab', color: '#00ff00' }, { id: 'bc', width: 2 }] })
    ops['view.place']('G', 'main', [['a', 1, 1]])
    ops['view.layout']('G', 'main', { rounds: 1, keep: true })
    ops['view.add']('G', 'main', ['a'])
    ops['view.remove']('G', 'main', ['c'])
  })
  assert.deepEqual(ops['view.nodeLooks']('G', 'main'), [['a', nodeLook(none, none, 'A')]])
  assert.deepEqual(ops['view.edgeLooks']('G', 'main').map(r => r[0]), ['ab'], 'bc left with c, with no error')
  s.task('rm', () => ops['g.removeEdges']('G', ['ab']))
  s.task('r', () => ops['view.refresh']('G', 'main'))
  assert.deepEqual(ops['view.edgeLooks']('G', 'main'), [], 'the newest version has no edge ab')
  assert.deepEqual(ops['view.nodeLooks']('G', 'main').map(r => r[0]), ['a'])
  done()
})

test('looks: view.look changes only the fields given, none removes one, and the nodes and positions stay', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('G', 'main', [{ id: 'a', radius: 1, color: '#123' }, 'b'], { edges: [{ id: 'ab', width: 1, title: 't' }] })
    ops['view.place']('G', 'main', [['b', 5, 6]])
    ops['view.look']('G', 'main', { nodes: [{ id: 'a', color: none, title: 'A' }, { id: 'b', radius: 2 }], edges: [{ id: 'ab', title: none }] })
  })
  assert.deepEqual(ops['view.nodeLooks']('G', 'main'), [['a', nodeLook(1, none, 'A')], ['b', nodeLook(2, none, none)]])
  assert.deepEqual(ops['view.edgeLooks']('G', 'main'), [['ab', { width: 1, color: none, title: none }]])
  assert.deepEqual(ops['view.nodes']('G', 'main'), [['a', none], ['b', some({ x: 5, y: 6 })]])
  s.task('clear', () => ops['view.look']('G', 'main', { edges: [{ id: 'ab', width: none }] }))
  assert.deepEqual(ops['view.edgeLooks']('G', 'main'), [], 'a look with no field is no look')
  done()
})

test('looks: a look that the code reads can be written back as it is', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('G', 'main', [{ id: 'a', radius: 1, title: 'A' }, { id: 'b', color: '#123' }, 'c'], { edges: [{ id: 'ab', width: 2, color: '#fff' }, { id: 'bc', title: 't' }] })
    ops['view.show']('G', 'copy', ['a', 'b', 'c'])
  })
  const nodes = ops['view.nodeLooks']('G', 'main'), edges = ops['view.edgeLooks']('G', 'main')
  s.task('back', () => ops['view.look']('G', 'copy', { nodes: nodes.map(([id, l]) => ({ id, ...l })), edges: edges.map(([id, l]) => ({ id, ...l })) }))
  assert.deepEqual([ops['view.nodeLooks']('G', 'copy'), ops['view.edgeLooks']('G', 'copy')], [nodes, edges])
  done()
})

test('looks: a look of an item that is not in the view is refused', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('G', 'main', ['a', 'b']))
  assert.throws(() => s.task('n', () => ops['view.look']('G', 'main', { nodes: [{ id: 'c', radius: 1 }] })), /look of node "c", which is not in the view/)
  assert.throws(() => s.task('e', () => ops['view.look']('G', 'main', { edges: [{ id: 'bc', width: 1 }] })), /look of edge "bc", which is not in the view/)
  assert.throws(() => s.task('x', () => ops['view.add']('G', 'main', ['a'], { edges: [{ id: 'nope', width: 1 }] })), /look of edge "nope", which is not in the view/)
  done()
})

test('looks: the shape of a look is checked, with the place', () => {
  const { s, ops, done } = looked()
  for (const [items, re] of [
    [[{ id: 'a', color: 'red' }], /argument 3 of view.show at \[0\] must be a node id \(a string\) or an object|at \[0\]\.color must be a hex color/],
    [[{ id: 'a', radius: -1 }], /at \[0\]\.radius must be a finite number of 0 or more, or none/],
    [[{ id: 'a', title: 'x'.repeat(1025) }], /at \[0\]\.title must be a string of at most 1024 characters/],
    [[{ id: 'a', size: 1 }], /at \[0\]\.size is not a key of it/],
    [[{ id: 'a', radius: some(1) }], /at \[0\]\.radius must be a finite number of 0 or more, or none/],
  ]) assert.throws(() => s.task('v', () => ops['view.show']('G', 'main', items)), re, JSON.stringify(items))
  for (const c of ['#abc', '#AABBCC', '#aabbcc80']) s.task('ok', () => ops['view.show']('G', 'main', [{ id: 'a', color: c }]))
  done()
})

test('looks: view.make takes looks, and with from copies the looks of that view', () => {
  const { s, ops, done } = looked()
  const [v, w] = s.task('v', () => {
    const v = ops['view.make']('G', { ids: [{ id: 'a', radius: 4 }, 'b', 'c'], edges: [{ id: 'bc', color: '#fff' }] })
    return [v, ops['view.make']('G', { ids: ['a', { id: 'b', title: 'B' }], from: v })]
  })
  assert.deepEqual(ops['view.nodeLooks']('G', v).map(r => r[0]), ['a'])
  assert.deepEqual(ops['view.nodeLooks']('G', w), [['a', nodeLook(4, none, none)], ['b', nodeLook(none, none, 'B')]])
  assert.deepEqual(ops['view.edgeLooks']('G', w), [], 'c is not in w, so bc is not')
  done()
})

test('looks: a change of a look only is a change of the drawn view', () => {
  const { s, ops, done } = looked()
  const v = s.task('v', () => ops['view.show']('G', 'main', ['a', 'b']))
  const w = s.task('l', () => ops['view.look']('G', 'main', { nodes: [{ id: 'a', color: '#f00' }], edges: [{ id: 'ab', width: 2 }] }))
  const dv = s.drawView(v), dw = s.drawView(w)
  assert.deepEqual(dw.nodes.filter((n, i) => JSON.stringify(n) !== JSON.stringify(dv.nodes[i])).map(n => n[0]), ['a'])
  assert.deepEqual(dw.edges.map(e => [e[3], e[4]]), [['ab', [['width', 2]]]])
  done()
})

test('a read of a view that does not match its graph gives what it can, and one warning for each problem of each view in the run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ops-'))
  const file = path.join(dir, 'quiver.db')
  const s = openStore(file)
  const warnings = []
  const ops = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none }, { warn: w => warnings.push(w) })
  s.task('g', () => {
    ops['g.addGraph']('G')
    ops['g.addNodes']('G', [{ id: 'a' }, { id: 'b' }])
    ops['g.addEdges']('G', [{ id: 'ab', src: 'a', tgt: 'b' }])
    ops['view.show']('G', 'main', [{ id: 'a', radius: 1 }, 'b'], { edges: [{ id: 'ab', width: 2 }] })
  })
  const w = s.viewOf('G', 'main'), at = s.view(w).version
  assert.deepEqual(ops['view.nodes']('G', 'main').map(r => r[0]), ['a', 'b'])
  assert.deepEqual(warnings, [], 'a view that matches gives no warning')
  const db = new DatabaseSync(file)
  db.exec("DELETE FROM node WHERE graph = 'G' AND id = 'b'; DELETE FROM edge WHERE graph = 'G' AND id = 'ab'")
  db.close()
  const again = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none }, { warn: w => warnings.push(w) })
  assert.deepEqual(again['view.nodes']('G', 'main').map(r => r[0]), ['a', 'b'])
  assert.deepEqual(again['view.nodeLooks']('G', 'main').map(r => r[0]), ['a'])
  assert.deepEqual(again['view.edgeLooks']('G', 'main').map(r => r[0]), ['ab'])
  assert.equal(again['view.get']('G', 'main').nodes, 2)
  assert.deepEqual(warnings, [
    `view ${w} does not match version ${at} of graph G: it has nodes that the version does not have: "b"`,
    `view ${w} does not match version ${at} of graph G: it has looks of edges that the version does not have: "ab"`,
  ], 'each problem once, for all the reads of the view in one run')
  // A write on the name reads the old view too, and the new view matches its graph.
  warnings.length = 0
  const fixed = s.task('fix', () => again['view.refresh']('G', 'main'))
  assert.equal(warnings.length, 0, 'the old view warned once in this run already')
  assert.deepEqual(s.viewProblems(fixed), [])
  assert.deepEqual(again['view.nodes']('G', 'main').map(r => r[0]), ['a'])
  s.close(); fs.rmSync(dir, { recursive: true, force: true })
})

test('a run does not check a view that it made: the view matched when it was made, and the commit checks the writes after it', () => {
  const { s, ops, done } = looked()
  const checked = []
  const viewProblems = s.viewProblems
  s.viewProblems = w => { checked.push(w); return viewProblems(w) }
  s.task('v', () => ops['view.show']('G', 'main', ['a', 'b']))
  const first = s.viewOf('G', 'main')
  assert.deepEqual(checked, [], 'a new name has no old view')
  // A second run. Each write on a name reads the old view: after the first write, the view that the write before it made.
  const run = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none })
  s.task('loop', () => { for (let i = 0; i < 3; i++) run['view.place']('G', 'main', [['a', i, i]]) })
  s.task('add', () => run['view.add']('G', 'main', ['c']))
  const made = s.task('make', () => run['view.make']('G', { from: s.viewOf('G', 'main') }))
  assert.deepEqual(run['view.nodes']('G', made).map(r => r[0]), ['a', 'b', 'c'])
  assert.deepEqual(checked, [first], 'only the view that this run did not make')
  done()
})

test('looks: a task fails when a later write replaces the edge of a look that a write on the view carried, with an end outside the view', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('G', 'main', ['a', 'b'], { edges: [{ id: 'ab', width: 2 }] }))
  const move = tgt => s.task('carry', () => {
    ops['g.addNodes']('G', [{ id: 'd' }])
    ops['view.place']('G', 'main', [['a', 1, 1]])
    ops['g.removeEdges']('G', ['ab'])
    ops['g.addEdges']('G', [{ id: 'ab', src: 'a', tgt }])
  })
  assert.throws(() => move('c'), /view \d+ has looks of edges with an end outside the view: "ab"/)
  assert.throws(() => s.task('node', () => { ops['g.addNodes']('G', [{ id: 'd' }]); ops['view.place']('G', 'main', [['a', 1, 1]]); ops['g.removeNodes']('G', ['b']) }), /view \d+ has nodes that its version does not have: "b"/)
  move('b')
  assert.deepEqual(ops['view.edgeLooks']('G', 'main').map(r => r[0]), ['ab'], 'both ends in the view: the carried look stays')
  done()
})
