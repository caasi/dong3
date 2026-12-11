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
const { openStore, drawChange } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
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
  assert.deepEqual(d.nodes, [['a', 'P', 1, 2], ['b', null, null, null]])
  assert.deepEqual(d.edges, [[0, 1, null, 'ab']], 'only the edge whose two ends are in the view')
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
  assert.deepEqual(s.drawView(v).edges, [[0, 1, null, 'ab']], 'the edge a -> b of its version')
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
  assert.deepEqual(s.drawView(w).edges, [[0, 1, null, 'ab']])
  s.undo()
  assert.deepEqual(s.nodes('G').map(n => n.id), ['a', 'b', 'c'], 'the task rolled back')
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
  assert.deepEqual(s.drawView(v).edges, [[0, 1, null, 'bc']])
  done()
})

test('a view name moves like a branch, and undo moves it back', () => {
  const { s, done } = fresh()
  sample(s)
  const v1 = s.task('v1', () => { const v = s.makeView('G', { ids: ['a'] }); s.nameView('G', 'main', v); return v })
  assert.equal(s.viewOf('G', 'main'), v1)
  const v2 = s.task('v2', () => { const v = s.makeView('G', { ids: ['a', 'b'] }); s.nameView('G', 'main', v); return v })
  assert.equal(s.viewOf('G', 'main'), v2)
  assert.deepEqual(s.names('G'), [{ name: 'main', view: v2 }])
  assert.equal(s.undo('G'), 'v2')
  assert.equal(s.viewOf('G', 'main'), v1, 'the name is back on v1')
  assert.deepEqual(s.viewNodes(v2).map(r => r[0]), ['a', 'b'], 'the undo does not remove v2')
  assert.deepEqual(names(s.history('G')), ['sample', 'v1', 'v2', 'undo v2'])
  assert.equal(s.undo('G'), 'v1')
  assert.equal(s.viewOf('G', 'main'), null, 'the name is gone')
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

test('the head of a name, and the names that moved after a version, for the pages', () => {
  const { s, done } = fresh()
  sample(s)
  const since = s.history().at(-1).version
  const v = s.task('v', () => { const w = s.makeView('G'); s.nameView('G', 'main', w); return w })
  const h = s.nameHead('G', 'main')
  assert.equal(h.view, v)
  assert.ok(h.moved > since)
  assert.equal(s.nameHead('G', 'other'), null)
  s.undo('G')
  const gone = s.nameHead('G', 'main')
  assert.equal(gone.view, null, 'an undo removed the name')
  assert.ok(gone.moved > h.moved)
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

// The functions byId and applied of page.html: the page shows d, and applies a change to it.
function pageApplied(d) {
  const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
  const fn = name => new RegExp(`^function ${name}\\(\\w\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(html)[0]
  return new Function('d', `${fn('byId')}\n${fn('applied')}\nconst D = byId(d)\nreturn applied`)(d)
}
const byId = d => ({ nodes: d.nodes, edges: d.edges.map(([a, b, label, id]) => [d.nodes[a][0], d.nodes[b][0], label, id]).sort((x, y) => x[3] < y[3] ? -1 : 1) })

test('a page that applies the change from one view to another draws the second view', () => {
  const { s, done } = fresh()
  sample(s)
  const views = [
    s.task('v1', () => s.makeView('G', { ids: ['a', 'b'], positions: [['a', 1, 2]] })),
    s.task('v2', () => s.makeView('G', { ids: ['a', 'b', 'c'], positions: [['a', 3, 2], ['c', 0, 0]] })),
    s.task('v3', () => s.makeView('G', { ids: ['b', 'c'] })),
    s.task('v4', () => s.makeView('G', { ids: [] })),
  ]
  s.task('more', () => { s.addNodes('G', [{ id: 'd', labels: ['Q'] }]); s.addEdges('G', [{ id: 'cd', src: 'c', tgt: 'd' }, { id: 'da', src: 'd', tgt: 'a' }]) })
  views.push(s.task('v5', () => s.makeView('G', { ids: ['a', 'c', 'd'], positions: [['d', 5, 5]] })))
  s.task('less', () => s.removeNodes('G', ['b']))
  views.push(s.task('v6', () => s.makeView('G', { ids: ['a', 'c', 'd'] })))
  for (const v of views) for (const w of views) {
    const da = s.drawView(v), db = s.drawView(w)
    assert.deepEqual(byId(pageApplied(da)(drawChange(da, db))), byId(db), `${v} -> ${w}`)
  }
  done()
})
