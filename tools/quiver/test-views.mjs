#!/usr/bin/env node
// Checks the views of the quiver store (plugins/quiver/server/store.mjs). The rules come from the Alloy
// model tools/quiver/alloy/views.als: a view is an immutable list of nodes with positions, pinned to a
// version of its graph; a view name moves like a git branch, and each move is a commit.
// Usage: node tools/quiver/test-views.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
const { DatabaseSync } = await import('node:sqlite')

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-views-'))
  const file = path.join(dir, 'quiver.db')
  const s = openStore(file)
  return { s, dir, file, done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
// G: a -> b -> c.
function sample(s) {
  s.task('sample', () => {
    s.addGraph('G'); s.addGraph('H')
    s.addNodes('G', [{ id: 'a', labels: ['P'] }, { id: 'b' }, { id: 'c' }])
    s.addEdges('G', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'bc', src: 'b', tgt: 'c' }])
    s.addNodes('H', [{ id: 'x' }])
  })
}
const names = h => h.map(c => c.name)

test('a view is a list of nodes with positions, and it shows the edges between its nodes', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.task('view', () => s.makeView('G', { ids: ['a', 'b'], positions: [['a', 1, 2]] }))
  assert.equal(typeof v, 'number')
  assert.deepEqual(s.viewNodes(v), [['a', 1, 2], ['b', null, null]])
  const d = s.drawView(v)
  assert.deepEqual(d.nodes, [['a', []], ['b', []]])
  assert.deepEqual(d.positions, [[0, 1, 2]], 'a node with no position has no row')
  assert.deepEqual(d.nodeLabels, [['P', [0]]], 'a node with no label is in no group')
  assert.deepEqual(d.edges, [[0, 1, 'ab', [], 'directed']], 'only the edge whose two ends are in the view')
  assert.deepEqual(d.edgeLabels, [], 'an edge with no label is in no group')
  assert.doesNotMatch(JSON.stringify(d), /null/, 'the data of the page holds no null')
  assert.equal(s.view(v).graph, 'G')
  assert.equal(s.view(v).nodes, 2)
  done()
})

test('a view with no ids has every node of its version', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.task('all', () => s.makeView('G'))
  assert.deepEqual(s.viewNodes(v).map(r => r[0]), ['a', 'b', 'c'])
  done()
})

test('a view stays the same after later writes to its graph', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.task('view', () => s.makeView('G', { ids: ['a', 'b'] }))
  s.task('change', () => { s.removeNodes('G', ['b']); s.addNodes('G', [{ id: 'd' }]) })
  assert.deepEqual(s.viewNodes(v).map(r => r[0]), ['a', 'b'])
  assert.deepEqual(s.drawView(v).edges, [[0, 1, 'ab', [], 'directed']], 'the edge a -> b of its version')
  done()
})

test('the ids of a view are nodes of its version', () => {
  const { s, done } = fresh()
  sample(s)
  assert.throws(() => s.task('bad', () => s.makeView('G', { ids: ['a', 'zz'] })), /no node "zz" in graph G/)
  assert.throws(() => s.task('bad', () => s.makeView('G', { ids: ['a'], positions: [['c', 1, 1]] })), /position of node "c", which is not in the view/)
  for (const bad of [[NaN, 1], [1, undefined], ['1', 2]]) {
    assert.throws(() => s.task('bad', () => s.makeView('G', { ids: ['a'], positions: [['a', ...bad]] })), /position of node "a" must be two finite numbers/)
  }
  assert.throws(() => s.task('bad', () => s.makeView('G', { ids: 'ab' })), /ids must be a list of node ids/)
  for (const bad of [[1], 'a', { a: 1 }]) assert.throws(() => s.task('bad', () => s.makeView('G', { positions: bad })), /positions must be a list of \[id, x, y\]/)
  // A view made after a write is pinned to the version of its task. A later write of the same task removes a
  // node of the view: the commit finds it, and the task rolls back.
  assert.throws(() => s.task('later', () => { s.addNodes('G', [{ id: 'd' }]); s.makeView('G', { ids: ['a', 'b'] }); s.removeNodes('G', ['b']) }), /view .* has nodes that its version does not have: "b"/)
  // A view made before the first write is pinned to the version before the task, which has b.
  const w = s.task('before', () => { const id = s.makeView('G', { ids: ['a', 'b'] }); s.removeNodes('G', ['b']); return id })
  assert.deepEqual(s.drawView(w).edges, [[0, 1, 'ab', [], 'directed']])
  s.undo()
  assert.deepEqual(s.nodes('G').map(n => n.id), ['a', 'b', 'c'], 'the task rolled back')
  done()
})

test('an edge look does not outlive its edge: a later write of the task that removes the edge fails', () => {
  const { s, done } = fresh()
  sample(s)
  const looked = () => s.makeView('G', { ids: ['a', 'b', 'c'], edges: [['ab', [['width', 2]]], ['bc', [['title', 'x']]]] })
  assert.throws(() => s.task('later', () => { s.addNodes('G', [{ id: 'd' }]); looked(); s.removeEdges('G', ['ab']) }), /view \d+ has looks of edges that its version does not have: "ab"/)
  assert.deepEqual(s.edges('G').map(e => e.id), ['ab', 'bc'], 'the task rolled back')
  // A view made before the first write is pinned to the version before the task, which has the edge.
  const w = s.task('before', () => { const id = looked(); s.removeEdges('G', ['ab']); return id })
  assert.deepEqual(s.drawView(w).edges.map(e => e[2]), ['ab', 'bc'])
  done()
})

test('an edge look needs its edge with both ends in the view: a replacement of the edge in the task is checked again', () => {
  const { s, done } = fresh()
  const replaced = (src, tgt) => s.task('replace', () => {
    s.addGraph('G')
    s.addNodes('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    s.addEdges('G', [{ id: 'ab', src: 'a', tgt: 'b' }])
    const w = s.makeView('G', { ids: ['a', 'b'], edges: [['ab', [['width', 2]]]] })
    s.removeEdges('G', ['ab'])
    s.addEdges('G', [{ id: 'ab', src, tgt }])
    return w
  })
  assert.throws(() => replaced('a', 'c'), /view \d+ has looks of edges with an end outside the view: "ab"/)
  assert.deepEqual(s.graphs(), [], 'the task rolled back')
  const w = replaced('b', 'a')
  assert.deepEqual(s.viewEdgeLooks(w), [['ab', [['width', 2]]]], 'both ends are in the view, so the look stays')
  assert.deepEqual(s.drawView(w).edges.map(e => e[2]), ['ab'])
  done()
})

test('a read of a view that does not match its graph gives what it can, with warnings, and throws nothing', () => {
  const { s, file, done } = fresh()
  sample(s)
  const w = s.task('v', () => s.makeView('G', { ids: ['a', 'b', 'c'], edges: [['ab', [['width', 2]]], ['bc', [['width', 3]]]] }))
  const at = s.view(w).version
  assert.deepEqual(s.viewProblems(w), [])
  assert.deepEqual(s.drawView(w).warnings, [])
  // The writes keep the rules, so only a change from outside the store code can break them.
  const db = new DatabaseSync(file)
  db.prepare("INSERT INTO view_node (view, id) VALUES (?, 'z')").run(w)
  db.exec("DELETE FROM edge WHERE graph = 'G' AND id = 'ab'")
  db.prepare("DELETE FROM view_node WHERE view = ? AND id = 'c'").run(w)
  db.close()
  const warnings = [
    `view ${w} does not match version ${at} of graph G: it has nodes that the version does not have: "z"`,
    `view ${w} does not match version ${at} of graph G: it has looks of edges that the version does not have: "ab"`,
    `view ${w} does not match version ${at} of graph G: it has looks of edges with an end outside the view: "bc"`,
  ]
  assert.deepEqual(s.viewProblems(w), warnings)
  assert.deepEqual(s.viewNodes(w).map(r => r[0]), ['a', 'b', 'z'])
  assert.deepEqual(s.viewEdgeLooks(w).map(r => r[0]), ['ab', 'bc'])
  const d = s.drawView(w)
  assert.deepEqual(d.nodes.map(n => n[0]), ['a', 'b'], 'the page draws the nodes that the version has')
  assert.deepEqual(d.edges, [])
  assert.deepEqual(d.warnings, warnings)
  // The page server draws the old view of a change only to compare: it skips the check, and gets no warnings key.
  const { warnings: _, ...drawn } = d
  assert.deepEqual(s.drawView(w, { check: false }), drawn)
  done()
})

test('a read of a view leaves out an edge whose end the version does not have, and the warning names that node', () => {
  const { s, file, done } = fresh()
  sample(s)
  const v = s.task('v', () => s.makeView('G', { ids: ['a', 'b', 'c'], edges: [['ab', [['width', 2]]]] }))
  const w = s.task('w', () => s.makeView('G', { ids: ['a', 'b'] }))
  // Another program removes node b of the graph and leaves its edges ab and bc.
  const db = new DatabaseSync(file)
  db.exec("DELETE FROM node WHERE graph = 'G' AND id = 'b'")
  db.close()
  for (const x of [v, w]) {
    const d = s.drawView(x)
    assert.deepEqual(d.nodes.map(n => n[0]), x === v ? ['a', 'c'] : ['a'])
    assert.deepEqual(d.edges, [], 'no edge has an end that the drawn nodes do not have')
    assert.match(d.warnings[0], new RegExp(`^view ${x} does not match version \\d+ of graph G: it has nodes that the version does not have: "b"$`))
  }
  done()
})

test('a view of an older version matches its graph also after later writes replace or remove its rows', () => {
  const { s, done } = fresh()
  sample(s)
  const w = s.task('v', () => s.makeView('G', { ids: ['a', 'b'], edges: [['ab', [['width', 2]]]] }))
  s.task('later', () => { s.removeEdges('G', ['ab']); s.addEdges('G', [{ id: 'ab', src: 'a', tgt: 'c' }]); s.removeNodes('G', ['b']) })
  assert.deepEqual(s.viewProblems(w), [])
  assert.deepEqual(s.drawView(w).edges.map(e => e[2]), ['ab'])
  done()
})

test('a view can be pinned to an older version', () => {
  const { s, done } = fresh()
  sample(s)
  const before = s.history('G').at(-1).version
  s.task('remove c', () => s.removeNodes('G', ['c']))
  assert.throws(() => s.task('bad', () => s.makeView('G', { ids: ['c'] })), /no node "c"/)
  const v = s.task('old', () => s.makeView('G', { ids: ['b', 'c'], version: before }))
  assert.equal(s.view(v).version, before)
  assert.deepEqual(s.drawView(v).edges, [[0, 1, 'bc', [], 'directed']])
  done()
})

// The design of #190: the URL of a page is the fact, so an id never comes back as the newest id of a name.
// An undo that moves a name makes a copy of the older view, as git revert does.
test('a view name moves like a branch, and undo moves it to a copy of the older view', () => {
  const { s, done } = fresh()
  sample(s)
  const v1 = s.task('v1', () => {
    const v = s.makeView('G', { ids: ['a', 'b'], positions: [['a', 1, 2]], looks: [['b', [['color', 'red']]]], edges: [['ab', [['width', 2]]]] })
    s.nameView('G', 'main', v); return v
  })
  assert.equal(s.viewOf('G', 'main'), v1)
  const v2 = s.task('v2', () => { const v = s.makeView('G', { ids: ['a', 'b', 'c'] }); s.nameView('G', 'main', v); return v })
  assert.equal(s.viewOf('G', 'main'), v2)
  assert.deepEqual(s.names('G'), [{ name: 'main', view: v2 }])
  assert.equal(s.undo('G'), 'v2')
  const back = s.viewOf('G', 'main')
  assert.ok(back !== v1 && back !== v2, 'the name is on a new view')
  const undoVersion = s.history('G').at(-1).version
  assert.deepEqual(s.view(back), { ...s.view(v1), id: back, made: undoVersion }, 'only id and made are new')
  for (const read of ['viewNodes', 'viewNodeLooks', 'viewEdgeLooks']) assert.deepEqual(s[read](back), s[read](v1), read)
  assert.deepEqual(s.viewNodes(v2).map(r => r[0]), ['a', 'b', 'c'], 'the undo does not remove v2')
  assert.deepEqual(names(s.history('G')), ['sample', 'v1', 'v2', 'undo v2'])
  assert.equal(s.undo('G'), 'v1')
  assert.equal(s.viewOf('G', 'main'), null, 'the name is gone: an undo that removes a name makes no view')
  done()
})

test('the undo of a drop gives the name back on a copy of its view', () => {
  const { s, done } = fresh()
  sample(s)
  const v1 = s.task('v1', () => { const v = s.makeView('G', { ids: ['a'] }); s.nameView('G', 'main', v); return v })
  s.task('drop', () => s.dropName('G', 'main'))
  assert.equal(s.viewOf('G', 'main'), null)
  const before = s.lastCommit()
  assert.equal(s.undo('G'), 'drop')
  const back = s.viewOf('G', 'main')
  assert.ok(back > v1, 'a new view id')
  assert.deepEqual(s.viewNodes(back), s.viewNodes(v1))
  assert.equal(s.view(back).made, before + 1)
  done()
})

test('an undo of a task that moved no name makes no view', () => {
  const { s, done } = fresh()
  sample(s)
  const v1 = s.task('v1', () => { const v = s.makeView('G'); s.nameView('G', 'main', v); return v })
  s.task('add', () => s.addNodes('G', [{ id: 'd' }]))
  const last = s.task('probe', () => s.makeView('G'))
  s.undo('G')
  assert.equal(s.viewOf('G', 'main'), v1, 'the name did not move')
  assert.throws(() => s.view(last + 1), /no view/, 'the undo made no view')
  done()
})

// A page with no name follows the newest descendant of its view: the parent links of the views (the Alloy model
// tools/quiver/alloy/parent.als), as the parents of git commits. A name is a branch name: view.name and a drop do not
// change the chain.
test('newestDescendant: the newest view that descends from a view, for a page with no name', () => {
  const { s, done } = fresh()
  sample(s)
  const mk = parent => s.task('v', () => s.makeView('G', { parent }))
  const w0 = mk(null)
  assert.equal(s.newestDescendant(w0), w0, 'no child')
  const w1 = mk(w0), w2 = mk(w1)
  assert.equal(s.newestDescendant(w0), w2, 'a chain gives its end')
  const w3 = mk(w0)
  assert.equal(s.newestDescendant(w0), w3, 'a fork: the newest view of all branches')
  assert.equal(s.newestDescendant(w2), w2, 'a sibling branch is not newer')
  const w4 = mk(w1)
  assert.equal(s.newestDescendant(w2), w2, 'a second child of w1 is not a descendant of w2')
  assert.equal(s.newestDescendant(w1), w4)
  s.task('names', () => { s.nameView('G', 'main', w2); s.nameView('G', 'main', w0); s.nameView('G', 'other', w4) })
  s.task('drop', () => s.dropName('G', 'other'))
  assert.equal(s.newestDescendant(w0), w4, 'view.name and a drop do not change the chain')
  done()
})

test('newestDescendant: the copy of an undo is a child of the head before the undo, or of the view where the name was dropped', () => {
  const { s, done } = fresh()
  sample(s)
  const a = s.task('a', () => { const w = s.makeView('G'); s.nameView('G', 'main', w); s.nameView('G', 'other', w); return w })
  const b = s.task('b', () => { const w = s.makeView('G', { parent: a }); s.nameView('G', 'main', w); return w })
  const c = s.task('c', () => { const w = s.makeView('G', { parent: a }); s.nameView('G', 'other', w); return w })
  s.task('both', () => {
    s.nameView('G', 'main', s.makeView('G', { parent: b }))
    s.nameView('G', 'other', s.makeView('G', { parent: c }))
  })
  const [hm, ho] = [s.viewOf('G', 'main'), s.viewOf('G', 'other')]
  s.undo('G')
  const [m, o] = [s.viewOf('G', 'main'), s.viewOf('G', 'other')]
  assert.deepEqual([s.newestDescendant(hm), s.newestDescendant(ho)], [m, o], 'one undo copies for each name, and each copy is a child of the head of its name')
  assert.deepEqual(s.viewNodes(m), s.viewNodes(b))
  s.task('drop', () => s.dropName('G', 'main'))
  s.undo('G')
  const back = s.viewOf('G', 'main')
  assert.equal(s.newestDescendant(m), back, 'the undo of a drop: the copy is a child of the view where the name was dropped')
  done()
})

test('a name points only to a view of its own graph, and a name is a part of a URL', () => {
  const { s, done } = fresh()
  sample(s)
  const vx = s.task('h', () => s.makeView('H'))
  assert.throws(() => s.task('bad', () => s.nameView('G', 'main', vx)), /view \d+ is a view of graph H, not of G/)
  assert.throws(() => s.task('bad', () => s.nameView('G', 'main', 999)), /no view 999/)
  for (const bad of ['v', 'a/b', '', 'x'.repeat(65), {}]) assert.throws(() => s.task('bad', () => s.nameView('G', bad, vx)), /a view name must be/)
  done()
})

test('a move to the view that the name has already makes no version', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.task('v', () => { const w = s.makeView('G'); s.nameView('G', 'main', w); return w })
  s.task('same', () => s.nameView('G', 'main', v))
  assert.deepEqual(names(s.history('G')), ['sample', 'v'])
  done()
})

