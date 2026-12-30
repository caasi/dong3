#!/usr/bin/env node
// Checks the SQLite store of quiver (plugins/quiver/server/store.mjs). The rules come from the Alloy
// models tools/quiver/alloy/store.als and versions.als, and the undo rule from tools/quiver/tla/Versions.tla:
// each commit makes a version, a hom is pinned to versions of its graphs, and the commit of the outermost
// task checks each map that it wrote. A map can be partial.
// Usage: node tools/quiver/test-store.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
const { DatabaseSync } = await import('node:sqlite')

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  return { s, file: path.join(dir, 'quiver.db'), done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
// G: a -> b twice (parallel), b -> b (self-loop). T: one node type N, one edge type r.
function sample(s) {
  s.task('sample', () => {
    s.addGraph('G'); s.addGraph('T')
    s.addNodes('G', [{ id: 'a', labels: ['Person'], props: { name: 'Ann' } }, { id: 'b' }])
    s.addEdges('G', [{ id: 'e1', src: 'a', tgt: 'b', label: 'knows' }, { id: 'e2', src: 'a', tgt: 'b', label: 'knows' }, { id: 'e3', src: 'b', tgt: 'b' }])
    s.addNodes('T', [{ id: 'N' }])
    s.addEdges('T', [{ id: 'r', src: 'N', tgt: 'N' }])
  })
}
const ids = rows => rows.map(r => r.id)
const counts = ({ unmappedNodes, unmappedEdges, broken }) => ({ unmappedNodes, unmappedEdges, broken })
const names = h => h.map(c => c.name)

test('parallel edges and a self-loop are legal', () => {
  const { s, done } = fresh()
  sample(s)
  assert.deepEqual(ids(s.edges('G')), ['e1', 'e2', 'e3'])
  assert.deepEqual(s.edges('G').find(e => e.id === 'e3'), { id: 'e3', src: 'b', tgt: 'b', label: null, props: {} })
  assert.deepEqual(s.nodes('G')[0], { id: 'a', labels: ['Person'], props: { name: 'Ann' } })
  done()
})

test('an edge needs both ends in its own graph', () => {
  const { s, done } = fresh()
  sample(s)
  assert.throws(() => s.task('x', () => s.addEdges('G', [{ id: 'e9', src: 'a', tgt: 'N' }])))
  assert.deepEqual(ids(s.edges('G')), ['e1', 'e2', 'e3'], 'the failed task changed nothing')
  done()
})

test('a homomorphism G -> T: parallel edges share a type, and a check reports nothing missing', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T')
    s.mapNodes('typing', [['a', 'N'], ['b', 'N']])
    s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  assert.deepEqual(counts(s.checkHom('typing')), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  done()
})

test('a map stays inside its two graphs', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('hom', () => s.addHom('h', 'G', 'T'))
  assert.throws(() => s.task('x', () => s.mapNodes('h', [['a', 'b']])), 'b is a node of G, not of T')
  assert.throws(() => s.task('x', () => s.mapNodes('h', [['N', 'N']])), 'N is a node of T, not of G')
  done()
})

test('a partial map is legal, and the check counts what is not mapped', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('partial', () => { s.addHom('h', 'G', 'T'); s.mapNodes('h', [['b', 'N']]); s.mapEdges('h', [['e3', 'r']]) })
  assert.deepEqual(counts(s.checkHom('h')), { unmappedNodes: 1, unmappedEdges: 2, broken: [] })
  done()
})

test('a task that breaks preservation rolls back, also when an end of the edge is not mapped', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('more T', () => { s.addNodes('T', [{ id: 'M' }]); s.addEdges('T', [{ id: 'q', src: 'M', tgt: 'N' }]) })
  // e3 is b -> b, and q is M -> N: the ends do not match.
  assert.throws(() => s.task('bad', () => { s.addHom('h', 'G', 'T'); s.mapNodes('h', [['b', 'N']]); s.mapEdges('h', [['e3', 'q']]) }), /e3/)
  assert.equal(s.homs().length, 0, 'the hom of the failed task is gone')
  // The end a of e1 has no map: a missing row must not pass the check.
  assert.throws(() => s.task('bad2', () => { s.addHom('h', 'G', 'T'); s.mapNodes('h', [['b', 'N']]); s.mapEdges('h', [['e1', 'r']]) }), /e1/)
  // The same for the target end b of e1.
  assert.throws(() => s.task('bad3', () => { s.addHom('h', 'G', 'T'); s.mapNodes('h', [['a', 'N']]); s.mapEdges('h', [['e1', 'r']]) }), /e1/)
  done()
})

test('a quotient maps an edge between two nodes to a self-loop', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('quotient', () => {
    s.addGraph('Q'); s.addNodes('Q', [{ id: 'x' }]); s.addEdges('Q', [{ id: 'l', src: 'x', tgt: 'x' }])
    s.addHom('q', 'G', 'Q'); s.mapNodes('q', [['a', 'x'], ['b', 'x']]); s.mapEdges('q', [['e1', 'l'], ['e2', 'l'], ['e3', 'l']])
  })
  assert.deepEqual(s.checkHom('q').broken, [])
  done()
})

test('a nested task joins the outer one, and undo takes back the outer task', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('outer', () => {
    s.addNodes('G', [{ id: 'c' }])
    s.task('inner', () => s.addEdges('G', [{ id: 'e4', src: 'c', tgt: 'a' }]))
  })
  assert.deepEqual(names(s.history()).slice(-1), ['outer'])
  assert.equal(s.undo(), 'outer')
  assert.deepEqual(ids(s.nodes('G')), ['a', 'b'])
  assert.deepEqual(ids(s.edges('G')), ['e1', 'e2', 'e3'])
  assert.equal(s.undo(), 'sample')
  assert.equal(s.graphs().length, 0)
  assert.equal(s.undo(), null, 'nothing left to undo')
  done()
})

test('an inner task that fails and is caught rolls back only itself', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('outer', () => {
    s.addNodes('G', [{ id: 'c' }])
    try { s.task('inner', () => { s.addNodes('G', [{ id: 'd' }]); s.addEdges('G', [{ id: 'e9', src: 'd', tgt: 'zz' }]) }) } catch {}
  })
  assert.deepEqual(ids(s.nodes('G')), ['a', 'b', 'c'])
  done()
})

test('remove nodes takes their edges; a hom stays on its versions; undo brings all back', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]); s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  s.task('remove a', () => s.removeNodes('G', ['a']))
  assert.deepEqual(ids(s.nodes('G')), ['b'])
  assert.deepEqual(ids(s.edges('G')), ['e3'])
  const c = s.checkHom('typing')
  assert.deepEqual(counts(c), { unmappedNodes: 0, unmappedEdges: 0, broken: [] }, 'the hom reads the version that it is pinned to')
  assert.ok(c.dom.version < c.dom.head, 'the domain has a newer version than the hom')
  assert.equal(s.mapOf('typing').nodes.length, 2, 'the map keeps its rows')
  s.undo()
  assert.deepEqual(s.nodes('G')[0], { id: 'a', labels: ['Person'], props: { name: 'Ann' } })
  assert.deepEqual(ids(s.edges('G')), ['e1', 'e2', 'e3'])
  done()
})

