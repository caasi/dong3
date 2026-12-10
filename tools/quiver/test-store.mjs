#!/usr/bin/env node
// Checks the SQLite store of quiver (plugins/quiver/server/store.mjs). The rules come from the Alloy
// model tools/quiver/alloy/store.als: the schema keeps each map inside its two graphs, and the code
// checks preservation on the mapped part when the outermost task commits. A map can be partial.
// Usage: node tools/quiver/test-store.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))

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
  assert.deepEqual(s.checkHom('typing'), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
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
  assert.deepEqual(s.checkHom('h'), { unmappedNodes: 1, unmappedEdges: 2, broken: [] })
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
  assert.deepEqual(s.history().slice(-1), ['outer'])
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

test('remove nodes takes their edges and their map rows, and undo brings all back', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]); s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  s.task('remove a', () => s.removeNodes('G', ['a']))
  assert.deepEqual(ids(s.nodes('G')), ['b'])
  assert.deepEqual(ids(s.edges('G')), ['e3'])
  assert.deepEqual(s.checkHom('typing'), { unmappedNodes: 0, unmappedEdges: 0, broken: [] })
  s.undo()
  assert.deepEqual(s.nodes('G')[0], { id: 'a', labels: ['Person'], props: { name: 'Ann' } })
  assert.deepEqual(ids(s.edges('G')), ['e1', 'e2', 'e3'])
  assert.deepEqual(s.mapOf('typing').nodes.length, 2)
  assert.deepEqual(s.mapOf('typing').edges.length, 3)
  done()
})

test('a node of a codomain that a map uses can be removed, and the check stays clean', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('type G', () => {
    s.addHom('typing', 'G', 'T'); s.mapNodes('typing', [['a', 'N'], ['b', 'N']]); s.mapEdges('typing', [['e1', 'r'], ['e2', 'r'], ['e3', 'r']])
  })
  s.task('remove N', () => s.removeNodes('T', ['N']))
  assert.deepEqual(s.checkHom('typing'), { unmappedNodes: 2, unmappedEdges: 3, broken: [] })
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
  assert.equal(s2.undo(), 'sample')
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

test('undo takes back the last task of this session only, and not over a later task of another session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-store-')), file = path.join(dir, 'quiver.db')
  const a = openStore(file, { id: 'A', pid: process.pid })
  a.task('a1', () => { a.addGraph('G'); a.addGraph('K') })
  a.close()
  const b = openStore(file, { id: 'B', pid: process.pid })
  b.task('b1', () => b.addNodes('G', [{ id: 'n' }]))
  assert.equal(b.undo(), 'b1')
  b.task('b2', () => b.addNodes('G', [{ id: 'n' }]))
  b.close()
  const a2 = openStore(file, { id: 'A', pid: process.pid })
  assert.throws(() => a2.undo(), /b2/)
  a2.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('positions are rows of the layout, and undo restores them', () => {
  const { s, done } = fresh()
  sample(s)
  s.task('layout', () => s.setPositions('G', [['a', 1, 2], ['b', 3, 4]]))
  assert.deepEqual(s.positions('G'), [['a', 1, 2], ['b', 3, 4]])
  s.undo()
  assert.deepEqual(s.positions('G'), [['a', null, null], ['b', null, null]])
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

test('a position for a node that does not exist is refused, so undo stays possible', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  assert.throws(() => s.task('pos', () => s.setPositions('G', [['zz', 1, 2]])), /no node "zz" in graph G/)
  assert.equal(s.undo(), 'g')
  done()
})

test('a removal that deletes map rows claims their hom: the hom of another live session blocks it', () => {
  const { a, b, done } = two()
  b.task('Y', () => { b.addGraph('Y'); b.addNodes('Y', [{ id: 'y' }, { id: 'z' }]) })
  a.task('X', () => { a.addGraph('X'); a.addNodes('X', [{ id: 'x' }]); a.addHom('h', 'X', 'Y'); a.mapNodes('h', [['x', 'y']]) })
  assert.throws(() => b.task('rm', () => b.removeNodes('Y', ['y'])), /hom:h is written by another session/)
  assert.deepEqual(a.mapOf('h').nodes, [['x', 'y']])
  b.task('rm z', () => b.removeNodes('Y', ['z']))
  done()
})

test('labels must be a list of strings', () => {
  const { s, done } = fresh()
  s.task('g', () => s.addGraph('G'))
  assert.throws(() => s.task('n', () => s.addNodes('G', [{ id: 'b', labels: 'Person' }])), /labels of node "b" must be a list of strings/)
  assert.throws(() => s.task('n', () => s.addNodes('G', [{ id: 'b', labels: [1] }])), /labels of node "b" must be a list of strings/)
  done()
})

test('a position must be two finite numbers', () => {
  const { s, done } = fresh()
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'n' }]) })
  for (const bad of [[NaN, 1], [1, undefined], ['1', 2]]) {
    assert.throws(() => s.task('pos', () => s.setPositions('G', [['n', ...bad]])), /position of node "n" must be two finite numbers/)
  }
  done()
})

test('an undo and a new task between two reads of the log still show a new row', () => {
  const { s, done } = fresh()
  s.task('a', () => s.addGraph('G'))
  s.task('b', () => s.addNodes('G', [{ id: 'n' }]))
  const before = s.logSince(Infinity)
  s.undo()
  s.task('c', () => s.addNodes('G', [{ id: 'm' }]))
  const after = s.logSince(before.seq)
  assert.equal(after.rows.length, 1, 'the row of task c has a seq that the log did not use before')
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