test('a task that only makes views commits, and undo with no target skips it', () => {
  const { s, done } = fresh()
  sample(s)
  const v = s.task('only a view', () => s.makeView('G'))
  assert.equal(s.view(v).nodes, 3, 'the view is kept')
  assert.equal(s.view(v).version, s.history('G').at(-1).version, 'the view is pinned to a version that the history of its graph lists')
  const w = s.task('view, then a write', () => { const id = s.makeView('G'); s.addNodes('G', [{ id: 'd' }]); return id })
  assert.equal(s.view(w).version, s.view(v).version, 'a view made before the first write of the task is pinned to the version before the task')
  assert.deepEqual(s.viewNodes(w).map(r => r[0]), ['a', 'b', 'c'])
  const x = s.task('a write, then a view', () => { s.addNodes('G', [{ id: 'e' }]); return s.makeView('G') })
  assert.equal(s.view(x).version, s.history('G').at(-1).version, 'a view made after a write is pinned to the version of its task')
  assert.deepEqual(names(s.history()), ['sample', 'view, then a write', 'a write, then a view'], 'the history leaves out a task that only made views')
  assert.equal(s.undo(), 'a write, then a view', 'the undo takes back the last task that changed a graph')
  done()
})

test('a nested task that fails takes back its views', () => {
  const { s, done } = fresh()
  sample(s)
  let inner = null
  s.task('outer', () => {
    try { s.task('inner', () => { inner = s.makeView('G'); throw new Error('stop') }) } catch {}
  })
  assert.throws(() => s.view(inner), /no view/)
  done()
})

test('a view needs a task, and a read of a view checks its id', () => {
  const { s, done } = fresh()
  sample(s)
  assert.throws(() => s.makeView('G'), /must run in a task/)
  for (const f of [() => s.view('1'), () => s.viewNodes({}), () => s.drawView(1.5)]) assert.throws(f, /a view id must be/)
  assert.throws(() => s.view(42), /no view 42/)
  assert.equal(s.viewOf('G', 'none'), null)
  done()
})

test('a store of 0.3 gets a view named main for each graph that has positions', () => {
  const { dir, file, s } = fresh()
  sample(s)
  s.close()
  // Positions as 0.3 wrote them: rows of the table pos at the head.
  const db = new DatabaseSync(file)
  const seq = Number(db.prepare("INSERT INTO commits (name, owner, scopes) VALUES ('layout', 'local', '[\"G\"]')").run().lastInsertRowid)
  db.prepare('INSERT INTO pos (graph, id, v0, x, y) VALUES (?, ?, ?, ?, ?)').run('G', 'a', seq, 1, 2)
  db.close()
  const t = openStore(file)
  const v = t.viewOf('G', 'main')
  assert.ok(v, 'G has a view named main')
  assert.deepEqual(t.viewNodes(v), [['a', 1, 2], ['b', null, null], ['c', null, null]])
  assert.equal(t.viewOf('H', 'main'), null, 'H had no positions')
  assert.equal(t.undo('G'), null, 'an undo does not take back the migration')
  t.close()
  const u = openStore(file)
  assert.equal(u.names('G').length, 1, 'a second open does not migrate again')
  u.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an open of the store takes no write lock when there is nothing to migrate', () => {
  const { s, file, done } = fresh()
  sample(s)
  s.begin('long'); s.addNodes('G', [{ id: 'd' }]); s.nodes('G')
  const t0 = Date.now()
  const r = openStore(file, { id: 'R', pid: process.pid })
  assert.ok(Date.now() - t0 < 1000, `the open waited ${Date.now() - t0} ms`)
  s.rollback()
  r.close()  // close deletes the writer rows of r: that write waits for the lock, so it comes after the rollback
  done()
})

test('a store of 0.6 gets the look column at its open, and its views keep their rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-06-'))
  const file = path.join(dir, 'quiver.db')
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE view (id INTEGER PRIMARY KEY AUTOINCREMENT, graph TEXT NOT NULL, at INTEGER NOT NULL, made INTEGER NOT NULL);
    CREATE TABLE view_node (view INTEGER NOT NULL REFERENCES view(id), id TEXT NOT NULL, x REAL, y REAL, PRIMARY KEY (view, id)) WITHOUT ROWID;`)
  old.close()
  const s = openStore(file)
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }]) })
  const v = s.task('v', () => s.makeView('G', { ids: ['a'], looks: [['a', [['radius', 2]]]] }))
  assert.deepEqual(s.drawView(v).nodes, [['a', [['radius', 2]]]])
  s.close()
  const again = openStore(file)
  assert.deepEqual(again.viewNodeLooks(v), [['a', [['radius', 2]]]], 'a second open adds no column')
  again.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a store of 0.9 gets the parent column at its open: its views have no parent, and a new view can have one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-010-'))
  const file = path.join(dir, 'quiver.db')
  const s0 = openStore(file)
  s0.task('g', () => { s0.addGraph('G'); s0.addNodes('G', [{ id: 'a' }]) })
  const old = s0.task('v', () => s0.makeView('G'))
  s0.close()
  const raw = new DatabaseSync(file)
  raw.exec('DROP INDEX view_parent; ALTER TABLE view DROP COLUMN parent')
  raw.close()
  const s = openStore(file)
  assert.equal(s.newestDescendant(old), old)
  const w = s.task('w', () => s.makeView('G', { parent: old }))
  assert.equal(s.newestDescendant(old), w)
  s.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the page puts the edges that share two nodes side by side, in both directions, and counts the edges of each pair', () => {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  const src = /^function bends\(\w+, \w+\) \{\n[\s\S]*?\n\}$/m.exec(html)[0]
  const bends = new Function(`${src}\nreturn bends`)()
  // Edges: 0 a->b (width 2), 1 b->a, 2 a->b, 3 a->c (alone), 4 a->a, 5 a->a, 6 c->c.
  const out = bends([[0, 1, 2], [1, 0, 0], [0, 1, 0], [0, 2, 0], [0, 0, 0], [0, 0, 0], [2, 2, 0]], 3)
  assert.deepEqual(out[3], [0, 0, 1], 'an edge alone is straight')
  // Side by side on the left of 0 -> 1: slots -1, 0, 1. Edge 0 takes the world units -1 to 1, then edges 1 and 2
  // at 1. Edge 1 goes the other way, so its own numbers have the other sign. A slot has no unit: the page
  // multiplies it by the step on the screen.
  assert.deepEqual([out[0], out[1], out[2]], [[-1, 0, 3], [0, -1, 3], [1, 1, 3]])
  assert.deepEqual([out[4], out[5], out[6]], [[0, 0, 2], [0, 0, 2], [0, 0, 1]], 'the loops of a node are one group')
  // The pairs (1, 2) and (0, 2^21 + 2) had one key when the key was min * 2^21 + max.
  const big = 2 ** 21 + 3
  assert.deepEqual(bends([[1, 2, 0], [0, big - 1, 0]], big), [[0, 0, 1], [0, 0, 1]], 'two pairs of a large view are two groups')
})

test('the screen terms of the page are px, a gap and a head follow the size of the node, and each gives way to a short free span', () => {
  const { GAP, BEND, LOOP, GAP_CAP, BEND_CAP, LOOP_SIZE, LOOP_WIDE, ARROW, ARROW_CAP, POINT_MIN, POINT_MAX } = pageConsts()
  const { endPx, gapPx, bendStepPx, loopReachPx, arrowPx } = pageFns(['endPx', 'gapPx', 'bendStepPx', 'loopReachPx', 'arrowPx'])
  assert.deepEqual([0, 0.5, 1, 4, 7, 300].map(endPx), [POINT_MIN, POINT_MIN, 2, 8, POINT_MAX, POINT_MAX], 'the end of an edge has the diameter of its node, between the bounds of a point')
  assert.equal(arrowPx(500, POINT_MAX), ARROW, 'a long edge at the largest point has the whole head')
  assert.equal(arrowPx(500, POINT_MIN), ARROW * POINT_MIN / POINT_MAX, 'the head is smaller with the point, so a far view is not full of heads')
  assert.equal(arrowPx(10, POINT_MAX), ARROW_CAP * 10, 'a short edge: the head is a part of the free span')
  assert.equal(arrowPx(0, POINT_MAX), 0, 'no free span: no head')
  assert.equal(gapPx(500, POINT_MAX), GAP, 'a long edge at the largest point keeps the whole gap')
  assert.equal(gapPx(500, POINT_MIN), GAP * POINT_MIN / POINT_MAX, 'the gap is smaller with the point')
  assert.equal(gapPx(5, POINT_MAX), GAP_CAP * 5, 'a short edge: the gap is a part of the free span, so the edge stays')
  assert.equal(gapPx(0, POINT_MAX), 0)
  assert.equal(bendStepPx(500, 3), BEND)
  assert.equal(bendStepPx(20, 3), BEND_CAP * 20 / 2, 'the whole spread of a group is a part of the free span')
  assert.equal(bendStepPx(500, 1), 0, 'an edge alone does not bend')
  assert.equal(loopReachPx(10, 1), LOOP, 'a small node gets the smallest loop')
  assert.equal(loopReachPx(1000, 1), LOOP_SIZE * 1000, 'a large node gets a loop of a part of its radius')
  assert.equal(loopReachPx(10, 40), LOOP_WIDE * 40, 'a wide stroke gets a loop of some times its width')
})

// The shaders of page.html as the page builds them, from the constants of the page.
function pageShaders(vals) {
  const { html, consts } = pageSource(vals)
  const src = name => new RegExp(`^const ${name} = (\`(?:#version)?[\\s\\S]*?\`)$`, 'm').exec(html)[1]
  return new Function(`${consts}\nconst CURVE_GLSL = ${src('CURVE_GLSL')}\nreturn { CURVE_VS: ${src('CURVE_VS')}, ARROW_VS: ${src('ARROW_VS')}, TICK_VS: ${src('TICK_VS')} }`)()
}
// A GLSL function of one line, as JavaScript: its params, then dpr.
function glslFn(glsl, name) {
  const m = new RegExp(`^(?:float|bool) ${name}\\(([^)]*)\\) \\{ return (.*); \\}$`, 'm').exec(glsl)
  assert.ok(m, `CURVE_VS has ${name}`)
  return new Function(...m[1].split(',').map(p => p.trim().split(' ')[1]), 'dpr', `const min = Math.min, max = Math.max\nreturn ${m[2]}`)
}