test('a node of a codomain that a map uses can be removed, and the hom stays clean', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]); s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  s.task('remove N', () => s.removeNodes('T', ['N']))
  assert.deepEqual(counts(s.checkHom('typing')), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  done()
})

test('an old version of a graph can be read', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.history().at(-1).version
  s.task('remove a', () => s.removeNodes('G', ['a']))
  assert.deepEqual(ids(s.nodes('G', { version: v })), ['a', 'b'])
  assert.deepEqual(ids(s.edges('G', { version: v })), ['e1', 'e2', 'e3'])
  assert.deepEqual(s.count('G', { version: v }), { nodes: 2, edges: 3 })
  assert.deepEqual(s.count('G'), { nodes: 1, edges: 1 })
  done()
})

test('a new hom on newer versions can start from the map of an older hom', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]); s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  s.task('more G', () => s.addNodes('G', [{ id: 'c' }]))
  s.task('typing2', () => s.addHom('typing2', 'G', 'T', { from: 'typing' }))
  assert.deepEqual(counts(s.checkHom('typing2')), { unmappedNodes: 1, unmappedEdges: 0, broken: [] })
  const c = s.checkHom('typing2')
  assert.equal(c.dom.version, c.dom.head)
  s.task('remove a', () => s.removeNodes('G', ['a']))
  assert.throws(() => s.task('typing3', () => s.addHom('typing3', 'G', 'T', { from: 'typing' })), /typing3.*"a"/s, 'a copy that maps a node that is gone rolls back')
  done()
})

test('set props replaces the given keys, a null removes a key, and undo restores', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('props', () => s.setNodeProps('G', [['a', { name: 'Anna', age: 3 }]]))
  assert.deepEqual(s.nodes('G')[0].props, { name: 'Anna', age: 3 })
  s.task('drop', () => s.setNodeProps('G', [['a', { age: null }]]))
  assert.deepEqual(s.nodes('G')[0].props, { name: 'Anna' })
  s.undo(); s.undo()
  assert.deepEqual(s.nodes('G')[0].props, { name: 'Ann' })
  done()
})

test('a write outside a task is refused', () => {
  const { s, done } = fresh()
  assert.throws(() => s.addGraph('G'), /task/)
  done()
})

test('the store survives a reopen, with its history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const s = openStore(file)
  sample(s)
  s.close()
  const s2 = openStore(file)
  assert.deepEqual(ids(s2.edges('G')), ['e1', 'e2', 'e3'])
  assert.equal(s2.undo(), 'sample', 'the same owner id is the same session')
  s2.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('ids: a graph, node or edge id that is not legal is refused', () => {
  const { s, done } = fresh()
  assert.throws(() => s.task('x', () => s.addGraph('a/b')))
  s.task('g', () => s.addGraph('G'))
  assert.throws(() => s.task('x', () => s.addNodes('G', [{ id: '' }])))
  done()
})

test('one writer for each graph: another session cannot write it while the writer lives', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid }), b = openStore(file, { id: 'B', pid: process.pid })
  a.task('g', () => a.addGraph('G'))
  assert.throws(() => b.task('x', () => b.addNodes('G', [{ id: 'n' }])), /written by another session/)
  b.task('h', () => b.addGraph('H'))
  a.close()
  b.task('now', () => b.addNodes('G', [{ id: 'n' }]))
  assert.deepEqual(ids(b.nodes('G')), ['n'])
  b.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a claim of a process that ended does not block', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const dead = openStore(file, { id: 'D', pid: 2 ** 22 + 12345 })  // above pid_max on Linux, so no such process
  dead.task('g', () => dead.addGraph('G'))
  const b = openStore(file, { id: 'B', pid: process.pid })
  b.task('n', () => b.addNodes('G', [{ id: 'n' }]))
  b.close(); dead.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('undo() takes back the last task of this session; undo(graph) also takes back a task of an ended session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid })
  a.task('a1', () => a.addGraph('G'))
  a.task('a2', () => a.addNodes('G', [{ id: 'n' }]))
  a.close()
  const b = openStore(file, { id: 'B', pid: process.pid })
  assert.equal(b.undo(), null, 'B has no task of its own')
  assert.equal(b.undo('G'), 'a2')
  assert.deepEqual(ids(b.nodes('G')), [])
  assert.equal(b.undo('G'), 'a1')
  assert.deepEqual(b.graphs(), [])
  assert.equal(b.undo('G'), null)
  b.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an undo of a task is refused when a later live task wrote another graph of that task (Versions.tla)', () => {
  const { s, done } = fresh()
  s.task('both', () => { s.addGraph('G'); s.addGraph('H'); s.addNodes('G', [{ id: 'g' }]); s.addNodes('H', [{ id: 'h' }]) })
  s.task('H only', () => s.addNodes('H', [{ id: 'h2' }]))
  assert.throws(() => s.undo('G'), /cannot undo "both": the later task "H only" changed H/)
  assert.equal(s.undo('H'), 'H only')
  assert.equal(s.undo('G'), 'both')
  assert.deepEqual(s.graphs(), [])
  done()
})

test('undo is a new version: the history grows, and an undone task is marked', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('c', () => s.addNodes('G', [{ id: 'c' }]))
  s.undo()
  const h = s.history()
  assert.deepEqual(h.map(c => [c.name, c.undo ?? null, c.undone]), [['sample', null, false], ['c', null, true], ['undo c', h[1].version, false]])
  assert.ok(h[0].version < h[1].version && h[1].version < h[2].version)
  assert.deepEqual(names(s.history('T')), ['sample'], 'the history of one graph')
  done()
})

function two() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid }), b = openStore(file, { id: 'B', pid: process.pid })
  return { a, b, done: () => { a.close(); b.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('an inner task that rolls back does not take away the claim of the outer task', () => {
  const { a, b, done } = two()
  a.begin('outer'); a.begin('inner'); a.addGraph('G'); a.rollback()
  a.addGraph('G'); a.commit()
  assert.throws(() => b.task('steal', () => b.addNodes('G', [{ id: 'y' }])), /written by another session/)
  done()
})

test('a name for a view that does not exist is refused, so undo stays possible', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  assert.throws(() => s.task('name', () => s.nameView('G', 'main', 999)), /no view 999/)
  assert.equal(s.undo(), 'g')
  done()
})

test('a removal does not touch a hom of another session: the hom stays on its versions', () => {
  const { a, b, done } = two()
  b.task('Y', () => { b.addGraph('Y'); b.addNodes('Y', [{ id: 'y' }, { id: 'z' }]) })
  a.task('X', () => { a.addGraph('X'); a.addNodes('X', [{ id: 'x' }]); a.addHom('h', 'X', 'Y'); a.mapNodes('h', [['x', 'y']]) })
  b.task('rm', () => b.removeNodes('Y', ['y']))
  assert.deepEqual(a.mapOf('h').nodes, [['x', 'y']])
  assert.deepEqual(counts(a.checkHom('h')), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  done()
})

test('writes in one task are kept and merged: the last patch of a node wins, and an add then a remove leaves nothing', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  s.task('many', () => {
    for (let i = 0; i < 5; i++) s.setNodeProps('G', [['n', { i }]])
    s.addNodes('G', [{ id: 'tmp' }])
    s.removeNodes('G', ['tmp'])
  })
  assert.deepEqual(s.nodes('G'), [{ id: 'n', labels: [], props: { i: 4 } }])
  done()
})

test('a write that names a row that does not exist fails at the next read, inside its task', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  s.begin('t')
  s.setNodeProps('G', [['zz', { a: 1 }]])
  assert.throws(() => s.nodes('G'), /no node "zz" in graph G/)
  s.rollback()
  assert.deepEqual(ids(s.nodes('G')), ['n'])
  done()
})

