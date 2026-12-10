#!/usr/bin/env node
// Checks the ops of the eDSL (plugins/quiver/server/ops.mjs): CSV, import, filters and layout.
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

test('the layout op writes positions in a task, and keep holds placed nodes', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }, { id: 'b' }]); s.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }]); s.setPositions('G', [['a', 5, 5]]) })
  s.task('layout', () => ops['g.layout']('G', { keep: true }))
  const pos = s.positions('G')
  assert.deepEqual(pos[0], ['a', 5, 5])
  assert.ok(pos[1][1] != null && pos[1][2] != null)
  done()
})

test('the layout stops at the deadline of the run, and its task rolls back', () => {
  const { s, done } = fresh()
  const ops = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }, { id: 'b' }]) })
  assert.throws(() => s.task('layout', () => ops['g.layout']('G', { rounds: 1e9 })), /the layout passed the deadline of the run/)
  assert.deepEqual(s.positions('G'), [['a', null, null], ['b', null, null]])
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

test('the layout writes no positions after the deadline of the run, also with no rounds', () => {
  const { s, done } = fresh()
  const late = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }]) })
  assert.throws(() => s.task('layout', () => late['g.layout']('G', { rounds: 0 })), /passed the deadline of the run/)
  assert.deepEqual(s.positions('G'), [['a', null, null]])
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