test('the GLSL copies of the screen terms are built from the constants of the page, in device px', () => {
  const { MIN_EDGE } = pageConsts()
  const js = pageFns(['edgeHidden'])
  assert.equal(js.edgeHidden(MIN_EDGE - 0.01), true)
  assert.equal(js.edgeHidden(MIN_EDGE), false)
  // Only the CPU decides whether an edge hides (marks): the curve pass reads the flag, and has no copy of the test.
  assert.ok(!/edgeHidden|MIN_EDGE|t1 <= t0/.test(pageShaders({}).CURVE_VS), 'CURVE_VS does not decide whether an edge hides')
  // With the constants of the page, and with other values: a copy that has a number in place of a constant fails
  // with the other values.
  const other = { GAP: 3.5, GAP_CAP: 0.15, BEND: 11, BEND_CAP: 0.35, LOOP: 13, LOOP_SIZE: 0.75, LOOP_WIDE: 2.5, LOOP_SPREAD: 0.45, LOOP_HEAD: 0.8, MARK: 5.5, MARK_W: 1.25, ARROW: 7.5, ARROW_CAP: 0.45, ARROW_WIDE: 0.65, POINT_MIN: 3, POINT_MAX: 11 }
  const fns = ['endPx', 'gapPx', 'bendStepPx', 'loopReachPx', 'arrowPx']
  for (const vals of [{}, other]) {
    const { CURVE_VS, ARROW_VS, TICK_VS } = pageShaders(vals), page = pageFns(fns, vals), c = { ...pageConsts(), ...vals }
    const gl = Object.fromEntries(fns.map(f => [f, glslFn(CURVE_VS, f)]))
    for (const dpr of [1, 2, 3]) for (const v of [0, 1, 4, 9.5, 20, 31, 80, 500]) {
      const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}(${v}) at dpr ${dpr} with ${JSON.stringify(vals)}: GLSL ${a}, page ${b}`)
      close(gl.endPx(v * dpr, dpr), dpr * page.endPx(v), 'endPx')
      for (const point of [2, 6.5, 14]) close(gl.gapPx(v * dpr, point * dpr, dpr), dpr * page.gapPx(v, point), `gapPx point ${point}`)
      for (const w of [1, 6, 40]) close(gl.loopReachPx(v * dpr, w * dpr, dpr), dpr * page.loopReachPx(v, w), `loopReachPx w ${w}`)
      for (const point of [2, 6.5, 14]) close(gl.arrowPx(v * dpr, point * dpr, dpr), dpr * page.arrowPx(v, point), `arrowPx point ${point}`)
      for (const n of [1, 2, 5]) close(gl.bendStepPx(v * dpr, n, dpr), dpr * page.bendStepPx(v, n), `bendStepPx n ${n}`)
    }
    // A loop cuts at the rim and a gap of GAP for the size of its node, with no cap. A mark is MARK long and MARK_W wide.
    const shared = CURVE_VS.slice(CURVE_VS.indexOf('uniform vec2 scale'), CURVE_VS.indexOf('void main'))
    assert.ok(CURVE_VS.includes(`float cut = ra + ${c.GAP.toFixed(2)} * endPx(ra) / ${c.POINT_MAX.toFixed(2)}, reach = loopReachPx(ra, wpx);`), `the loop of CURVE_VS uses GAP and the width of the stroke, with ${JSON.stringify(vals)}`)
    assert.ok(CURVE_VS.includes('Curve c = curveOf(ab, shape, rr, w, arrow.x, arrow.y);') && ARROW_VS.includes('Curve c = curveOf(ab, shape, rr, w, arrow.x, arrow.y);'), 'the spread of a loop comes from the instance data')
    assert.ok(CURVE_VS.includes(`float arm = ((ra + reach + ${c.LOOP_HEAD.toFixed(2)} * c.head.x) / cos(spread) - .25 * cut - .125 * c.head.x) / .75;`), `a directed loop reaches LOOP_HEAD times its head more, with ${JSON.stringify(vals)}`)
    // Each end of a loop is on a line through the center of its node, and the head is on that line past the curve.
    assert.ok(shared.includes('c.a = center + cut * out0; c.p1 = center + arm * out0; c.tip = center + cut * out1; c.b = c.tip + c.head.x * out1; c.p2 = center + arm * out1;'), 'the ends of a loop point at the center of its node')
    // The length of the head in the page (headPx, for the title of a loop) and in the shader (headOf).
    for (const [free, w] of [[0, 3], [10, 1], [500, 1], [500, 40]]) for (const point of [2, 14]) {
      const s = page.arrowPx(free, point), len = s > 0 ? Math.max(s, w) + w : 0
      assert.equal(pageFns(['arrowPx', 'headPx'], vals).headPx(free, w, point), len, `headPx(${free}, ${w}, ${point})`)
    }
    assert.ok(shared.includes('float s = arrow > .5 ? arrowPx(free, endPx(r)) : 0.; if (s > 0.) s = max(s, wpx);\n  return s > 0. ? vec2(s + wpx,'), 'headOf has the length that headPx has, for the size of the node at the head')
    // Each end follows its own node: the gap at the src follows ra, and the gap and the head at the tgt follow rb.
    assert.ok(shared.includes('c.t0 = (ra + gapPx(free, endPx(ra))) / max(3. * length(c.p1 - c.a), 1e-3); c.t1 = 1. - (rb + gapPx(free, endPx(rb))) / max(3. * length(c.b - c.p2), 1e-3);'), 'curveOf: each gap follows the node at its end')
    assert.ok(shared.includes('c.head = headOf(arrow, free, wpx, rb);'), 'curveOf: the head follows the node at the tgt end')
    assert.ok(fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8').includes('long = headPx(Math.max(0, Math.hypot(B[0] - A[0], B[1] - A[1]) - ra - rb), wpx, endPx(rb))'), 'edgeHead: the head of the hit test follows the node at the tgt end')
    const source = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
    assert.ok(source.includes('cut = ra + GAP * endPx(ra) / POINT_MAX, reach = loopReachPx(ra, wpx)') && source.includes('headPx(2 * reach, wpx, endPx(ra)) : 0'), 'edgeCurve: the hit shape of a loop follows the size of its node')
    assert.ok(source.includes('t0: (ra + gapPx(free, endPx(ra))) / Math.max(len, 1e-3), t1: 1 - (rb + gapPx(free, endPx(rb))) / Math.max(len, 1e-3)'), 'edgeCurve: the hit part of a plain line has the gaps of cut')
    const ends = new Float64Array(6); pageFns(['endPx', 'gapPx', 'bendStepPx', 'edgeHidden', 'cub', 'cut'], vals).cut(ends, 0, 0, 300, 0, 30, 1, 0, 1, 0)
    assert.ok(Math.abs(ends[4] - (30 + c.GAP) / 300) < 1e-9, `cut: the gap at a large disc is the whole GAP: ${ends[4]}`)
    assert.ok(Math.abs(ends[5] - (1 - (1 + c.GAP * c.POINT_MIN / c.POINT_MAX) / 300)) < 1e-9, `cut: the gap at a small point is small: ${ends[5]}`)
    // The stroke and the head use one copy of the curve. The head is arrowPx and the width of the stroke long, and
    // ARROW_WIDE times arrowPx and that width wide; with no arrowPx (an undirected edge, or no free span) there is no head.
    // On a stroke wider than arrowPx, the width takes the place of arrowPx. The base of the head is across the curve at tb.
    assert.ok(shared.includes('Curve curveOf(') && ARROW_VS.includes(shared), 'ARROW_VS has the curve of CURVE_VS')
    assert.ok(shared.includes('float s = arrow > .5 ? arrowPx(free, endPx(r)) : 0.; if (s > 0.) s = max(s, wpx);'), 'only a directed edge has a head, and the head grows with a wide stroke')
    assert.ok(shared.includes(`return s > 0. ? vec2(s + wpx, (${c.ARROW_WIDE.toFixed(2)} * s + wpx) * .5) : vec2(0.);`), `the head uses ARROW_WIDE, with ${JSON.stringify(vals)}`)
    assert.ok(ARROW_VS.includes('d = tan3(c.a, c.p1, c.p2, c.b, c.tb);'), 'the base of the head is across the curve where the stroke ends')
    assert.ok(CURVE_VS.includes('float t = mix(c.t0, c.tb, ts.x);'), 'the stroke ends where the head starts')
    assert.ok(shared.includes('c.t0 = 0.; c.t1 = 1.; c.tb = 1.;'), 'the curve of a loop ends at the base of its head')
    assert.ok(/if \(hide > \.5 \|\| c\.head\.x <= 0\.\) \{ gl_Position = vec4\(2\., 2\., 2\., 1\.\); return; \}/.test(ARROW_VS), 'a hidden edge and an edge with no head draw no head')
    assert.ok(TICK_VS.includes(`(${c.MARK.toFixed(2)} * dpr + grow)`) && TICK_VS.includes(`(${c.MARK_W.toFixed(2)} * dpr + grow)`), `TICK_VS uses MARK and MARK_W, with ${JSON.stringify(vals)}`)
  }
})

// markAt of TICK_VS as JavaScript: its body uses only floats, the parts .x and .y of a vec2, vec4(...) and sqrt.
function glslMarkAt(glsl) {
  const m = /^vec4 markAt\(vec2 a, vec2 b, float ra, float rb\) \{\n([\s\S]*?)\n\}$/m.exec(glsl)
  assert.ok(m, 'TICK_VS has markAt')
  return new Function('a', 'b', 'ra', 'rb', `const vec4 = (...v) => v, sqrt = Math.sqrt\n${m[1].replaceAll('float ', 'let ')}`)
}

test('the mark of TICK_VS is markAt of the page: the same middle and the same direction', () => {
  const { TICK_VS } = pageShaders({})
  const { markAt } = pageFns(['markInto', 'markAt'])
  const gl = glslMarkAt(TICK_VS)
  assert.ok(/vec4 m = markAt\(a, b, ra, rb\);/.test(TICK_VS), 'main() of TICK_VS uses markAt')
  for (const [A, B, ra, rb] of [[[0, 0], [20, 0], 10, 10], [[0, 0], [10, 0], 10, 6], [[5, 5], [5, 5], 4, 4], [[-3, 7], [40, -12], 2.5, 9], [[1, 1], [1, 30], 0, 3]]) {
    const js = markAt(A, B, ra, rb), glsl = gl({ x: A[0], y: A[1] }, { x: B[0], y: B[1] }, ra, rb)
    js.forEach((v, i) => assert.ok(Math.abs(v - glsl[i]) < 1e-9, `markAt(${JSON.stringify([A, B, ra, rb])})[${i}]: GLSL ${glsl[i]}, page ${v}`))
  }
})

test('the page puts each loop of a node in the widest free angle around the node', () => {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  const loopAngles = new Function(`${/^function loopAngles\(\w+, \w+, \w+\) \{\n[\s\S]*?\n\}$/m.exec(html)[0]}\nreturn loopAngles`)()
  // Node 0 at (0, 0) has edges to the right (1) and up (2); node 3 has only loops.
  const x = [0, 1, 0, 5], y = [0, 0, 1, 5], PI = Math.PI
  const out = loopAngles([[0, 1], [2, 0], [0, 0], [0, 0], [3, 3], [3, 3]], x, y)
  assert.deepEqual(out.slice(0, 2), [-1, -1], 'an edge between two nodes has no loop direction')
  assert.ok(Math.abs(out[2] - 5 * PI / 4) < 1e-9, `the first loop of node 0 is in the middle of the angle from up to right: ${out[2]}`)
  assert.ok(Math.abs(out[3] - 7 * PI / 8) < 1e-9, `the second takes the widest angle that is left: ${out[3]}`)
  assert.ok(Math.abs(out[4] - PI / 4) < 1e-9 && Math.abs(out[5] - 5 * PI / 4) < 1e-9, `a node with only loops: ${out[4]}, ${out[5]}`)
})

test('a loop is narrower when another loop or an edge of its node is near', () => {
  const { LOOP_SPREAD, LOOP_FILL } = pageConsts()
  const { loopAngles, loopSpreads } = pageFns(['loopAngles', 'loopSpreads'])
  // Node 0 has one loop and nothing else. Node 1 has 8 loops. Node 2 has one loop and an edge to node 3.
  const x = [0, 10, 20, 30], y = [0, 0, 0, 0]
  const ends = [[0, 0], ...Array.from({ length: 8 }, () => [1, 1]), [2, 2], [2, 3]]
  const angles = loopAngles(ends, x, y), out = loopSpreads(ends, x, y, angles)
  assert.equal(out[0], LOOP_SPREAD, 'a loop alone has the whole spread')
  assert.equal(out[9], LOOP_SPREAD, 'a loop far from the only edge of its node has the whole spread')
  assert.equal(out[10], 0, 'an edge between two nodes has no spread')
  // Node 0 has one loop and 6 edges at equal angles: the loop goes between two of them, PI / 6 from each.
  const hx = [0, ...Array.from({ length: 6 }, (_, i) => Math.cos(i * Math.PI / 3))], hy = [0, ...Array.from({ length: 6 }, (_, i) => Math.sin(i * Math.PI / 3))]
  const hub = [[0, 0], ...Array.from({ length: 6 }, (_, i) => [0, i + 1])]
  const narrow = loopSpreads(hub, hx, hy, loopAngles(hub, hx, hy))[0]
  assert.ok(Math.abs(narrow - LOOP_FILL * Math.PI / 6) < 1e-9, `an edge near a loop makes the loop narrower: ${narrow}`)
  const TAU = 2 * Math.PI, apart = (p, q) => { const t = Math.abs(p - q) % TAU; return Math.min(t, TAU - t) }
  for (let i = 1; i <= 8; i++) {
    assert.ok(out[i] > 0 && out[i] < LOOP_SPREAD, `loop ${i} of 8 is narrower: ${out[i]}`)
    for (let j = i + 1; j <= 8; j++) assert.ok(out[i] + out[j] <= 2 * LOOP_FILL * apart(angles[i], angles[j]) + 1e-9, `loops ${i} and ${j} do not cover each other`)
  }
})

test('the title of a loop is as far from its node as the middle of the loop that the shader draws, and the page gives each loop its spread', () => {
  const c = pageConsts(), html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  const { endPx, loopFar, loopReachPx, headPx } = pageFns(['endPx', 'loopReachPx', 'arrowPx', 'headPx', 'loopFar'])
  // The curve of CURVE_GLSL at dpr 1: two ends on lines through the center, at -spread and +spread, and its arm.
  // middle: the distance of its middle from the center along the direction of the loop. The part to the side of
  // that direction is not compared: the title is on the line of the direction.
  const middle = (ra, w, directed, spread) => {
    const cut = ra + c.GAP * endPx(ra) / c.POINT_MAX, reach = loopReachPx(ra, w), head = directed ? headPx(2 * reach, w, endPx(ra)) : 0
    const arm = ((ra + reach + c.LOOP_HEAD * head) / Math.cos(spread) - 0.25 * cut - 0.125 * head) / 0.75
    // The part of each point along the direction of the loop is its distance from the center times cos(spread).
    const along = [cut, arm, arm, cut + head].map(d => d * Math.cos(spread))
    return 0.125 * along[0] + 0.375 * along[1] + 0.375 * along[2] + 0.125 * along[3]
  }
  for (const ra of [0.5, 3, 20, 90]) for (const w of [1, 6, 40]) for (const directed of [false, true]) for (const spread of [c.LOOP_SPREAD, 0.2]) {
    const far = loopFar(ra, w, directed), mid = middle(ra, w, directed, spread)
    assert.ok(Math.abs(far - mid) < 1e-6, `r ${ra}, w ${w}, directed ${directed}, spread ${spread}: loopFar ${far}, the curve ${mid}`)
  }
  assert.ok(loopFar(20, 6, true) > loopFar(20, 6, false), 'a directed loop reaches more, for its head')
  // The data of each curve has the spread of its loop. The anchor of the title of an edge is at the middle of the
  // height of the text (the baseline 'middle'), not at its baseline. Where the anchor is: drawLabels, and for a loop
  // the page then moves the title outside the loop.
  assert.ok(html.includes('curveA.push(directed ? 1 : 0, spreads ? spreads[i] : 0)'), 'the spread of loopSpreads goes to the shader')
  assert.ok(html.includes('const width = t[6] * k, far = loopFar(rim(v, a), Math.max(width, 1), t[9])'), 'the title of a loop uses the radius, the width and the sort of its loop')
  assert.ok(html.includes("ctx.textAlign = 'center'; ctx.textBaseline = 'middle'") && !html.includes("'alphabetic' : "), 'the anchor of the title of an edge is at the middle of the height of its text')
})

test('the minimap holds the graph and the whole viewport, and draws the dots again when a copy would be too faint or too blurred', () => {
  const { MS, MINI_STEP } = pageConsts()
  const { frameXY, frameOf, miniFrame, dotsStale, restStale } = pageFns(['frameXY', 'frameOf', 'miniFrame', 'dotsStale', 'restStale'])
  const bounds = [-100, -100, 100, 100], fit = frameOf(...bounds)
  const inside = (f, x, y) => { const [mx, my] = frameXY(f, x, y); return mx >= 0.05 * MS - 1e-9 && mx <= 0.95 * MS + 1e-9 && my >= 0.05 * MS - 1e-9 && my <= 0.95 * MS + 1e-9 }
  // A viewport is two corners: the top left [ax, ay] and the bottom right [bx, by] in world units (y up).
  for (const [what, view] of [['inside the graph', [-50, 40, 50, -40]], ['larger than the graph', [-600, 400, 600, -400]], ['past one side', [150, 50, 350, -50]], ['far from the graph', [5000, 5100, 5200, 4900]]]) {
    const f = miniFrame(bounds, view)
    for (const [x, y] of [[view[0], view[1]], [view[2], view[3]], [bounds[0], bounds[1]], [bounds[2], bounds[3]]]) assert.ok(inside(f, x, y), `${what}: (${x}, ${y}) is in the minimap`)
  }
  assert.deepEqual(miniFrame(bounds, [-50, 40, 50, -40]), fit, 'a viewport inside the graph gives the frame of the graph')
  const at = k => ({ k, cx: 0, cy: 0 }), out = at(fit.k / 4)
  assert.equal(dotsStale(fit, null), true, 'no image since the load')
  assert.equal(dotsStale(fit, fit), false, 'the image of the frame')
  assert.equal(dotsStale(at(out.k * (MINI_STEP + 0.01)), out), false, 'a copy a little smaller than its image: kept while the camera moves')
  assert.equal(dotsStale(at(out.k * (MINI_STEP - 0.01)), out), true, 'a copy too small: faint')
  assert.equal(dotsStale(at(out.k / (MINI_STEP + 0.01)), out), false, 'a copy a little larger than its image: kept while the camera moves')
  assert.equal(dotsStale(at(out.k / (MINI_STEP - 0.01)), out), true, 'a copy too large: blurred')
  // At rest, only the image of the frame itself is sharp.
  assert.equal(restStale(fit, null), true, 'no image')
  assert.equal(restStale(fit, fit), false, 'the image of the frame')
  assert.equal(restStale(fit, at(fit.k / 1.25)), true, 'another scale: after a + from the fit')
  const wide = miniFrame(bounds, [-600, 400, 600, -400]), panned = miniFrame(bounds, [-570, 420, 630, -380])
  assert.equal(panned.k, wide.k, 'a pan with the viewport larger than the graph keeps the scale')
  assert.equal(restStale(panned, wide), true, 'and moves the center: the copy lands between pixels')
  const fly = { t0: 0, ms: 700, from: {}, to: {} }
  assert.equal(restStale(panned, wide, fly), false, 'a fly that plays is not a rest: the end of the fly calls moved again')
  assert.equal(restStale(fit, null, fly), false, 'also with no image: the next draw makes it')
})

// The constants of page.html (const NAME = number), and the text of the page with its constants as code. vals:
// other values for some constants, so a test can find a copy that has a number in place of a constant.
function pageConsts() {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  return Object.fromEntries([...html.matchAll(/^const ((?:[A-Z_]+ = [\d.]+(?:, )?)+)$/gm)].flatMap(m => [...m[1].matchAll(/([A-Z_]+) = ([\d.]+)/g)].map(n => [n[1], Number(n[2])])))
}
function pageSource(vals = {}) {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  return { html, consts: Object.entries({ ...pageConsts(), ...vals }).map(([k, v]) => `const ${k} = ${v}`).join('\n') }
}
// Functions of page.html with the constants that they read: the constants come from the page.
function pageFns(fnNames, vals) {
  const { html, consts } = pageSource(vals)
  const fn = name => {
    const one = new RegExp(`^function ${name}\\([^)]*\\) \\{.*\\}$`, 'm').exec(html), many = new RegExp(`^function ${name}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(html)
    return (one ?? many)[0]
  }
  return new Function(`${consts}\n${fnNames.map(fn).join('\n')}\nreturn { ${fnNames.join(', ')} }`)()
}