test('a removal of 1000 nodes from 100 000 is fast', () => {
  const { s, done } = fresh()
  const N = 100000
  s.task('big', () => {
    s.addGraph('G')
    s.addNodes('G', Array.from({ length: N }, (_, i) => ({ id: `n${i}` })))
    s.addEdges('G', Array.from({ length: 3 * N }, (_, i) => ({ id: `e${i}`, src: `n${Math.floor(i / 3)}`, tgt: `n${(i * 7919) % N}` })))
  })
  const t0 = performance.now()
  s.task('rm', () => { for (let i = 0; i < 1000; i++) s.removeNodes('G', [`n${i * 100}`]) })
  const ms = performance.now() - t0
  assert.equal(s.count('G').nodes, N - 1000)
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`)
  done()
})

test('labels must be a list of strings', () => {
  const { s, done } = fresh()
  s.task('g', () => s.addGraph('G'))
  assert.throws(() => s.task('n', () => s.addNodes('G', [{ id: 'b', labels: 'Person' }])), /labels of node "b" must be a list of strings/)
  assert.throws(() => s.task('n', () => s.addNodes('G', [{ id: 'b', labels: [1] }])), /labels of node "b" must be a list of strings/)
  done()
})

test('the log since a version names each later commit, also an undo', () => {
  const { s, done } = fresh()
  s.task('a', () => s.addGraph('G'))
  s.task('b', () => s.addNodes('G', [{ id: 'n' }]))
  const before = s.logSince(0).seq
  s.undo()
  s.task('c', () => s.addNodes('G', [{ id: 'm' }]))
  const after = s.logSince(before)
  assert.deepEqual(after.rows.map(r => r.scopes), [['G'], ['G']])
  assert.equal(after.seq, s.history().at(-1).version)
  done()
})

test('the log names the graphs of the views that each commit made, also for a task that only made views', () => {
  const { s, done } = fresh()
  s.task('a', () => { s.addGraph('G'); s.addGraph('H') })
  const before = s.logSince(0).seq
  s.task('views', () => { s.makeView('G'); s.makeView('G'); s.makeView('H') })
  s.task('b', () => s.addNodes('G', [{ id: 'n' }]))
  assert.deepEqual(s.logSince(before).rows.map(r => [r.scopes, r.views.sort()]), [[[], ['G', 'H']], [['G'], []]])
  done()
})

test('a close with an open task still frees the claims of the session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid })
  a.task('g', () => a.addGraph('G'))
  a.begin('open'); a.addNodes('G', [{ id: 'x' }])
  a.close()
  const b = openStore(file, { id: 'B', pid: process.pid })
  b.task('write', () => b.addNodes('G', [{ id: 'y' }]))
  assert.deepEqual(b.nodes('G').map(n => n.id), ['y'], 'the open task of A was discarded')
  b.close(); fs.rmSync(dir, { recursive: true, force: true })
})

test('a store of 0.2 is copied once into the new file as one version, and the old file stays', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-'))
  const oldFile = path.join(dir, 'quiver.db'), file = path.join(dir, 'quiver-2.db')
  // The tables of 0.2 that hold data, without their keys: the copy reads only these columns.
  const old = new DatabaseSync(oldFile)
  old.exec(`CREATE TABLE graph (id TEXT); CREATE TABLE node (graph TEXT, id TEXT, labels TEXT, props TEXT, x REAL, y REAL);
    CREATE TABLE edge (graph TEXT, id TEXT, src TEXT, tgt TEXT, label TEXT, props TEXT); CREATE TABLE hom (id TEXT, dom TEXT, cod TEXT);
    CREATE TABLE hom_node (hom TEXT, dom TEXT, cod TEXT, from_id TEXT, to_id TEXT); CREATE TABLE hom_edge (hom TEXT, dom TEXT, cod TEXT, from_id TEXT, to_id TEXT);
    INSERT INTO graph VALUES ('G'), ('T');
    INSERT INTO node VALUES ('G', 'a', '["P"]', '{"n":1}', 1, 2), ('G', 'b', '[]', '{}', NULL, NULL), ('T', 'N', '[]', '{}', NULL, NULL);
    INSERT INTO edge VALUES ('G', 'e', 'a', 'b', 'knows', '{}'), ('T', 'r', 'N', 'N', NULL, '{}');
    INSERT INTO hom VALUES ('h', 'G', 'T');
    INSERT INTO hom_node VALUES ('h', 'G', 'T', 'a', 'N'), ('h', 'G', 'T', 'b', 'N'); INSERT INTO hom_edge VALUES ('h', 'G', 'T', 'e', 'r');`)
  old.close()
  const s = openStore(file, { id: 'A', pid: process.pid }, { from: oldFile })
  assert.deepEqual(s.nodes('G'), [{ id: 'a', labels: ['P'], props: { n: 1 } }, { id: 'b', labels: [], props: {} }])
  assert.deepEqual(s.viewNodes(s.viewOf('G', 'main')), [['a', 1, 2], ['b', null, null]], 'the positions of 0.2 are a view named main')
  assert.equal(s.viewOf('T', 'main'), null, 'T had no positions')
  assert.deepEqual(s.edges('G'), [{ id: 'e', src: 'a', tgt: 'b', label: 'knows', props: {} }])
  assert.deepEqual(counts(s.checkHom('h')), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  assert.deepEqual(s.history().map(c => [c.version, c.name]), [[1, 'copy of quiver.db'], [2, 'views from the positions of 0.3']])
  assert.equal(s.undo('G'), null, 'the copy cannot be undone')
  s.close()
  const again = openStore(file, { id: 'B', pid: process.pid }, { from: oldFile })
  assert.equal(again.history().length, 2, 'the copy and the migration of positions run once')
  again.close()
  assert.ok(fs.existsSync(oldFile))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('undo({hom}) takes back the last task that wrote a hom, also a task of an ended session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid })
  sample(a)
  a.task('type G', () => { a.addHom('typing', 'G', 'T'); a.mapNodes('typing', [['a', 'N']]) })
  a.close()
  const b = openStore(file, { id: 'B', pid: process.pid })
  assert.equal(b.undo({ hom: 'typing' }), 'type G')
  assert.deepEqual(b.homs(), [])
  assert.deepEqual(ids(b.nodes('G')), ['a', 'b'], 'the graphs stay')
  assert.throws(() => b.undo({ hom: 'no/such' }), /a hom id/)
  b.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a write error drops the writes kept since the last read; a nested task keeps the error to itself', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  s.begin('outer')
  s.addNodes('G', [{ id: 'x' }])
  s.count('G')
  s.addNodes('G', [{ id: 'lost' }])
  s.removeNodes('G', ['zz'])
  assert.throws(() => s.count('G'), /no node "zz"/)
  assert.throws(() => s.task('inner', () => { s.addNodes('G', [{ id: 'also lost' }]); s.removeNodes('G', ['zz']) }), /no node "zz"/)
  s.addNodes('G', [{ id: 'y' }])
  s.commit()
  assert.deepEqual(ids(s.nodes('G')), ['n', 'x', 'y'])
  done()
})

test('undo selects its task under the write lock: a task that commits while the undo waits is not lost', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid })
  a.task('make g', () => { a.addGraph('G'); a.addNodes('G', [{ id: 'a' }]) })
  a.close()
  // Another process holds the write lock in a task, then commits. Its claim names a pid that does not run,
  // as the claim of a session that crashed after its commit: the claim does not refuse the undo.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { openStore } = await import(${JSON.stringify(path.join(REPO, 'plugins/quiver/server/store.mjs'))})
    const s = openStore(${JSON.stringify(file)}, { id: 'C', pid: 4194303 })
    s.begin('add b'); s.addNodes('G', [{ id: 'b' }]); s.count('G')
    console.log('holding')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
    s.commit(); process.exit(0)`], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(resolve => child.stdout.on('data', d => { if (String(d).includes('holding')) resolve() }))
  const b = openStore(file, { id: 'B', pid: process.pid })
  assert.equal(b.undo('G'), 'add b')
  assert.deepEqual(ids(b.nodes('G')), ['a'])
  b.close()
  await new Promise(resolve => child.exitCode === null ? child.on('exit', resolve) : resolve())
  fs.rmSync(dir, { recursive: true, force: true })
})

