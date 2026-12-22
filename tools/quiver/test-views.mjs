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
  assert.deepEqual(d.nodes, [['a', 'P', 1, 2, []], ['b', null, null, null, []]])
  assert.deepEqual(d.edges, [[0, 1, null, 'ab', [], 'directed']], 'only the edge whose two ends are in the view')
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
  assert.deepEqual(s.drawView(v).edges, [[0, 1, null, 'ab', [], 'directed']], 'the edge a -> b of its version')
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
  assert.deepEqual(s.drawView(w).edges, [[0, 1, null, 'ab', [], 'directed']])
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
  assert.deepEqual(s.drawView(w).edges.map(e => e[3]), ['ab', 'bc'])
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
  assert.deepEqual(s.drawView(w).edges.map(e => e[3]), ['ab'])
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
  assert.deepEqual(s.drawView(w).edges.map(e => e[3]), ['ab'])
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
  assert.deepEqual(s.drawView(v).edges, [[0, 1, null, 'bc', [], 'directed']])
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
  assert.deepEqual(s.drawView(v).nodes, [['a', null, null, null, [['radius', 2]]]])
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

test('the screen terms of the page are px at any zoom, and give way to a short free span', () => {
  const { GAP, BEND, LOOP, GAP_CAP, BEND_CAP, LOOP_SIZE } = pageConsts()
  const { gapPx, bendStepPx, loopReachPx } = pageFns(['gapPx', 'bendStepPx', 'loopReachPx'])
  assert.equal(gapPx(500), GAP, 'a long edge keeps the whole gap')
  assert.equal(gapPx(5), GAP_CAP * 5, 'a short edge: the gap is a part of the free span, so the edge stays')
  assert.equal(gapPx(0), 0)
  assert.equal(bendStepPx(500, 3), BEND)
  assert.equal(bendStepPx(20, 3), BEND_CAP * 20 / 2, 'the whole spread of a group is a part of the free span')
  assert.equal(bendStepPx(500, 1), 0, 'an edge alone does not bend')
  assert.equal(loopReachPx(10), LOOP, 'a small node gets the smallest loop')
  assert.equal(loopReachPx(1000), LOOP_SIZE * 1000, 'a large node gets a loop of a part of its radius')
})

// The shaders of page.html as the page builds them, from the constants of the page.
function pageShaders(vals) {
  const { html, consts } = pageSource(vals)
  const src = name => new RegExp(`^const ${name} = (\`#version[\\s\\S]*?\`)$`, 'm').exec(html)[1]
  return new Function(`${consts}\nreturn { CURVE_VS: ${src('CURVE_VS')}, TICK_VS: ${src('TICK_VS')} }`)()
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
  const other = { GAP: 3.5, GAP_CAP: 0.15, BEND: 11, BEND_CAP: 0.35, LOOP: 13, LOOP_SIZE: 0.75, MARK: 5.5, MARK_W: 1.25 }
  const fns = ['gapPx', 'bendStepPx', 'loopReachPx']
  for (const vals of [{}, other]) {
    const { CURVE_VS, TICK_VS } = pageShaders(vals), page = pageFns(fns, vals), c = { ...pageConsts(), ...vals }
    const gl = Object.fromEntries(fns.map(f => [f, glslFn(CURVE_VS, f)]))
    for (const dpr of [1, 2, 3]) for (const v of [0, 1, 4, 9.5, 20, 31, 80, 500]) {
      const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}(${v}) at dpr ${dpr} with ${JSON.stringify(vals)}: GLSL ${a}, page ${b}`)
      close(gl.gapPx(v * dpr, dpr), dpr * page.gapPx(v), 'gapPx')
      close(gl.loopReachPx(v * dpr, dpr), dpr * page.loopReachPx(v), 'loopReachPx')
      for (const n of [1, 2, 5]) close(gl.bendStepPx(v * dpr, n, dpr), dpr * page.bendStepPx(v, n), `bendStepPx n ${n}`)
    }
    // A loop cuts at the rim and a gap of GAP, with no cap. A mark is MARK long and MARK_W wide.
    assert.ok(CURVE_VS.includes(`cut = ra + ${c.GAP.toFixed(2)} * dpr`), `the loop of CURVE_VS uses GAP, with ${JSON.stringify(vals)}`)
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
  const { markAt } = pageFns(['markAt'])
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

test('the page hides an edge whose drawn part is shorter than MIN_EDGE, and marks the pair at the contact of the rims', () => {
  const { trimmed, markAt } = pageFns(['gapPx', 'bendStepPx', 'edgeHidden', 'bez', 'trimmed', 'markAt'])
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
  const fns = ['gapPx', 'bendStepPx', 'edgeHidden', 'bez', 'trimmed', 'marks'].map(name => new RegExp(`^function ${name}\\([^)]*\\) \\{(?:.*\\}|\\n[\\s\\S]*?\\n\\})$`, 'm').exec(html)[0])
  return new Function('env', `${consts}
const devicePixelRatio = 1, gl = { ARRAY_BUFFER: 1, bindBuffer() {}, bufferData() {} }, tickAb = 0, tickR = 0, tickCol = 0, curveHide = 0
let marked = null, G = null, calls = 0
const cam = { x: 0, y: 0, k: 1 }, performance = { now: () => calls++ % 2 ? env.cost : 0 }
const setTimeout = f => (env.timer = f, ++env.timers), clearTimeout = () => { env.timer = null }, dirty = () => env.dirty++
${line(/^let marksMs.*$/m)}
${line(/^const pointSize = .*$/m)}
${line(/^const rim = .*$/m)}
${fns.join('\n')}
return { marks, cam, set: g => { G = g }, get hide() { return [...marked.hide] } }`)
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
})