test('the page fits a box in a screen exactly, and Home fits the bounds with its margin', () => {
  const { fitTo, homeCam } = pageFns(['fitTo', 'homeCam']), { MIN_SPAN } = pageConsts()
  assert.deepEqual(fitTo({ x0: -100, y0: -50, x1: 300, y1: 50 }, 800, 600), { x: 100, y: 0, k: 2 }, 'a wide box fills the width of the screen')
  assert.deepEqual(fitTo({ x0: 0, y0: 0, x1: 100, y1: 400 }, 800, 600), { x: 50, y: 200, k: 1.5 }, 'a tall box fills the height')
  assert.deepEqual(fitTo({ x0: 0, y0: 0, x1: 100, y1: 400 }, 300, 600), { x: 50, y: 200, k: 1.5 }, 'the same box on a narrow screen: the smaller of the two zooms')
  assert.deepEqual(fitTo({ x0: 7, y0: 9, x1: 7, y1: 9 }, 800, 600), { x: 7, y: 9, k: 600 / MIN_SPAN }, 'a box of one point shows MIN_SPAN world units, not a zoom with no end')
  const old = ([x0, y0, x1, y1], w, h) => ({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, k: 0.9 * Math.min(w / Math.max(x1 - x0, MIN_SPAN), h / Math.max(y1 - y0, MIN_SPAN)) })
  for (const bounds of [[-100, -50, 300, 50], [0, 0, 100, 400], [7, 9, 7, 9], [-1, -1, 1, 1], [0, 0, 500, 3], [2 ** 58, 2 ** 58, 2 ** 58, 2 ** 58], [-1e300, 0, 1e300, 1]]) {
    for (const [w, h] of [[800, 600], [390, 844]]) assert.deepEqual(homeCam(bounds, w, h), old(bounds, w, h), `${JSON.stringify(bounds)} on ${w} by ${h}`)
  }
  const home = homeCam([-90, -45, 90, 45], 800, 600), flown = fitTo({ x0: -100, y0: -50, x1: 100, y1: 50 }, 800, 600)
  assert.ok(home.x === flown.x && home.y === flown.y && Math.abs(home.k / flown.k - 1) < 1e-12, `${JSON.stringify(home)} is ${JSON.stringify(flown)}`)
})