test('after a caught write error, the task can write again and commit', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('A'); s.addGraph('B'); s.addNodes('A', [{ id: 'n' }]) })
  s.begin('t')
  s.addHom('h', 'A', 'B')
  s.addNodes('A', [{ id: 'n' }])
  assert.throws(() => s.count('A'), /node "n" exists/)
  s.addNodes('A', [{ id: 'm' }])
  s.commit()
  assert.equal(s.openTasks(), 0)
  assert.deepEqual(s.homs(), [], 'the hom went with the error')
  assert.deepEqual(ids(s.nodes('A')), ['m', 'n'])
  done()
})

test('a task that changes nothing makes no version, and so undo does not use it up', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  s.begin('outer')
  assert.throws(() => s.task('inner', () => { s.addNodes('G', [{ id: 'x' }]); throw new Error('stop') }), /stop/)
  s.commit()
  s.task('empty remove', () => s.removeNodes('G', []))
  s.begin('failed write'); s.removeNodes('G', ['zz']); assert.throws(() => s.count('G')); s.commit()
  assert.deepEqual(names(s.history()), ['g'])
  assert.equal(s.undo(), 'g')
  done()
})

test('two large writes of one kind in one task are merged without a stack overflow', () => {
  const { s, done } = fresh()
  const batch = (from, n) => Array.from({ length: n }, (_, i) => ({ id: `n${from + i}` }))
  s.task('big', () => { s.addGraph('G'); s.addNodes('G', batch(0, 150000)); s.addNodes('G', batch(150000, 150000)) })
  assert.equal(s.count('G').nodes, 300000)
  done()
})

test('a version that is not an integer is refused with a clear error', () => {
  const { s, done } = fresh()
  sample(s)
  for (const version of ['abc', 1.5, '1 OR 1'])
    for (const read of [() => s.nodes('G', { version }), () => s.edges('G', { version }), () => s.count('G', { version })])
      assert.throws(read, /a version must be an integer/)
  assert.deepEqual(s.count('G', { version: 0 }), { nodes: 0, edges: 0 })
  done()
})

test('a task lists only the graphs whose rows it changed, so undo(graph) never takes back a task that did not change it', () => {
  const { s, done } = fresh()
  s.task('make', () => { s.addGraph('G'); s.addGraph('H'); s.addNodes('G', [{ id: 'g' }]) })
  s.task('h only', () => { s.addNodes('H', [{ id: 'h' }]); s.removeNodes('G', []) })
  s.begin('caught')
  s.addNodes('H', [{ id: 'r' }]); s.count('H')
  s.removeNodes('G', ['missing'])
  assert.throws(() => s.count('G'))
  s.commit()
  assert.deepEqual(names(s.history('G')), ['make'])
  assert.throws(() => s.undo('G'), /cannot undo "make": the later task "caught" changed H/)
  done()
})

test('a write that gives a row the value that it has makes no version', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => { s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]) })
  const w = s.task('layout', () => { const id = s.makeView('G'); s.nameView('G', 'main', id); return id })
  s.task('same props', () => { s.setNodeProps('G', [['a', { name: 'Ann' }]]); s.setNodeProps('G', [['b', {}]]) })
  s.task('same name', () => s.nameView('G', 'main', w))
  s.task('same map', () => s.mapNodes('typing', [['a', 'N']]))
  assert.deepEqual(names(s.history()), ['sample', 'type G', 'layout'])
  s.task('one new', () => { s.nameView('G', 'main', w); s.nameView('G', 'other', w) })
  assert.deepEqual(names(s.history()).at(-1), 'one new')
  assert.deepEqual(s.names('G'), [{ name: 'main', view: w }, { name: 'other', view: w }])
  done()
})

test('history({hom}) lists the tasks that wrote a hom', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => { s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N']]) })
  s.task('more map', () => s.mapNodes('typing', [['b', 'N']]))
  assert.deepEqual(names(s.history({ hom: 'typing' })), ['type G', 'more map'])
  assert.throws(() => s.history({ hom: 'a/b' }), /a hom id/)
  done()
})

