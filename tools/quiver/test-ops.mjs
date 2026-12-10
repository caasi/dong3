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
const { makeOps, parseCsv, forceLayout } = await import(path.join(REPO, 'plugins/quiver/server/ops.mjs'))

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ops-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  const ops = makeOps(s, { fly: () => null, viewport: () => null })
  return { dir, s, ops, done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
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
  const v2 = s.task('layout', () => ops['view.layout'](v1, { keep: true }))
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
  const v2 = s.task('place', () => ops['view.place'](v1, [['b', 9, 9], ['c', 3, 3]]))
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['b', 9, 9], ['c', 3, 3]])
  assert.throws(() => s.task('bad', () => ops['view.place'](v1, [['zz', 1, 1]])), /position of node "zz", which is not in the view/)
  for (const bad of [[null, 5], [1, NaN], ['1', 2]]) {
    assert.throws(() => s.task('bad', () => ops['view.place'](v1, [['a', ...bad]])), /position of node "a" must be two finite numbers/)
  }
  assert.deepEqual(s.viewNodes(v1)[0], ['a', 1, 1], 'a bad position does not remove the old one')
  for (const bad of ['a', [1], [['a']].concat(null)]) assert.throws(() => s.task('bad', () => ops['view.place'](v1, bad)), /positions must be a list of \[id, x, y\]/)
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
  assert.throws(() => s.task('bad', () => ops['view.make']('G', { from: v1, positions: 'x' })), /positions must be a list of \[id, x, y\]/)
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
  assert.equal(ops['view.of']('G', 'main'), v)
  assert.deepEqual(ops['view.names']('G'), [{ name: 'main', view: v }])
  assert.equal(ops['view.get'](v).nodes, 3)
  assert.deepEqual(ops['view.nodes'](v, { limit: 1, offset: 1 }), [['b', null, null]])
  done()
})

test('the layout stops at the deadline of the run, and its task rolls back', () => {
  const { s, done } = fresh()
  const ops = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  abc(s)
  const v = s.task('v', () => s.makeView('G'))
  // The task writes before the layout throws, so the checks below fail if it does not roll back.
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); ops['view.layout'](v, { rounds: 1e9 }) }), /the layout passed the deadline of the run/)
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
    [{ offset: 1.5 }, /offset must be an integer of 0 or more: 1.5/], [{ limit: '2' }, /limit must be an integer of 0 or more: "2"/]])
    await assert.rejects(ops['io.readCsv'](f, opts), re, JSON.stringify(opts))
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
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); late['view.layout'](v, { rounds: 0 }) }), /passed the deadline of the run/)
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
  assert.equal(ops['g.undo']('G'), 'two')
  assert.equal(ops['g.undo'](), 'hom2', 'with no graph: the last task of this session')
  done()
})