test('the page hides an edge whose drawn part is shorter than MIN_EDGE, and marks the pair at the contact of the rims', () => {
  const { trimmed, markAt } = pageFns(['endPx', 'gapPx', 'bendStepPx', 'edgeHidden', 'cub', 'cut', 'trimmed', 'markInto', 'markAt'])
  // Two discs of radius 10 on the screen, centers d px apart, one edge alone.
  const at = d => trimmed([0, 0], [d, 0], 10, 10, 0, 1, 0)
  assert.equal(at(20).hidden, true, 'the discs touch')
  assert.equal(at(15).hidden, true, 'the discs overlap')
  assert.equal(at(29).hidden, true, 'a free span of 9 px draws 5.4 px: less than MIN_EDGE')
  assert.equal(at(31).hidden, false, 'a free span of 11 px draws 6.6 px')
  assert.equal(trimmed([0, 0], [0, 0], 3, 3, 0, 1, 0).hidden, true, 'two nodes at one position')
  // The second of two parallel edges with a room of 30 px bends far out: it stays.
  assert.equal(trimmed([0, 0], [20, 0], 10, 10, 0.5, 2, 30).hidden, false, 'a wide bend draws a long part')
  assert.deepEqual(markAt([0, 0], [20, 0], 10, 10), [10, 0, -0, 1], 'touching discs: the contact point, across the line')
  assert.deepEqual(markAt([0, 0], [10, 0], 10, 6), [7, 0, -0, 1], 'overlapping discs: the middle of the overlap (4 to 10)')
  assert.deepEqual(markAt([5, 5], [5, 5], 4, 4), [5, 5, 1, 0], 'one position: the center, and the mark is horizontal')
})

test('the label pass leaves out only a title or a mark that cannot be on the screen', () => {
  const { cub, cut, bendPad, rayHits } = pageFns(['endPx', 'gapPx', 'bendStepPx', 'edgeHidden', 'cub', 'cut', 'bendPad', 'rayHits'])
  // The box of the two centers, made larger by bendPad, holds each point of the curve: so a title whose box is off
  // the screen has its anchor off the screen. A random generator with a seed, so a failure repeats.
  let seed = 187
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const o = new Float64Array(6)
  for (let i = 0; i < 20000; i++) {
    const ax = (r() - 0.5) * 4000, ay = (r() - 0.5) * 4000, far = r() < 0.5 ? 60 : 3000, bx = ax + (r() - 0.5) * far, by = ay + (r() - 0.5) * far
    const n = 1 + Math.floor(r() * 8), slot = Math.floor(r() * n) - (n - 1) / 2, room = r() < 0.5 ? 0 : (r() - 0.5) * 200
    cut(o, ax, ay, bx, by, r() * 40, r() * 40, slot, n, room)
    const pad = bendPad(slot, room)
    for (const t of [0, o[4], (o[4] + o[5]) / 2, o[5], 1].filter(t => t >= 0 && t <= 1)) {
      const x = cub(ax, o[0], o[2], bx, t), y = cub(ay, o[1], o[3], by, t)
      assert.ok(x >= Math.min(ax, bx) - pad && x <= Math.max(ax, bx) + pad && y >= Math.min(ay, by) - pad && y <= Math.max(ay, by) + pad,
        `the point at ${t} of the curve ${JSON.stringify([ax, ay, bx, by, slot, n, room])} is in its box`)
    }
  }
  // The text of a loop or of a mark moves along one direction by its width: a ray. rayHits is true for each point
  // of the ray that is on the screen.
  for (let i = 0; i < 20000; i++) {
    const x = (r() - 0.5) * 3000, y = (r() - 0.5) * 3000, a = r() * 2 * Math.PI, ux = r() < 0.1 ? 0 : Math.cos(a), uy = r() < 0.1 ? 0 : Math.sin(a), s = r() * 2000
    const px = x + ux * s, py = y + uy * s
    if (px >= 0 && py >= 0 && px <= 800 && py <= 600) assert.equal(rayHits(x, y, ux, uy, 800, 600), true, `the ray ${JSON.stringify([x, y, ux, uy])} has ${s} on the screen`)
  }
  assert.equal(rayHits(-10, 300, 1, 0, 800, 600), true, 'from the left, to the right')
  assert.equal(rayHits(-10, 300, -1, 0, 800, 600), false, 'from the left, away')
  assert.equal(rayHits(400, 700, 0, -1, 800, 600), true, 'from below, up')
  assert.equal(rayHits(900, 700, 0, -1, 800, 600), false, 'up, but right of the screen')
  assert.equal(rayHits(400, 300, 0, 0, 800, 600), true, 'a point on the screen that does not move')
  assert.equal(rayHits(-1, 300, 0, 0, 800, 600), false, 'a point off the screen that does not move')
  assert.equal(rayHits(-100, 500, 0.6, 0.8, 800, 600), false, 'from the left and down: it passes below the lower left corner')
  assert.equal(rayHits(-100, 500, 0.6, -0.8, 800, 600), true, 'from the left and up: it comes onto the screen')
  assert.equal(rayHits(900, -50, -0.8, 0.6, 800, 600), true, 'from the upper right, into the screen')
  assert.equal(rayHits(900, -50, 0.8, 0.6, 800, 600), false, 'from the upper right, away')
})

// marks, drawLabels and fillParts of the page, with a 2D context that keeps each text, each halo and each text that it
// measures, a GL that keeps each buffer, and a count of the curves that drawLabels makes. The text of the stub is 10 px wide for each character.
function pageLabels() {
  const { html, consts } = pageSource()
  const line = re => re.exec(html)[0]
  const names = ['endPx', 'gapPx', 'bendStepPx', 'loopReachPx', 'arrowPx', 'headPx', 'loopFar', 'edgeHidden', 'cub', 'cut', 'bendPad', 'markInto', 'rayHits', 'pushTick', 'marks', 'indexOf', 'litOf', 'say', 'anyLit', 'roomOf', 'nameAt', 'drawLabels', 'fillParts']
  const fns = names.map(name => new RegExp(`^function ${name}\\([^)]*\\) \\{(?:.*\\}|\\n[\\s\\S]*?\\n\\})$`, 'm').exec(html)[0])
  return new Function(`${consts}
const texts = [], halos = [], measured = [], buffers = new Map(), filled = new Map()
let bound = null, marked = null, G = null, sel = null, chosen = null, stroke = null, scale = null
const gl = { ARRAY_BUFFER: 1, bindBuffer(target, buffer) { bound = buffer }, bufferData(target, data) { buffers.set(bound, [...data]) } }
const tickAb = 'ab', tickR = 'r', tickCol = 'col', curveHide = 'hide'
// A halo is the stroke that comes directly before a text. halos has it for each text, or null.
const ctx = { globalAlpha: 1, textAlign: 'start', setTransform(a, b, c, d, e, f) { scale = [a, b, c, d, e, f] }, clearRect() {}, strokeText(text, x, y) { stroke = [text, x, y, this.globalAlpha] },
  fillText(text, x, y) { texts.push([text, x, y, this.globalAlpha, this.textAlign]); halos.push(stroke); stroke = null }, measureText(text) { measured.push(text); return { width: 10 * text.length } } }
const performance = { now: () => 0 }, setTimeout = () => 0, clearTimeout = () => {}, dirty = () => {}
const parts = { nodes: 'nodes', lines: 'lines', lineHeads: {}, curves: 'curves', curveHeads: {}, ticks: 'ticks' }
const fillPart = (part, count, arrays) => filled.set(part, [count, ...arrays.map(a => [...a])])
${line(/^const BG = .*$/m)}
${line(/^const USER = .*$/m)}
${line(/^const LABEL_PX = .*$/m)}
${line(/^const pointSize = .*$/m)}
${line(/^const rim = .*$/m)}
${line(/^const sizeOf = .*$/m)}
${line(/^const CUT = .*$/m)}
${line(/^let marksMs.*$/m)}
${line(/^let lit = .*$/m)}
${fns.join('\n')}
let cuts = 0
const pageCut = cut
cut = function (...args) { cuts++; return pageCut(...args) }
return {
  draw(g, v, picked) {
    G = g; texts.length = 0; halos.length = 0; measured.length = 0; stroke = null; scale = null; marks(v, true); cuts = 0
    const result = drawLabels(v, picked)
    return { result, texts: [...texts], halos: [...halos], measured: [...measured], cuts, scale, buffers }
  },
  parts(picked) { sel = picked; fillParts(); return filled },
  consts: { DIM, MARK, HALO, LABEL_PX, LABEL_HALF, CROWD, NAME_ROOM, NAME_REACH, BEND, pointSize },
}`)()
}
const sameTexts = (got, exp, note) => {
  assert.deepEqual(got.map(t => t[0]), exp.map(t => t[0]), `${note}: the texts`)
  got.forEach((t, i) => [1, 2, 3].forEach(j => assert.ok(Math.abs(t[j] - exp[i][j]) < 1e-6, `${note}: ${t[0]} has ${t.slice(1)}, not ${exp[i].slice(1)}`)))
  assert.deepEqual(got.map(t => t[4]), exp.map(t => t[4]), `${note}: a name starts at its place, and each other text has its center there`)
}