test('a hom is checked on its pinned versions, not on the head', () => {
  const { s, done } = fresh()
  s.task('graphs', () => {
    s.addGraph('G'); s.addGraph('T')
    s.addNodes('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'u' }]); s.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }])
    s.addNodes('T', [{ id: 'N' }, { id: 'M' }]); s.addEdges('T', [{ id: 'r', src: 'N', tgt: 'N' }])
  })
  s.task('hom', () => { s.addHom('h', 'G', 'T'); s.mapNodes('h', [['a', 'N'], ['b', 'N'], ['c', 'N']]); s.mapEdges('h', [['e', 'r']]) })
  // After the pin: a mapped node of the domain is removed, a node is added, and the image edge moves.
  s.task('later', () => {
    s.removeNodes('G', ['c']); s.addNodes('G', [{ id: 'd' }])
    s.removeEdges('T', ['r']); s.count('T'); s.addEdges('T', [{ id: 'r', src: 'M', tgt: 'M' }])
  })
  // The old hom can still get a pair: its domain is the pinned version, where the mapped node c exists.
  s.task('more', () => s.mapNodes('h', [['u', 'N']]))
  assert.deepEqual(s.mapOf('h').nodes, [['a', 'N'], ['b', 'N'], ['c', 'N'], ['u', 'N']])
  // On the pinned versions, e maps to an r with the ends N -> N, and the domain has no d.
  assert.deepEqual(counts(s.checkHom('h')), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  done()
})

test('a nested rollback and a failed flush take back the scopes that their writes changed', () => {
  const { s, done } = fresh()
  s.task('make', () => { s.addGraph('G'); s.addGraph('H'); s.addNodes('G', [{ id: 'g' }]) })
  // The inner task runs its write (a read), then fails. The outer task changes nothing.
  s.begin('outer')
  try { s.task('inner', () => { s.addNodes('G', [{ id: 'x' }]); s.count('G'); throw new Error('stop') }) } catch {}
  s.commit()
  // One flush: the write to H changes rows, then the write to G fails. The error is caught.
  s.begin('batch')
  s.addNodes('H', [{ id: 'r' }]); s.removeNodes('G', ['missing'])
  assert.throws(() => s.count('G'), /missing/)
  s.commit()
  assert.deepEqual(names(s.history()), ['make'])
  assert.deepEqual(names(s.history('H')), ['make'])
  done()
})

test('history leaves out the open task', () => {
  const { s, done } = fresh()
  s.task('g', () => s.addGraph('G'))
  s.begin('open one'); s.addNodes('G', [{ id: 'a' }]); s.count('G')
  assert.deepEqual(names(s.history()), ['g'])
  s.rollback()
  done()
})

test('an id that is not a string gives the error of quiver, not of SQLite', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('h', () => s.addHom('h', 'G', 'T'))
  const bad = { id: 'G' }, graphId = /a graph id must be/, homId = /a hom id must be/
  for (const f of [() => s.nodes(bad), () => s.edges(bad), () => s.neighbors(bad, 'a'), () => s.count(bad), () => s.names(bad), () => s.viewOf(bad, 'main')]) assert.throws(f, graphId)
  assert.throws(() => s.neighbors('G', bad), /a node id must be/)
  for (const f of [() => s.mapOf(bad), () => s.checkHom(bad)]) assert.throws(f, homId)
  for (const op of ['addNodes', 'addEdges', 'removeNodes', 'removeEdges', 'setNodeProps', 'setEdgeProps', 'makeView']) {
    assert.throws(() => s.task('x', () => s[op](bad, [])), graphId, op)
  }
  done()
})

test('a read checks its id before it runs the kept writes', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('h', () => s.addHom('h', 'G', 'T'))
  s.begin('open')
  s.addEdges('G', [{ id: 'e9', src: 'a', tgt: 'missing' }])
  for (const f of [() => s.nodes({}), () => s.count({}), () => s.names({})]) assert.throws(f, /a graph id must be/)
  for (const f of [() => s.mapOf({}), () => s.checkHom({})]) assert.throws(f, /a hom id must be/)
  assert.throws(() => s.neighbors('G', {}), /a node id must be/)
  assert.throws(() => s.count('G'), /missing/, 'the kept write runs at the next good read')
  s.rollback()
  done()
})

// #229: an agent reads the items of a selection. The selection comes from a view, which is pinned to a version, and it
// can hold an id that a later version removed.
test('a read with ids gives the rows that have one of the ids, in the order of the store', () => {
  const { s, done } = fresh()
  sample(s)
  assert.deepEqual(s.nodes('G', { ids: ['b', 'a'] }), [{ id: 'a', labels: ['Person'], props: { name: 'Ann' } }, { id: 'b', labels: [], props: {} }], 'the rows have labels and props, in the order of the ids of the store')
  assert.deepEqual(ids(s.nodes('G', { ids: ['b', 'none', 'b'] })), ['b'], 'an id that the graph does not have gives no row, and an id twice gives one row')
  assert.deepEqual(s.nodes('G', { ids: [] }), [], 'no ids: no rows, not all the rows')
  assert.deepEqual(ids(s.edges('G', { ids: ['e3', 'e1', 'a'] })), ['e1', 'e3'], 'the same for edges: the id of a node is not the id of an edge')
  assert.deepEqual(ids(s.nodes('T', { ids: ['a', 'N'] })), ['N'], 'only the rows of the graph')
  // ids works together with label, where, limit and offset: each one must match.
  assert.deepEqual(ids(s.nodes('G', { ids: ['a', 'b'], label: 'Person' })), ['a'])
  assert.deepEqual(ids(s.nodes('G', { ids: ['a', 'b'], where: { name: 'Bob' } })), [])
  assert.deepEqual(ids(s.nodes('G', { ids: ['a', 'b'], where: { name: 'Ann' } })), ['a'])
  s.task('since', () => s.setEdgeProps('G', [['e1', { since: 2020 }], ['e3', { since: 2020 }]]))
  assert.deepEqual(ids(s.edges('G', { ids: ['e1', 'e2'], where: { since: 2020 } })), ['e1'])
  assert.deepEqual(ids(s.edges('G', { ids: ['e1', 'e2', 'e3'], label: 'knows' })), ['e1', 'e2'])
  assert.deepEqual(ids(s.edges('G', { ids: ['e1', 'e2', 'e3'], limit: 1, offset: 1 })), ['e2'], 'limit and offset count the rows that match')
  // With a version, the read gives the items as that version has them: a view shows a version that can be older.
  const before = s.history('G').at(-1).version
  s.task('change', () => { s.removeNodes('G', ['a']); s.setNodeProps('G', [['b', { name: 'Bea' }]]) })
  assert.deepEqual(s.nodes('G', { ids: ['a', 'b'] }), [{ id: 'b', labels: [], props: { name: 'Bea' } }], 'the newest version: the removed node gives no row')
  assert.deepEqual(s.nodes('G', { ids: ['a', 'b'], version: before }), [{ id: 'a', labels: ['Person'], props: { name: 'Ann' } }, { id: 'b', labels: [], props: {} }], 'the older version has both, with the props of that version')
  assert.deepEqual(ids(s.edges('G', { ids: ['e1', 'e3'] })), ['e3'], 'the edges of a removed node are removed')
  assert.deepEqual(ids(s.edges('G', { ids: ['e1', 'e3'], version: before })), ['e1', 'e3'])
  // Inside a task, the read sees the writes of the task, and an older version does not.
  s.task('in a task', () => {
    s.addNodes('G', [{ id: 'c' }]); s.setNodeProps('G', [['b', { name: 'Bo' }]])
    assert.deepEqual(s.nodes('G', { ids: ['b', 'c'] }), [{ id: 'b', labels: [], props: { name: 'Bo' } }, { id: 'c', labels: [], props: {} }])
    assert.deepEqual(s.nodes('G', { ids: ['b', 'c'], version: before }), [{ id: 'b', labels: [], props: {} }])
  })
  // An id is any string: it goes to SQLite as JSON, and each one matches only the same string.
  const odd = ['a"b', "a'b", 'a\\b', 'a\nb', 'a\u0000b', '1', '1.0', 'null', '["a"]', '節點', '😀']
  s.task('odd', () => s.addNodes('G', odd.map(id => ({ id }))))
  for (const id of odd) assert.deepEqual(ids(s.nodes('G', { ids: [id] })), [id], JSON.stringify(id))
  assert.deepEqual(ids(s.nodes('G', { ids: odd })).sort(), [...odd].sort())
  for (const [k, bad] of Object.entries({ string: 'a', object: { a: 1 }, number: [1], nested: [['a']], null: [null] }))
    assert.throws(() => s.nodes('G', { ids: bad }), /^Error: ids must be a list of strings$/, k)
  done()
})

test('an option of a read with the wrong type gives the error of quiver, not of SQLite', () => {
  const { s, done } = fresh()
  sample(s)
  const calls = {
    label: () => s.nodes('G', { label: {} }), edgeLabel: () => s.edges('G', { label: [1] }),
    where: () => s.nodes('G', { where: { k: {} } }),
    limit: () => s.nodes('G', { limit: 'x' }), fraction: () => s.nodes('G', { limit: 1.5 }),
    offset: () => s.neighbors('G', 'a', { offset: {} }),
  }
  for (const [k, f] of Object.entries(calls)) assert.throws(f, /must be/, k)
  assert.deepEqual(ids(s.nodes('G', { label: 'Person', where: { name: 'Ann' }, limit: 5, offset: 0 })), ['a'])
  s.task('flags', () => s.setNodeProps('G', [['a', { ok: true }]]))
  assert.deepEqual(ids(s.nodes('G', { where: { ok: true } })), ['a'], 'a boolean matches')
  assert.deepEqual(ids(s.nodes('G', { where: { gone: null } })), [], 'null is legal, and it matches nothing, as in SQL')
  assert.throws(() => s.nodes('G', { limit: -1 }), /limit must be an integer of 0 or more: -1/, 'a negative limit is refused: SQLite reads it as no limit')
  assert.throws(() => s.nodes('G', { offset: -1 }), /offset must be an integer of 0 or more: -1/)
  assert.deepEqual(s.nodes('G', { limit: 0 }), [], 'a limit of 0 is legal')
  done()
})

// 0.4 kept a prop with the value null. 0.5 has no null in the eDSL (CLAUDE.md), so the first open removes them.
test('the first open of 0.5 removes the null props of 0.4 at the head, once, in a base commit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-nulls-'))
  const file = path.join(dir, 'quiver.db')
  const s = openStore(file)
  s.task('g', () => {
    s.addGraph('G'); s.addGraph('H')
    s.addNodes('G', [{ id: 'a', props: { k: null, n: 1 } }, { id: 'b', props: { n: 2 } }])
    s.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b', label: 'L', props: { w: null } }])
    s.addNodes('H', [{ id: 'x', props: { m: [1, null] } }, { id: 'y', props: [1, null] }])
  })
  s.close()
  // 0.4 checked no shape of props: a list, or the JSON text null, is not an object of keys, so it stays.
  const raw = new DatabaseSync(file)
  raw.prepare(`INSERT INTO node (graph, id, labels, props, v0) VALUES ('H', 'z', '[]', 'null', 1)`).run()
  raw.close()
  const t = openStore(file)
  assert.deepEqual(t.nodes('G').map(n => n.props), [{ n: 1 }, { n: 2 }])
  assert.deepEqual(t.edges('G').map(e => [e.label, e.props]), [['L', {}]])
  assert.deepEqual(t.nodes('H').map(n => n.props), [{ m: [1, null] }, [1, null], null], 'a null inside a value or in props that are not an object is not a key: it stays')
  assert.deepEqual(t.history('G').map(c => c.name), ['g', 'remove the null props of 0.4'])
  assert.deepEqual(t.history('H').map(c => c.name), ['g'], 'H had no null key')
  assert.deepEqual(t.nodes('G', { version: 1 })[0].props, { k: null, n: 1 }, 'an older version keeps its rows')
  assert.equal(t.undo('G'), null, 'an undo does not take back the migration')
  t.close()
  const u = openStore(file)
  assert.equal(u.history('G').length, 2, 'a second open does not migrate again')
  u.close()
  // A session of 0.4 that still runs writes a null prop after the migration: the next open of 0.5 removes it.
  const old = new DatabaseSync(file)
  const seq = Number(old.prepare("INSERT INTO commits (name, owner, scopes) VALUES ('old', 'local', '[\"G\"]')").run().lastInsertRowid)
  old.prepare("UPDATE node SET v1 = ? WHERE graph = 'G' AND id = 'b' AND v1 IS NULL").run(seq)
  old.prepare(`INSERT INTO node (graph, id, labels, props, v0) VALUES ('G', 'b', '[]', '{"n":2,"z":null}', ?)`).run(seq)
  old.close()
  // The read connection of the pages does not migrate: it must not write, nor wait for the write lock.
  const r = openStore(file, { id: 'reader', pid: process.pid }, { migrate: false })
  assert.deepEqual(r.history('G').map(c => c.name), ['g', 'remove the null props of 0.4', 'old'])
  r.close()
  const w = openStore(file)
  assert.deepEqual(w.nodes('G').map(n => n.props), [{ n: 1 }, { n: 2 }])
  assert.deepEqual(w.history('G').map(c => c.name), ['g', 'remove the null props of 0.4', 'old', 'remove the null props of 0.4'])
  w.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a where value matches a prop of the same JSON type only: true is not 1, and "1" is not 1', () => {
  const { s, done } = fresh()
  s.task('g', () => {
    s.addGraph('W')
    s.addNodes('W', [['a', 1], ['b', true], ['c', '1'], ['d', 0], ['e', false], ['f', 1.5], ['g', 'true']].map(([id, k]) => ({ id, props: { k } })))
  })
  const match = k => ids(s.nodes('W', { where: { k } }))
  assert.deepEqual([match(true), match(1), match('1'), match(false), match(0), match(1.5), match('true')], [['b'], ['a'], ['c'], ['e'], ['d'], ['f'], ['g']])
  done()
})

test('an open that fails closes its connection', { skip: !fs.existsSync('/proc/self/fd') }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-bad-'))
  const file = path.join(dir, 'quiver.db')
  fs.writeFileSync(file, 'not a store, '.repeat(100))
  const fds = () => fs.readdirSync('/proc/self/fd').length
  const before = fds()
  for (let i = 0; i < 5; i++) assert.throws(() => openStore(file), /not a database/)
  assert.equal(fds(), before, 'each failed open closed its file')
  fs.rmSync(dir, { recursive: true, force: true })
})

// U: p - q (undirected, u), p -> q and q -> p (directed, d1 and d2), q - q (an undirected loop, l).
function sorts(s) {
  s.task('sorts', () => {
    s.addGraph('U')
    s.addNodes('U', [{ id: 'p' }, { id: 'q' }])
    s.addEdges('U', [{ id: 'u', ends: ['p', 'q'], label: 'cooperates' }, { id: 'd1', src: 'p', tgt: 'q' }, { id: 'd2', src: 'q', tgt: 'p' }, { id: 'l', ends: ['q', 'q'] }])
  })
}