test('the label pass draws each name, title and mark text of the screen at its place, and each mark goes to its own instance', () => {
  const page = pageLabels(), { DIM, MARK, HALO, LABEL_HALF, CROWD, NAME_ROOM, NAME_REACH, BEND } = page.consts
  const { loopFar } = pageFns(['endPx', 'loopReachPx', 'arrowPx', 'headPx', 'loopFar'])
  // A screen of 800 by 600 px at a zoom of 2, with its center at (30, -20). Each node is given by its place on the
  // screen; its radius of 5 units is 10 px.
  const v = { x: 30, y: -20, k: 2, w: 800, h: 600, dpr: 1 }, R = 5, rim = R * v.k
  const far = loopFar(rim, 1, false)
  const nodes = [
    ['a', 300, 300], ['b', 500, 300],        // a straight edge on the screen
    ['c', 100, -100], ['d', 100, 800],       // both ends off the screen, the title on it
    ['e', -5, 200], ['f', -5, 400],          // both ends left of the screen: one of two bent edges comes onto it
    ['m', 400, 500], ['n', 410, 500],        // two discs that overlap: their two edges hide, and the mark says +2
    ['o', 200, 100], ['p', 200, 110],        // one hidden edge with a title: the mark has the title, and the curve has none
    ['q', -14, 100], ['r', -14, 110],        // the same, with the mark off the screen and its text on it
    ['l', -9 - far, 300],                    // a loop off the screen whose title comes onto it
    ['s', 100, -2000], ['t', 100, -1990],    // a mark and a loop whose texts go right, far above the screen
    ['u', 3000, 3000], ['w', 3100, 3000],    // a straight edge far off the screen
  ]
  const at = new Map(nodes.map(([id], i) => [id, i]))
  // [id, a, b, slot, n, room, loop, title]. The room is in world units: 10 units are 20 px. The view has three
  // plain lines before the curves, so the index of an edge (i) is not the index of its curve (ci).
  const LINES = 3
  const edges = [
    ['ab', 'a', 'b', 0, 1, 0, -1, 'AB'], ['cd', 'c', 'd', 0, 1, 0, -1, 'CD'], ['ef1', 'e', 'f', -2, 5, -10, -1, 'EF1'], ['ef2', 'e', 'f', 2, 5, 10, -1, 'EF2'],
    ['mn1', 'm', 'n', -0.5, 2, 0, -1, ''], ['mn2', 'm', 'n', 0.5, 2, 0, -1, ''], ['op', 'o', 'p', 0, 1, 0, -1, 'HIDDEN'], ['qr', 'q', 'r', 0, 1, 0, -1, 'OUT'],
    ['ll', 'l', 'l', 0, 1, 0, 0, 'LOOP'], ['st', 's', 't', 0, 1, 0, -1, 'GONE'], ['ss', 's', 's', 0, 1, 0, 0, 'FAR'], ['uw', 'u', 'w', 0, 1, 0, -1, 'AWAY'],
  ].map(([id, a, b, slot, n, room, loop, title], ci) => ({ id, a: at.get(a), b: at.get(b), slot, n, room, loop, title, i: ci + LINES, ci, color: [ci, ci, ci, 255], look: new Map(title ? [['title', title]] : []) }))
  const pairs = []
  for (const e of edges) {
    if (e.loop >= 0) continue
    const last = pairs.at(-1)
    if (last && last.a === e.a && last.b === e.b) last.links.push(e); else pairs.push({ a: e.a, b: e.b, color: [9, 9, 9, 9], links: [e] })
  }
  const hits = [...Array.from({ length: LINES }, (_, i) => ({ id: `line${i}`, a: 0, b: 1, slot: 0, n: 1, room: 0, loop: -1, ci: -1 })), ...edges]
  const G = {
    ids: nodes.map(n => n[0]), names: nodes.map(n => n[0]), x: nodes.map(n => v.x + (n[1] - 400) / v.k), y: nodes.map(n => v.y + (300 - n[2]) / v.k), radius: nodes.map(() => R),
    centers: [v.x - 400 / v.k, v.y - 300 / v.k, v.x + 400 / v.k, v.y + 300 / v.k], colors: nodes.map(() => [1, 2, 3, 255]), curves: edges.length, curveColors: new Uint8Array(4 * edges.length), pairs,
    titles: edges.filter(e => e.title).map(e => [e.a, e.b, e.slot, e.n, e.room, e.loop, 0, e.title, e.ci, false, e.i]),
    hit: { id: hits.map(e => e.id), ci: hits.map(e => e.ci), ends: hits.map(e => [e.a, e.b]), shape: hits.map(e => [e.slot, e.room, e.n]), loops: hits.map(e => e.loop),
      width: hits.map(() => 0), directed: hits.map(() => false), spreads: hits.map(() => 0) },
  }
  const up = MARK / 2 + HALO + 2 + LABEL_HALF
  const under = rim + 4 + LABEL_HALF
  const want = dim => [
    ['a', 300, 300 + under, dim.a], ['b', 500, 300 + under, dim.rest],
    // e, f, q, r and l are left of the screen by less than NAME_REACH.
    ['e', -5, 200 + under, dim.rest], ['f', -5, 400 + under, dim.rest],
    ['m', 400, 500 + under, dim.rest], ['n', 410, 500 + under, dim.rest], ['o', 200, 100 + under, dim.rest], ['p', 200, 110 + under, dim.rest],
    ['q', -14, 100 + under, dim.rest], ['r', -14, 110 + under, dim.rest], ['l', -9 - far, 300 + under, dim.rest],
    ['AB', 400, 300, dim.a], ['CD', 100, 350, dim.rest],
    // e and f have equal rims, so the middle of the curve is at the middle of the line, as far from it as the bend:
    // 2 slots of BEND px and a room of 20 px. The other edge of the pair bends to the left.
    ['EF2', -5 + 2 * BEND + 20, 300, dim.rest],
    // The loop goes right: 4 px past the middle of the loop, then half of its 40 px.
    ['LOOP', 15, 300, dim.rest],
    // The discs m and n overlap from 400 to 410: the mark is at 405, and the text is above it.
    ['+2', 405, 500 - up, dim.a],
    // o is above p: the mark is horizontal at (200, 105), and the text goes right, by half of its 60 px.
    ['HIDDEN', 200 + MARK / 2 + HALO + 2 + 30, 105, dim.rest],
    ['OUT', -14 + MARK / 2 + HALO + 2 + 15, 105, dim.rest],
  ].map(t => [...t, 'center'])
  const plain = page.draw(G, v, { nodes: [], edges: [] })
  assert.deepEqual(plain.result, { kind: 'drawn' })
  sameTexts(plain.texts, want({ a: 1, rest: 1 }), 'no selection')
  assert.deepEqual(plain.halos, plain.texts.map(t => t.slice(0, 4)), 'each text has its halo under it, at the same place and with the same alpha')
  assert.deepEqual(plain.measured, ['LOOP', '+2', 'HIDDEN', 'OUT'], 'a text that cannot be on the screen is not measured')
  assert.equal(plain.cuts, 4, 'a curve is made for AB, CD, EF1 and EF2: not for a hidden edge, and not for AWAY, whose box is off the screen')
  // The marks of the pairs (m, n), (o, p), (q, r) and (s, t) are the instances 0 to 3, though three pairs with no
  // mark are before them.
  const world = (...ids) => ids.flatMap(id => [G.x[at.get(id)], G.y[at.get(id)]])
  assert.deepEqual(plain.buffers.get('ab'), world('m', 'n', 'o', 'p', 'q', 'r', 's', 't'))
  assert.deepEqual(plain.buffers.get('r'), Array(8).fill(R))
  assert.deepEqual(plain.buffers.get('col'), [9, 9, 9, 9, 6, 6, 6, 255, 7, 7, 7, 255, 9, 9, 9, 255], 'the color of the pair for two hidden edges, the color of the edge for one')
  assert.deepEqual(plain.buffers.get('hide'), [0, 0, 0, 0, 1, 1, 1, 1, 0, 1, 0, 0])
  // With a selection, the text of each other item is dim. A mark is lit when one of its hidden edges is selected.
  sameTexts(page.draw(G, v, { nodes: ['a'], edges: ['ab', 'mn2'] }).texts, want({ a: 1, rest: DIM }), 'a selection')
  // The marks of a selection: one instance for each mark with a selected edge.
  assert.deepEqual(page.parts({ nodes: [], edges: ['mn1', 'qr'] }).get('ticks'), [2, world('m', 'n', 'q', 'r'), [R, R, R, R], [9, 9, 9, 9, 7, 7, 7, 255]])
  const most = CROWD * v.w * v.h / NAME_ROOM ** 2, mostBeside = CROWD * 2 * NAME_REACH * v.h / NAME_ROOM ** 2
  assert.deepEqual([most, mostBeside], [144, 72])
  const crowd = n => ({ ...G, ids: Array.from({ length: n }, (_, i) => i), names: Array.from({ length: n }, (_, i) => `${i}`), x: Array(n).fill(v.x), y: Array(n).fill(v.y), radius: Array(n).fill(R), centers: [v.x - 800, v.y - 600, v.x + 800, v.y + 600], titles: [], pairs: [], curves: 0 })
  const full = page.draw(crowd(most), v, { nodes: [], edges: [] })
  assert.deepEqual(full.result, { kind: 'drawn' })
  assert.deepEqual(full.texts, Array.from({ length: most }, (_, i) => [`${i}`, 400, 300 + under, 1, 'center']), 'each of the names')
  assert.deepEqual(page.draw(crowd(most + 1), v, { nodes: [], edges: [] }).result, { kind: 'tooMany' })
  // The count and the draw use one test. A node left of the screen by NAME_REACH or less has its name, and it counts
  // for the limit of the two parts beside the screen, not for the limit of the screen: so a dense part just off the
  // screen stops the texts, and the area beside a narrow screen does not let the screen hold more names. A node
  // farther than NAME_REACH does not count and has no name, also when its name is long.
  const beside = (on, off, px) => ({ ...crowd(on + off), names: Array(on + off).fill('n'.repeat(60)), x: Array.from({ length: on + off }, (_, i) => i < on ? v.x : v.x + (px - 400) / v.k) })
  const near = page.draw(beside(most, mostBeside, -NAME_REACH), v, { nodes: [], edges: [] })
  assert.deepEqual([near.result, near.texts.length], [{ kind: 'drawn' }, most + mostBeside], 'each part at its limit, the nodes beside the screen NAME_REACH left of it')
  assert.deepEqual(page.draw(beside(0, mostBeside + 1, -5), v, { nodes: [], edges: [] }).result, { kind: 'tooMany' }, 'a dense part 5 px left of the screen, and no node on it')
  assert.deepEqual(page.draw(beside(most + 1, 0, 0), v, { nodes: [], edges: [] }).result, { kind: 'tooMany' }, 'one node more than the limit of the screen, and no node beside it')
  const sides = page.draw({ ...crowd(mostBeside), x: Array.from({ length: mostBeside }, (_, i) => v.x + ((i % 2 ? -5 : 805) - 400) / v.k) }, v, { nodes: [], edges: [] })
  assert.deepEqual([sides.result, sides.texts.length], [{ kind: 'drawn' }, mostBeside], 'the two sides share one limit')
  const past = page.draw(beside(most, 50, -NAME_REACH - 1), v, { nodes: [], edges: [] })
  assert.deepEqual([past.result, past.texts.length], [{ kind: 'drawn' }, most], '50 nodes past NAME_REACH do not count and have no name')
  const fromFar = page.draw({ ...G, centers: [v.x - 1, v.y - 1, v.x + 1, v.y + 1] }, v, { nodes: [], edges: [] })
  assert.deepEqual([fromFar.result, fromFar.texts], [{ kind: 'tooMany' }, []])
})

test('a name shows while its node is at most NAME_REACH left or right of the screen, and while its text is not above or below it', () => {
  const page = pageLabels(), { NAME_REACH, LABEL_HALF } = page.consts
  const v = { x: 0, y: 0, k: 2, w: 800, h: 600, dpr: 1 }, R = 5, textTop = R * v.k + 4, half = NAME_REACH, drop = textTop + 2 * LABEL_HALF
  const shown = (px, py) => {
    const G = { ids: ['n'], names: ['abcd'], x: [(px - 400) / v.k], y: [(300 - py) / v.k], radius: [R], centers: [-1e4, -1e4, 1e4, 1e4], titles: [], pairs: [], curves: 0 }
    return page.draw(G, v, { nodes: [], edges: [] }).texts.map(t => t.slice(0, 3))
  }
  const at = (px, py) => [['abcd', px, py + textTop + LABEL_HALF]]
  for (const [px, py, why] of [[400, 300, 'on the screen'], [400, -drop + 1, 'above the screen, with the lower side of its text on it'], [-half, 300, 'NAME_REACH left of the screen'],
    [800 + half, 300, 'NAME_REACH right of the screen'], [400, 600, 'at the lower side']]) assert.deepEqual(shown(px, py), at(px, py), `a node ${why}`)
  for (const [px, py, why] of [[400, -drop - 1, 'above the screen by more than its text'], [-half - 1, 300, 'left of the screen by more than NAME_REACH'], [800 + half + 1, 300, 'right of the screen by more'],
    [400, 601, 'below the screen: its name is below it']]) assert.deepEqual(shown(px, py), [], `a node ${why}`)
})