test('an undirected edge is one row: a read gives its two ends, and a count counts it once', () => {
  const { s, done } = fresh()
  sorts(s)
  assert.equal(s.count('U').edges, 4, 'an undirected relation and two opposite directed facts are three rows, and the loop is one')
  assert.deepEqual(s.edges('U'), [
    { id: 'd1', src: 'p', tgt: 'q', label: null, props: {} },
    { id: 'd2', src: 'q', tgt: 'p', label: null, props: {} },
    { id: 'l', ends: ['q', 'q'], label: null, props: {} },
    { id: 'u', ends: ['p', 'q'], label: 'cooperates', props: {} },
  ])
  assert.deepEqual(s.edges('U', { label: 'cooperates' }).map(e => e.ends), [['p', 'q']])
  assert.deepEqual(ids(s.neighbors('U', 'p')), ['d1', 'd2', 'u'], 'an undirected edge is a neighbor from its first end')
  assert.deepEqual(ids(s.neighbors('U', 'q')), ['d1', 'd2', 'l', 'u'], 'and from its second end; an undirected loop comes once')
  const v = s.task('view', () => s.makeView('U'))
  assert.deepEqual(s.drawView(v).edges.map(e => [e[2], e[4]]), [['d1', 'directed'], ['d2', 'directed'], ['l', 'undirected'], ['u', 'undirected']])
  assert.deepEqual(s.edgesAmong('U', ['p', 'q']).length, 4)
  done()
})

test('an undirected edge needs its two ends in its graph, and the ends are node ids', () => {
  const { s, done } = fresh()
  sorts(s)
  assert.throws(() => s.task('bad', () => s.addEdges('U', [{ id: 'x', ends: ['p', 'zz'] }])), /no node "zz" in graph U/)
  assert.throws(() => s.task('bad', () => s.addEdges('U', [{ id: 'x', ends: ['p'] }])), /an end must be a string/)
  assert.throws(() => s.task('bad', () => s.addEdges('U', [{ id: 'x', ends: [3, 'p'] }])), /an end must be a string/)
  assert.equal(s.count('U').edges, 4)
  done()
})

test('the sort stays with the edge: a patch, a removal of a node and an undo keep it', () => {
  const { s, done } = fresh()
  sorts(s)
  s.task('patch', () => s.setEdgeProps('U', [['u', { w: 1 }], ['d1', { w: 2 }]]))
  assert.deepEqual(s.edges('U').filter(e => e.props.w).map(e => [e.id, e.ends ?? [e.src, e.tgt], 'ends' in e]), [['d1', ['p', 'q'], false], ['u', ['p', 'q'], true]])
  s.task('remove', () => s.removeNodes('U', ['p']))
  assert.deepEqual(ids(s.edges('U')), ['l'], 'a node goes with its undirected edges, from either end')
  s.undo('U')
  assert.deepEqual(s.edges('U').map(e => [e.id, 'ends' in e]), [['d1', false], ['d2', false], ['l', true], ['u', true]], 'the undo gives each edge back with its sort')
  s.undo('U')
  assert.deepEqual(s.edges('U').find(e => e.id === 'u'), { id: 'u', ends: ['p', 'q'], label: 'cooperates', props: {} })
  done()
})

test('a hom keeps the sort: an undirected edge matches its image in either order, and a directed edge in one', () => {
  const { s, done } = fresh()
  sorts(s)
  // K: the kinds. x - y (undirected, U), x -> y (directed, D), y - y (an undirected loop, L).
  s.task('kinds', () => {
    s.addGraph('K'); s.addNodes('K', [{ id: 'x' }, { id: 'y' }])
    s.addEdges('K', [{ id: 'U', ends: ['x', 'y'] }, { id: 'D', src: 'x', tgt: 'y' }, { id: 'L', ends: ['y', 'y'] }])
  })
  const hom = (id, nodes, edges) => s.task(id, () => { s.addHom(id, 'U', 'K'); s.mapNodes(id, nodes); s.mapEdges(id, edges) })
  const refused = /do not go to an edge of their sort between the images of their ends/
  hom('same', [['p', 'x'], ['q', 'y']], [['u', 'U'], ['d1', 'D'], ['l', 'L']])
  assert.deepEqual(counts(s.checkHom('same')), { unmappedNodes: 0, unmappedEdges: 1, broken: [] })
  // The other order: u is p - q, and its image is x - y with q on x and p on y.
  hom('swap', [['p', 'y'], ['q', 'x']], [['u', 'U'], ['d2', 'D']])
  assert.deepEqual(s.checkHom('swap').broken, [])
  assert.throws(() => hom('directedSwap', [['p', 'y'], ['q', 'x']], [['d1', 'D']]), refused, 'a directed edge does not match its image in the other order')
  assert.throws(() => hom('toDirected', [['p', 'x'], ['q', 'y']], [['u', 'D']]), refused, 'an undirected edge has no directed kind')
  assert.throws(() => hom('toUndirected', [['p', 'x'], ['q', 'y']], [['d1', 'U']]), refused, 'a directed edge has no undirected kind')
  assert.throws(() => hom('half', [['p', 'x']], [['u', 'U']]), refused, 'an end of an undirected edge with no image')
  assert.throws(() => hom('halfSwap', [['q', 'x']], [['u', 'U']]), refused, 'the same in the other order: a missing row passes no order')
  assert.throws(() => hom('oneEnd', [['p', 'x'], ['q', 'x']], [['u', 'U']]), refused, 'two ends on one node do not give x - y')
  assert.deepEqual(ids(s.homs()), ['same', 'swap'])
  // A quotient: the two nodes go to y, so the undirected edge goes to the undirected loop.
  hom('quotient', [['p', 'y'], ['q', 'y']], [['u', 'L'], ['l', 'L']])
  assert.deepEqual(s.checkHom('quotient').broken, [])
  done()
})

test('a node with only one coordinate has no position in the data of a view (a store that another program wrote)', () => {
  const { s, file, done } = fresh()
  let v = 0
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }, { id: 'b' }]); v = s.makeView('G', { positions: [['a', 1, 2], ['b', 3, 4]] }) })
  assert.deepEqual(s.drawView(v).positions, [[0, 1, 2], [1, 3, 4]])
  const raw = new DatabaseSync(file)
  raw.exec("UPDATE view_node SET y = NULL WHERE id = 'a'; UPDATE view_node SET x = NULL WHERE id = 'b'")
  raw.close()
  assert.deepEqual(s.drawView(v).positions, [], 'the page puts both nodes on the spiral, as it did for a row with a null coordinate')
  done()
})

test('checkHom lists a mapped edge whose image has another sort (a store that another program wrote)', () => {
  const { s, file, done } = fresh()
  sorts(s)
  s.task('hom', () => { s.addHom('id', 'U', 'U'); s.mapNodes('id', [['p', 'p'], ['q', 'q']]); s.mapEdges('id', [['u', 'u'], ['d1', 'd1']]) })
  assert.deepEqual(s.checkHom('id').broken, [])
  const raw = new DatabaseSync(file)
  raw.exec("UPDATE edge SET sort = 'directed' WHERE id = 'u'; UPDATE hom_edge SET to_id = 'd1' WHERE from_id = 'u'")
  raw.exec("UPDATE edge SET sort = 'undirected' WHERE id = 'u'")
  raw.close()
  assert.deepEqual(s.checkHom('id').broken, ['u'], 'u is undirected and d1 is directed, between the same two nodes')
  done()
})