test('the names show only at a zoom where each node has a room of NAME_ROOM px on each side, at each place of the camera and in each window', () => {
  const page = pageLabels(), { NAME_ROOM } = page.consts, none = { nodes: [], edges: [] }
  // One node is at the center of the screen, and each other node is off the screen. At a zoom of 2, centers in a box of
  // 300 by 200 units are 600 by 400 px: the room of a grid of 7 by 5 nodes that are NAME_ROOM (100 px) apart.
  assert.equal(NAME_ROOM, 100)
  const v = { x: 0, y: 0, k: 2, w: 800, h: 600, dpr: 1 }, box = [-150, -100, 150, 100], fit = 7 * 5
  const graph = (n, centers) => ({ ids: Array.from({ length: n }, (_, i) => i), names: Array.from({ length: n }, (_, i) => `${i}`), x: Array.from({ length: n }, (_, i) => i ? 1e6 : 0),
    y: Array(n).fill(0), radius: Array(n).fill(-1), centers, titles: [], pairs: [], curves: 0 })
  const kind = (n, centers, cam = v) => page.draw(graph(n, centers), cam, none).result.kind
  assert.equal(kind(fit, box), 'drawn', 'as many nodes as the box of the centers has room for')
  assert.equal(kind(fit + 1, box), 'tooMany', 'one more node, though only one node is on the screen')
  for (const [x, y] of [[100, 0], [0, -75], [5000, 5000]]) assert.equal(kind(fit + 1, box, { ...v, x, y }), 'tooMany', `the same after a pan to (${x}, ${y})`)
  for (const [w, h] of [[390, 844], [2560, 1440]]) {
    assert.equal(kind(fit, box, { ...v, w, h }), 'drawn', `the same in a window of ${w} by ${h}`)
    assert.equal(kind(fit + 1, box, { ...v, w, h }), 'tooMany', `the same in a window of ${w} by ${h}`)
  }
  assert.equal(kind(fit + 1, box, { ...v, k: 2.05 }), 'drawn', 'a zoom in gives each node more room')
  assert.equal(kind(2, box, { ...v, k: 0.01 }), 'tooMany', 'a view of two nodes from far')
  // Nodes on one line: 5 nodes that are 100 px apart are on a line of 400 px.
  assert.equal(kind(5, [0, -100, 0, 100]), 'drawn', 'a vertical line')
  assert.equal(kind(6, [0, -100, 0, 100]), 'tooMany')
  assert.equal(kind(5, [-100, 0, 100, 0]), 'drawn', 'a horizontal line')
  assert.equal(kind(6, [-100, 0, 100, 0]), 'tooMany')
  assert.equal(kind(1, [7, 7, 7, 7], { ...v, k: 0.001 }), 'drawn', 'one node shows its name at each zoom')
  assert.equal(kind(2, [7, 7, 7, 7]), 'tooMany', 'two nodes at one point')
  assert.equal(kind(0, [0, 0, 0, 0]), 'drawn', 'a view with no node')
  // A grid of 60 by 60 nodes that are 101 units apart is larger than each window. The limit of the count grows with
  // the window, so the room decides, at the center of the grid, at its side and at its corner.
  const grid = { ids: [], names: [], x: [], y: [], radius: [], centers: [0, 0, 59 * 101, 59 * 101], titles: [], pairs: [], curves: 0 }
  for (let i = 0; i < 3600; i++) { grid.ids.push(i); grid.names.push(`${i}`); grid.x.push(101 * (i % 60)); grid.y.push(101 * Math.floor(i / 60)); grid.radius.push(-1) }
  for (const [w, h] of [[390, 844], [1280, 800], [2560, 1440], [3840, 2160]]) for (const [x, y] of [[2980, 2980], [5, 2980], [0, 0]]) {
    assert.equal(page.draw(grid, { x, y, k: 1, w, h, dpr: 1 }, none).result.kind, 'drawn', `a window of ${w} by ${h} at (${x}, ${y})`)
    assert.equal(page.draw(grid, { x, y, k: 0.98, w, h, dpr: 1 }, none).result.kind, 'tooMany', `the same from a little farther`)
  }
})

test('the label pass and marks() give the same texts and marks as a plain form that makes arrays, on random views', () => {
  const page = pageLabels(), C = page.consts
  const { endPx, gapPx, bendStepPx, edgeHidden, loopFar } = pageFns(['endPx', 'gapPx', 'bendStepPx', 'edgeHidden', 'loopReachPx', 'arrowPx', 'headPx', 'loopFar'])
  // The curve, the mark and the label pass as the page had them before #187: an array for each point, Math.hypot,
  // and the screen test last. They share no curve math with cut, cub and markInto of the page.
  const bez = (p, t) => { const u = 1 - t, w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t]; return [0, 1].map(j => p.reduce((sum, q, i) => sum + w[i] * q[j], 0)) }
  const trimmed = (A, B, ra, rb, slot, n, room) => {
    const dx = B[0] - A[0], dy = B[1] - A[1], len = Math.hypot(dx, dy), nv = len > 0 ? [-dy / len, dx / len] : [0, 1]
    const free = Math.max(0, len - ra - rb), o = (slot * bendStepPx(free, n) + room) / 0.75
    const p = [A, [A[0] + dx / 3 + nv[0] * o, A[1] + dy / 3 + nv[1] * o], [A[0] + 2 * dx / 3 + nv[0] * o, A[1] + 2 * dy / 3 + nv[1] * o], B]
    const t0 = (ra + gapPx(free, endPx(ra))) / Math.max(3 * Math.hypot(p[1][0] - A[0], p[1][1] - A[1]), 1e-3)
    const t1 = 1 - (rb + gapPx(free, endPx(rb))) / Math.max(3 * Math.hypot(B[0] - p[2][0], B[1] - p[2][1]), 1e-3)
    const e0 = bez(p, t0), e1 = bez(p, t1)
    return { p, t0, t1, hidden: t1 <= t0 || edgeHidden(Math.hypot(e1[0] - e0[0], e1[1] - e0[1])) }
  }
  const markAt = (A, B, ra, rb) => {
    const dx = B[0] - A[0], dy = B[1] - A[1], len = Math.hypot(dx, dy)
    if (!(len > 0)) return [A[0], A[1], 1, 0]
    const s = (ra + len - rb) / 2 / len
    return [A[0] + dx * s, A[1] + dy * s, -dy / len, dx / len]
  }
  const plain = (G, v, picked) => {
    const screenOf = i => [v.w / 2 + (G.x[i] - v.x) * v.k, v.h / 2 - (G.y[i] - v.y) * v.k], on = (x, y) => x >= 0 && y >= 0 && x <= v.w && y <= v.h
    const rim = i => G.radius[i] < 0 ? C.pointSize(v.k) / 2 : G.radius[i] * v.k, scaled = i => [G.x[i] * v.k, G.y[i] * v.k]
    const hide = Array(G.curves).fill(0), list = []
    for (const p of G.pairs) {
      const hidden = p.links.filter(e => trimmed(scaled(e.a), scaled(e.b), rim(e.a), rim(e.b), e.slot, e.n, e.room * v.k).hidden)
      for (const e of hidden) hide[e.ci] = 1
      if (hidden.length) list.push({ p, hidden })
    }
    const any = picked.nodes.length + picked.edges.length > 0, nodes = new Set(picked.nodes.map(id => G.ids.indexOf(id))), edges = new Set(picked.edges.map(id => G.hit.id.indexOf(id)))
    const texts = [], say = (text, x, y, lit, align = 'center') => { texts.push([text, x, y, any && !lit ? C.DIM : 1, align]) }
    // The work that the page can leave out. A curve: when the box of its two ends, made larger by bendPad, is off
    // the screen. The width of a text: when the ray from the place of a text of no width, along the direction that
    // the width moves it, does not go through the screen.
    let measures = 0, plainMeasures = 0, cuts = 0
    const rayOn = (x, y, ux, uy) => {
      let from = 0, to = Infinity
      for (const [at, step, size] of [[x, ux, v.w], [y, uy, v.h]]) {
        if (step === 0) { if (at < 0 || at > size) return false; continue }
        const enter = (step > 0 ? -at : size - at) / step, leave = (step > 0 ? size - at : -at) / step
        from = Math.max(from, enter); to = Math.min(to, leave)
      }
      return from <= to
    }
    const named = (i, x, y) => { const top = y + Math.max(6, G.radius[i] * v.k + 4); return x >= -C.NAME_REACH && x <= v.w + C.NAME_REACH && y <= v.h && top + 2 * C.LABEL_HALF >= 0 }
    for (let i = 0; i < G.ids.length; i++) { const [x, y] = screenOf(i); if (named(i, x, y)) say(G.names[i], x, y + Math.max(6, G.radius[i] * v.k + 4) + C.LABEL_HALF, nodes.has(i), 'center') }
    for (const [a, b, slot, n, room, loop, width, text, ci, directed, i] of G.titles) {
      if (hide[ci]) continue
      const [ax, ay] = screenOf(a), [bx, by] = screenOf(b)
      let px, py
      if (loop < 0) {
        const c = trimmed([ax, -ay], [bx, -by], rim(a), rim(b), slot, n, room * v.k), [x, y] = bez(c.p, (c.t0 + c.t1) / 2)
        px = x; py = -y
        // The bend of a curve is at most BEND for each slot and its room, and the inner points are 1 / 0.75 of it out.
        const pad = (Math.abs(slot) * C.BEND + Math.abs(room * v.k)) / 0.75 + 1
        if (Math.max(ax, bx) + pad >= 0 && Math.min(ax, bx) - pad <= v.w && Math.max(ay, by) + pad >= 0 && Math.min(ay, by) - pad <= v.h) cuts++
      } else {
        const reach = loopFar(rim(a), Math.max(width * v.k, 1), directed), x = ax + reach * Math.cos(loop), y = ay - reach * Math.sin(loop)
        const len = Math.hypot(x - ax, y - ay) || 1, ux = (x - ax) / len, uy = (y - ay) / len
        const out = width * v.k / 2 + 4 + Math.abs(ux) * 10 * text.length / 2 + Math.abs(uy) * C.LABEL_HALF
        const base = width * v.k / 2 + 4 + Math.abs(uy) * C.LABEL_HALF
        px = x + ux * out; py = y + uy * out; plainMeasures++
        if (rayOn(x + ux * base, y + uy * base, ux, uy)) measures++
      }
      if (on(px, py)) say(text, px, py, edges.has(i))
    }
    for (const { p, hidden } of list) {
      const text = hidden.length === 1 && hidden[0].look.has('title') ? hidden[0].look.get('title') : `+${hidden.length}`
      let [x, y, ux, uy] = markAt(screenOf(p.a), screenOf(p.b), rim(p.a), rim(p.b))
      if (G.x[p.a] === G.x[p.b] && G.y[p.a] === G.y[p.b]) { ux = 0; uy = -1 } else if (uy > 0 || (uy === 0 && ux < 0)) { ux = -ux; uy = -uy }
      const out = C.MARK / 2 + C.HALO + 2 + Math.abs(ux) * 10 * text.length / 2 + Math.abs(uy) * C.LABEL_HALF
      const base = C.MARK / 2 + C.HALO + 2 + Math.abs(uy) * C.LABEL_HALF
      if (rayOn(x + ux * base, y + uy * base, ux, uy)) measures++
      x += ux * out; y += uy * out; plainMeasures++
      if (on(x, y)) say(text, x, y, hidden.some(e => edges.has(e.i)))
    }
    return { texts, hide, measures, plainMeasures, cuts, col: list.flatMap(({ p, hidden }) => hidden.length === 1 ? hidden[0].color : p.color), ab: list.flatMap(({ p }) => [G.x[p.a], G.y[p.a], G.x[p.b], G.y[p.b]].map(Math.fround)), r: list.flatMap(({ p }) => [G.radius[p.a], G.radius[p.b]].map(Math.fround)) }
  }
  let seed = 187
  const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const pick = list => list[Math.floor(rnd() * list.length)]
  let texts = 0, marksSeen = 0, saved = 0, curves = 0, noCurve = 0
  for (let round = 0; round < 1500; round++) {
    // Nodes: discs of unequal radius and points, some at one position or on one line.
    const n = 2 + Math.floor(rnd() * 20), span = pick([5, 50, 400, 4000]), x = [], y = [], radius = []
    for (let i = 0; i < n; i++) {
      x.push((rnd() - 0.5) * span); y.push((rnd() - 0.5) * span); radius.push(rnd() < 0.4 ? -1 : rnd() * pick([0.5, 5, 40]))
      if (i && rnd() < 0.15) { x[i] = x[i - 1]; y[i] = y[i - 1] } else if (i && rnd() < 0.1) x[i] = x[i - 1]; else if (i && rnd() < 0.1) y[i] = y[i - 1]
    }
    // Edges: groups of parallel edges in both directions with rooms and widths, and loops in each direction. Each
    // edge has an index (i) that is not the index of its curve (ci).
    const titles = [], pairs = new Map(), ids = []
    let ci = 0
    for (let g = 0; g < n; g++) {
      const a = Math.floor(rnd() * n), b = rnd() < 0.25 ? a : Math.floor(rnd() * n), key = `${Math.min(a, b)} ${Math.max(a, b)}`
      if (a !== b && pairs.has(key)) continue
      const count = a === b ? 1 : 1 + Math.floor(rnd() * 5)
      for (let q = 0; q < count; q++) {
        const from = rnd() < 0.5 ? a : b, to = from === a ? b : a, slot = q - (count - 1) / 2, room = a === b ? 0 : pick([0, (rnd() - 0.5) * 20]), loop = a === b ? rnd() * 2 * Math.PI : -1
        const width = rnd() < 0.5 ? 0 : rnd() * 8, i = 2 * ci + 1, look = new Map(rnd() < 0.7 ? [['title', 'T'.repeat(1 + Math.floor(rnd() * 40))]] : [])
        ids[i - 1] = `line${ci}`; ids[i] = `e${ci}`
        if (look.has('title')) titles.push([from, to, slot, count, room, loop, width, look.get('title'), ci, rnd() < 0.5, i])
        if (a !== b) {
          if (!pairs.has(key)) pairs.set(key, { a: Math.min(a, b), b: Math.max(a, b), color: [1, 2, 3, 4], links: [] })
          pairs.get(key).links.push({ a: from, b: to, i, slot, n: count, room, color: [5, 6, 7, 8], look, ci })
        }
        ci++
      }
    }
    const G = { ids: x.map((_, i) => `n${i}`), names: x.map((_, i) => `N${i}`), x, y, radius, centers: [-1e9, -1e9, 1e9, 1e9], titles, pairs: [...pairs.values()], curves: ci, hit: { id: ids } }
    for (let frame = 0; frame < 4; frame++) {
      const k = pick([0.05, 0.3, 1, 3, 10, 60]), c = Math.floor(rnd() * n), w = pick([400, 800]), h = pick([300, 600])
      const dpr = pick([1, 2]), v = { x: x[c] + (rnd() - 0.5) * w * 1.3 / k, y: y[c] + (rnd() - 0.5) * h * 1.3 / k, k, w, h, dpr }
      const picked = pick([{ nodes: [], edges: [] }, { nodes: [], edges: [] }, { nodes: ['n0'], edges: [] }, { nodes: [], edges: ['e0'] }, { nodes: ['n0', 'n1'], edges: ['e0', 'e2', 'line1'] }])
      const got = page.draw(G, v, picked), exp = plain(G, v, picked), note = `round ${round}, frame ${frame}`
      assert.deepEqual(got.result, { kind: 'drawn' })
      sameTexts(got.texts, exp.texts, note)
      assert.deepEqual(got.buffers.get('hide'), exp.hide, `${note}: the hide flags`)
      assert.deepEqual(got.buffers.get('ab'), exp.ab, `${note}: the ends of the marks`)
      assert.deepEqual(got.buffers.get('r'), exp.r, `${note}: the radii of the marks`)
      assert.deepEqual(got.buffers.get('col'), exp.col, `${note}: the colors of the marks`)
      assert.deepEqual(got.halos, got.texts.map(t => t.slice(0, 4)), `${note}: the halo of each text, under it and with its alpha`)
      assert.deepEqual(got.scale, [dpr, 0, 0, dpr, 0, 0], `${note}: the texts are in CSS px`)
      assert.equal(got.measured.length, exp.measures, `${note}: the page measures only a text whose ray goes through the screen`)
      assert.equal(got.cuts, exp.cuts, `${note}: the page makes a curve only for a title whose box is on the screen`)
      texts += exp.texts.length; marksSeen += exp.ab.length / 4; saved += exp.plainMeasures - exp.measures; curves += exp.cuts
      noCurve += G.titles.filter(t => t[5] < 0 && !exp.hide[t[8]]).length - exp.cuts
    }
  }
  // The views are not empty of the cases that the comparison is for.
  assert.ok(texts > 20000 && marksSeen > 2000 && saved > 2000 && curves > 2000 && noCurve > 2000, `${texts} texts, ${marksSeen} marks, ${saved} texts not measured, ${curves} curves made and ${noCurve} not made`)
})