test('a store of 0.11 gets the sort column at its open: each edge that it has is directed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-011-'))
  const file = path.join(dir, 'quiver.db')
  const s0 = openStore(file)
  s0.task('g', () => { s0.addGraph('G'); s0.addNodes('G', [{ id: 'a' }, { id: 'b' }]); s0.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }]) })
  s0.close()
  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE edge DROP COLUMN sort')
  assert.deepEqual(raw.prepare("SELECT name FROM pragma_table_info('edge') WHERE name = 'sort'").all(), [])
  raw.close()
  const s = openStore(file)
  assert.deepEqual(s.edges('G'), [{ id: 'e', src: 'a', tgt: 'b', label: null, props: {} }])
  s.task('more', () => s.addEdges('G', [{ id: 'f', ends: ['a', 'b'] }]))
  assert.deepEqual(s.edges('G').map(e => [e.id, 'ends' in e]), [['e', false], ['f', true]])
  s.close()
  const again = openStore(file)
  assert.equal(again.count('G').edges, 2, 'a second open adds no column')
  again.close()
  const check = new DatabaseSync(file)
  assert.throws(() => check.exec("UPDATE edge SET sort = 'both' WHERE id = 'e'"), /CHECK constraint failed/, 'the column of an older store has the check too')
  check.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

// The store runs no ANALYZE, so SQLite gives each statement the same plan on this small graph as on a large one
// (#196). The plans of these calls keep three rules:
// - A read of a whole graph or hom is an outer loop only. In a correlated subquery, or as an inner loop of a join,
//   it runs once for each outer row, and a hom commit on a large graph takes many seconds.
// - g.neighbors and each statement that reads the ids in temp.ids read no whole graph or hom: their work follows
//   their arguments.
// - A statement that reads only the head finds a row by id through a head index: node_id and edge_id also hold
//   each older version of the id.
// A SCAN of json_each reads the JSON of one row, not a table. The capture starts after the open, because the
// checks of an open read whole tables once.
test('the plans read a whole graph only as an outer loop, a list by its ids, and a head row with no history', () => {
  const sql = new Set(), neighbors = new Set()
  let into = sql
  /** @type {import('node:sqlite').DatabaseSync | undefined} */
  let db
  const { s, done } = fresh()
  const prepare = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (text) { db = this; into.add(text); return prepare.call(this, text) }
  try {
    sample(s)
    s.task('quotient', () => {
      s.addGraph('Q'); s.addNodes('Q', [{ id: 'x' }]); s.addEdges('Q', [{ id: 'l', src: 'x', tgt: 'x' }])
      s.addHom('h', 'G', 'Q'); s.mapNodes('h', [['a', 'x'], ['b', 'x']]); s.mapEdges('h', [['e1', 'l'], ['e2', 'l'], ['e3', 'l']])
    })
    s.checkHom('h')
    const w = s.task('view', () => s.makeView('G', { ids: ['a', 'b'] }))
    s.task('name', () => s.nameView('G', 'main', w))
    s.task('move', () => s.nameView('G', 'main', s.makeView('G', { ids: ['a'], parent: w })))
    s.undo('G')
    s.newestDescendant(w)
    s.logSince(0)
    s.viewProblems(w)
    s.edgesAmong('G', ['a', 'b'])
    s.present('G', ['a', 'b'])
    s.nodes('G', { label: 'Person' })
    s.task('edit', () => {
      s.setNodeProps('G', [['a', { n: 1 }]]); s.setEdgeProps('G', [['e1', { n: 1 }]]); s.mapNodes('h', [['b', 'x']])
      s.removeEdges('G', ['e2']); s.removeNodes('G', ['b'])
    })
    into = neighbors
    s.neighbors('G', 'a')
    // The reads of a selection and of the details of the page: each runs for a click.
    s.inView(w, { nodes: ['a'], edges: ['e1'] })
    s.nodeAt(w, 'a')
    s.edgeAt(w, 'e1')
    // The reads by ids, at the head and at a version: each runs for a call of an agent, with up to 10000 ids.
    for (const o of [{}, { version: 1 }, { label: 'knows' }, { where: { n: 1 } }]) { s.nodes('G', { ids: ['a'], ...o }); s.edges('G', { ids: ['e1'], ...o }) }
  } finally { DatabaseSync.prototype.prepare = prepare }
  assert.ok(db)
  assert.ok(neighbors.size > 0)
  const search = /^SEARCH \S+ (EXISTS )?USING (COVERING )?INDEX (node|edge|pos|hom_node|hom_edge)_\w+ \((graph|hom)=\?( AND (v0<|v1=)\?)?\)$/
  const history = /INDEX (node|edge)_id \(graph=\? AND id=\?( AND v0<\?)?\)/
  const loop = /^(SCAN|SEARCH) /
  /** @param {string} text */
  const plan = text => {
    const steps = (db?.prepare('EXPLAIN QUERY PLAN ' + text).all() ?? []).map(r => ({ id: Number(r.id), parent: Number(r.parent), detail: String(r.detail) }))
    // A scan of the list itself is the work that the list asks for.
    const list = new Set([...text.matchAll(/temp\.ids (\w+)/g)].map(m => m[1]))
    /** @param {string} d */
    const whole = d => search.test(d) || (/^SCAN /.test(d) && !/ VIRTUAL TABLE/.test(d) && !list.has(d.split(' ')[1]))
    /** @param {{ id: number, parent: number, detail: string }} r @returns {boolean} */
    const inLoop = r => /^CORRELATED /.test(r.detail)
      || (loop.test(r.detail) && steps.some(o => o.parent === r.parent && o.id < r.id && loop.test(o.detail)))
      || steps.some(p => p.id === r.parent && inLoop(p))
    return steps.map(r => ({ detail: r.detail, whole: whole(r.detail), inLoop: inLoop(r) }))
  }
  // checkHom counts the domain through node_v and edge_v as its outer loop: if no SEARCH row matches, the plan
  // text of SQLite changed, and the pattern finds nothing.
  let matched = 0
  const found = []
  for (const text of [...sql, ...neighbors]) {
    if (!/^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)/i.test(text)) continue
    const steps = plan(text)
    matched += steps.filter(r => r.whole && r.detail.startsWith('SEARCH ')).length
    const perCall = neighbors.has(text) || /temp\.ids/.test(text)
    const headOnly = /\bv1 IS NULL\b/.test(text) && !/v1 IS NULL OR|v1 > /.test(text)
    const bad = steps.filter(r => (r.whole && (perCall || r.inLoop)) || (headOnly && history.test(r.detail))).map(r => r.detail)
    if (bad.length) found.push(`${text.replace(/\s+/g, ' ').slice(0, 80)}: ${bad.join(', ')}`)
  }
  done()
  assert.ok(matched > 0, 'no plan row matches the pattern of a whole-graph read')
  assert.deepEqual(found, [])
})