test('a look with no field or with only a color keeps an edge a plain line; a width or a title makes a curve', () => {
  const { plainLook } = pageFns(['plainLook'])
  const look = (...pairs) => new Map(pairs)
  assert.deepEqual([look(), look(['color', '#f00'])].map(plainLook), [true, true])
  assert.deepEqual([look(['width', 0]), look(['title', 't']), look(['color', '#f00'], ['width', 2]), look(['color', '#f00'], ['title', 't'])].map(plainLook), [false, false, false, false])
})

test('a curved edge with no color has the final alpha of a plain GL line, which dims in a large view', () => {
  const { plainEdge } = pageFns(['lineAlpha', 'plainEdge'])
  // A line: the alpha of its vertex (230 for a node with no color look) times 0.5, or 0.25 above 50000 edges.
  assert.deepEqual(plainEdge([10, 20, 30, 230], 10), [10, 20, 30, 115])
  assert.deepEqual(plainEdge([10, 20, 30, 230], 50001), [10, 20, 30, 58])
  assert.deepEqual(plainEdge([10, 20, 30, 128], 10), [10, 20, 30, 64], 'a node color with its own alpha')
})

function pageMarks() {
  const { html, consts } = pageSource()
  const line = re => re.exec(html)[0]
  const fns = ['endPx', 'gapPx', 'bendStepPx', 'edgeHidden', 'cub', 'cut', 'pushTick', 'marks'].map(name => new RegExp(`^function ${name}\\([^)]*\\) \\{(?:.*\\}|\\n[\\s\\S]*?\\n\\})$`, 'm').exec(html)[0])
  return new Function('env', `${consts}
const devicePixelRatio = 1, gl = { ARRAY_BUFFER: 1, bindBuffer() {}, bufferData() {} }, tickAb = 0, tickR = 0, tickCol = 0, curveHide = 0
let marked = null, G = null, calls = 0
const cam = { x: 0, y: 0, k: 1 }, performance = { now: () => calls++ % 2 ? env.cost : 0 }
const setTimeout = f => (env.timer = f, ++env.timers), clearTimeout = () => { env.timer = null }, dirty = () => env.dirty++
${line(/^let marksMs.*$/m)}
${line(/^const pointSize = .*$/m)}
${line(/^const rim = .*$/m)}
${line(/^const CUT = .*$/m)}
${fns.join('\n')}
return { marks: fresh => marks({ k: cam.k, dpr: devicePixelRatio }, fresh), cam, set: g => { G = g }, get hide() { return [...marked.hide] } }`)
}

test('only marks() decides whether an edge hides, and a slow pass waits until the zoom has stopped', () => {
  const env = { cost: 1, timer: null, timers: 0, dirty: 0 }
  const m = pageMarks()(env)
  // Pair 0: two discs of radius 1 with centers 3 apart, which hide their edge at a zoom of 2 and show it at 10.
  // Pair 1: far apart, always shown. Each link has the index of its curve (ci).
  const link = (a, b, ci) => ({ a, b, slot: 0, n: 1, room: 0, color: [1, 2, 3, 4], look: new Map(), ci })
  m.set({ x: [0, 3, 0, 100], y: [0, 0, 50, 50], radius: [1, 1, 1, 1], curves: 2,
    pairs: [{ a: 0, b: 1, color: [0, 0, 0, 0], links: [link(0, 1, 0)] }, { a: 2, b: 3, color: [0, 0, 0, 0], links: [link(2, 3, 1)] }] })
  m.cam.k = 2; assert.equal(m.marks(), 1); assert.deepEqual(m.hide, [1, 0])
  m.cam.k = 10; assert.equal(m.marks(), 0); assert.deepEqual(m.hide, [0, 0], 'a fast pass runs on each frame of a zoom')
  env.cost = 10
  m.cam.k = 2; assert.equal(m.marks(), 1); assert.deepEqual(m.hide, [1, 0], 'the last pass was fast, so this one runs')
  m.cam.k = 10; assert.equal(m.marks(), 1); assert.deepEqual(m.hide, [1, 0], 'the last pass was slow: the zoom keeps its result')
  assert.equal(env.timers, 1)
  m.marks(); assert.equal(env.timers, 1, 'a frame with the same zoom (a pan) does not move the end of the rest')
  m.cam.k = 12; m.marks(); assert.equal(env.timers, 2, 'a new zoom does')
  env.timer(); assert.equal(env.dirty, 1, 'the end of the rest asks for a frame')
  assert.equal(m.marks(), 0); assert.deepEqual(m.hide, [0, 0], 'and that frame runs the pass')
  // cam.render asks for a fresh pass: it must not draw the marks of another zoom.
  m.cam.k = 2; assert.equal(m.marks(), 0, 'the last pass was slow: the zoom keeps its result')
  assert.equal(m.marks(true), 1); assert.deepEqual(m.hide, [1, 0], 'a fresh pass runs at once')
})

test('the hit test gives no click to a plain line between two points that touch', () => {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  const consts = [...html.matchAll(/^const [A-Z][A-Z_]* = [^\n`]*$/gm)].map(m => m[0]).filter(l => /= *[-\d.]/.test(l) && !/[({]/.test(l.replace(/\/\/.*/, ''))).join('\n')
  const names = ['endPx', 'gapPx', 'bendStepPx', 'loopReachPx', 'arrowPx', 'headPx', 'edgeHidden', 'cub', 'cut', 'bez', 'tan', 'trimmed', 'markInto', 'markAt', 'edgeCurve', 'edgeHead', 'headCorners', 'inTriangle', 'edgeLine', 'segDist', 'hitTest']
  const fns = names.map(name => new RegExp(`^function ${name}\\([^\\n]*\\) \\{(?:.*\\}|\\n[\\s\\S]*?\\n\\})$`, 'm').exec(html)[0]).join('\n')
  const more = [...html.match(/^const (screenOf|pointSize) = .*$/gm), ...[...html.matchAll(/^const \w+ = .*new Float64Array.*$/gm)].map(m => m[0])].join('\n')
  const hitTest = new Function(`${consts}\n${more}\n${fns}\nreturn hitTest`)()
  // Two points at zoom 24, each with a radius of 7 px, px apart on the screen, and one plain line. The click is at the
  // middle of the line, y px beside it. The view is 800 by 600, so its middle is (400, 300).
  const kind = (px, y) => {
    const scene = { ends: [[0, 1]], ci: [-1], x: [0, px / 24], y: [0, 0], radius: [-1, -1], shape: [[0, 0, 1]], loops: [-1], spreads: [0], width: [0], directed: [false] }
    return hitTest(scene, { x: 0, y: 0, k: 24, w: 800, h: 600, dpr: 1 }, [], 400 + px / 2, 300 + y)?.kind
  }
  assert.equal(kind(100, 0.2), 'edge', 'a line with a drawn part takes a click on it')
  // The two points touch. 0.2 px beside the place where they touch, the click is outside both points.
  assert.equal(kind(14, 0.2), 'node', 'no drawn part: the node takes the click')
  assert.equal(kind(13.98, 0.4), 'node', 'the points overlap by less than the width of a line')
})
