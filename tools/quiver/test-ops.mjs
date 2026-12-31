#!/usr/bin/env node
// Checks the ops of the eDSL (plugins/quiver/server/ops.mjs): CSV, import, filters, views and layout.
// Usage: node --test tools/quiver/test-ops.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
const ops_module = await import(path.join(REPO, 'plugins/quiver/server/ops.mjs'))
const { makeOps, parseCsv, forceLayout, layoutBeside, some, none, SELECTION_MAX } = ops_module
const { DatabaseSync } = await import('node:sqlite')

const who = { session: 'session-1' }
function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ops-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  const cam = { open: 0, pages: () => [], fly: (p, target) => { cam.flew = target; return { pages: 0 } }, go: () => ({ pages: 0 }), viewport: () => cam.open ? some({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }) : none,
    snapshot: async (at, { session }) => ({ kind: 'noPage', session }), render: async () => ({ kind: 'noPage' }) }
  cam.selection = () => [{ session: 's', view: 1, nodes: ['a'], edges: [] }]
  cam.select = (p, o) => { cam.selected = o; return [{ session: o.session, view: 1, ...o.items }] }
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
    ops['g.addGraph']('/g/G')
    assert.deepEqual(await ops['io.importCsv']('/g/G', { nodes: { path: path.join(dir, 'n.csv'), label: 'kind' }, edges: { path: path.join(dir, 'e.csv'), src: 'from', tgt: 'to', label: 'type' } }), { nodes: 3, edges: 4 })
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

// The numbers of a layout: the distance from each node to its nearest node, and the nodes near the lines of a grid.
function layoutNumbers(pos, cell = 20) {
  const near = new Map(), key = (a, b) => a * 1e6 + b, c = 4
  pos.forEach(([, x, y], i) => { const k = key(Math.floor(x / c), Math.floor(y / c)); (near.get(k) ?? near.set(k, []).get(k)).push(i) })
  const nearest = pos.map(([, x, y], i) => {
    let best = Infinity
    for (let ring = 0; best > (ring - 1) * c; ring++) for (let ox = -ring; ox <= ring; ox++) for (let oy = -ring; oy <= ring; oy++) {
      if (Math.max(Math.abs(ox), Math.abs(oy)) !== ring) continue
      for (const j of near.get(key(Math.floor(x / c) + ox, Math.floor(y / c) + oy)) ?? []) if (j !== i) best = Math.min(best, Math.hypot(x - pos[j][1], y - pos[j][2]))
    }
    return best
  }).sort((a, b) => a - b)
  const mod = v => ((v % cell) + cell) % cell, onLine = v => mod(v) < 2 || mod(v) > cell - 2
  return {
    at: p => nearest[Math.floor(nearest.length * p)],
    onLinesX: pos.filter(([, x]) => onLine(x)).length, onLinesY: pos.filter(([, , y]) => onLine(y)).length,
    radius: Math.max(...pos.map(([, x, y]) => Math.hypot(x, y))),
  }
}
// A seeded generator for the test graphs.
function seeded(seed) { let s = seed; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

test('layout: a graph of hubs and leaves has no nodes in a pile and no nodes on the lines of a grid (#214)', () => {
  // The layout of 0.17 gave repulsion only to 20 units, and one mass for a cell of 20 units with more than 16
  // nodes. On this graph, two fifths of its nodes were within 2 units of a line of that grid (a fifth for an even
  // spread), and a tenth of them had a node nearer than 0.4 units.
  const rnd = seeded(7), ids = [], edges = []
  for (let h = 0; h < 120; h++) ids.push(`h${h}`)
  for (let l = 0; l < 2000; l++) { ids.push(`l${l}`); edges.push([`l${l}`, `h${Math.floor(rnd() * 120)}`]); if (rnd() < 0.3) edges.push([`l${l}`, `h${Math.floor(rnd() * 120)}`]) }
  const n = layoutNumbers(forceLayout(ids, edges)), even = ids.length / 5
  assert.ok(n.at(0.1) > 2, `a tenth of the nodes have a node nearer than ${n.at(0.1)}`)
  assert.ok(Math.abs(n.onLinesX - even) < even * 0.2 && Math.abs(n.onLinesY - even) < even * 0.2, `${n.onLinesX} and ${n.onLinesY} nodes near the lines, and ${even} for an even spread`)
})

test('layout: nodes with no edge spread to about one node for each 10 by 10 units, around the origin', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `n${i}`)
  const n = layoutNumbers(forceLayout(ids, []))
  // An even disc of 1000 nodes, each on 100 units of area, has a radius of 178, and a square grid has 10 between nodes.
  assert.ok(n.at(0.02) > 6 && n.at(0.5) > 8 && n.at(0.98) < 13, `the nearest node: ${n.at(0.02)}, ${n.at(0.5)}, ${n.at(0.98)}`)
  assert.ok(n.radius > 160 && n.radius < 200, `the radius is ${n.radius}`)
})

test('layout: the same seed gives the same positions, another seed gives other positions, and each number is finite', () => {
  const rnd = seeded(3), ids = Array.from({ length: 300 }, (_, i) => `n${i}`), edges = ids.map(id => [id, `n${Math.floor(rnd() * 300)}`])
  const a = forceLayout(ids, edges, { seed: 5 })
  assert.deepEqual(forceLayout(ids, edges, { seed: 5 }), a)
  assert.notDeepEqual(forceLayout(ids, edges, { seed: 6 }), a)
  assert.ok(a.every(([, x, y]) => Number.isFinite(x) && Number.isFinite(y)))
  assert.deepEqual(forceLayout([], []), [])
  const [[id, x, y], ...rest] = forceLayout(['a'], [['a', 'a'], ['a', 'gone']])
  // An edge to a node that is not in the list, and an edge from a node to itself, change nothing.
  const few = ['a', 'b', 'c', 'd']
  assert.deepEqual(forceLayout(few, [['a', 'b'], ['c', 'gone'], ['gone', 'd'], ['c', 'c']]), forceLayout(few, [['a', 'b']]))
  assert.ok(id === 'a' && Number.isFinite(x) && Number.isFinite(y) && rest.length === 0)
})

test('layout: fixed nodes stay, also many at one position, and the free nodes come to rest around their middle', () => {
  const fixed = new Map(), ids = []
  for (let i = 0; i < 50; i++) { ids.push(`f${i}`); fixed.set(`f${i}`, [5000, -3000]) }
  for (let i = 0; i < 40; i++) ids.push(`n${i}`)
  const edges = [['n0', 'f0'], ['n1', 'f1'], ['n1', 'n2']]
  const pos = forceLayout(ids, edges, { fixed })
  assert.ok(pos.slice(0, 50).every(([, x, y]) => x === 5000 && y === -3000))
  const freed = pos.slice(50)
  assert.ok(freed.every(([, x, y]) => Number.isFinite(x) && Math.hypot(x - 5000, y + 3000) < 400), 'a free node is far from the fixed nodes')
  assert.equal(new Set(freed.map(([, x, y]) => `${x},${y}`)).size, 40, 'two free nodes are at one position')
  const n = layoutNumbers(freed)
  assert.ok(n.at(0) > 2, `two free nodes are ${n.at(0)} apart`)
})

test('layout: the tree has room for pairs of fixed nodes that are very close, and the free nodes among them still part', () => {
  // Each pair makes a cell for each level down to the level that parts its two nodes, so this tree has more cells
  // than the arrays start with (2 for each node). A write after the end of a typed array does nothing and throws
  // nothing: with arrays that cannot grow, the tree loses cells and the free nodes come to rest on each other.
  const fixed = new Map(), ids = []
  for (let i = 0; i < 200; i++) { ids.push(`a${i}`, `b${i}`); fixed.set(`a${i}`, [(i % 20) * 20, Math.floor(i / 20) * 20]); fixed.set(`b${i}`, [(i % 20) * 20 + 1e-6, Math.floor(i / 20) * 20]) }
  for (let i = 0; i < 50; i++) ids.push(`n${i}`)
  const pos = forceLayout(ids, [], { fixed })
  assert.deepEqual(pos[1], ['b0', 1e-6, 0])
  const at = new Map(pos.map(([id, x, y]) => [id, [x, y]]))
  const nearest = pos.slice(400).map(([id, x, y]) => Math.min(...pos.filter(row => row[0] !== id).map(row => Math.hypot(x - row[1], y - row[2]))))
  assert.ok(Math.min(...nearest) > 2, `a free node has a node at ${Math.min(...nearest)}`)
  assert.equal(at.size, 450)
})

test('layout: with fixed nodes that are far apart, a free node comes to rest beside the fixed node of its edge', () => {
  // A gravity for one node on each 10 by 10 units is larger than the pull of an edge here, and it held each free
  // node some tens of units from its fixed node, beside a node that it has no edge to.
  const rnd = seeded(5), fixed = new Map(), ids = [], edges = []
  for (let i = 0; i < 100; i++) { ids.push(`f${i}`); fixed.set(`f${i}`, [1000 + (i % 10) * 100, -500 + Math.floor(i / 10) * 100]) }
  for (let l = 0; l < 20; l++) { ids.push(`l${l}`); const f = `f${Math.floor(rnd() * 100)}`; edges.push(l % 2 ? [`l${l}`, f] : [f, `l${l}`]) }
  for (let z = 0; z < 20; z++) ids.push(`z${z}`)
  const at = new Map(forceLayout(ids, edges, { fixed }).map(([id, x, y]) => [id, [x, y]]))
  const far = (a, b) => Math.hypot(at.get(a)[0] - at.get(b)[0], at.get(a)[1] - at.get(b)[1])
  for (const [a, b] of edges) assert.ok(far(a, b) < 20, `the edge ${a} ${b} is ${far(a, b)} long`)
  // The layout takes the fixed node at (1400, -100) as the middle.
  for (let z = 0; z < 20; z++) { const [x, y] = at.get(`z${z}`); assert.ok(Math.hypot(x - 1400, y + 100) < 150, `the free node z${z} with no edge is at ${x}, ${y}`) }
})

test('layout: free nodes with no edge around a dense block of fixed nodes do not come to rest on each other', () => {
  // A cell of the tree acted as one mass for a node just outside it, when most of its mass was at its far side.
  // Two free nodes on the two sides of the border of a cell then did not push each other: with each of these
  // seeds, two of the 20 were less than 2 units apart.
  const fixed = new Map(), ids = []
  for (let i = 0; i < 300; i++) { ids.push(`f${i}`); fixed.set(`f${i}`, [(i % 18) * 3, Math.floor(i / 18) * 3]) }
  for (let z = 0; z < 20; z++) ids.push(`z${z}`)
  for (const seed of [13, 18, 19, 24]) {
    const n = layoutNumbers(forceLayout(ids, [], { fixed, seed }).slice(300))
    assert.ok(n.at(0) > 10, `seed ${seed}: two free nodes are ${n.at(0)} apart`)
  }
})

test('layout: a fixed node far from the others keeps the nodes of its edges, and the nodes with no edge stay with the others', () => {
  const fixed = new Map(), ids = [], edges = []
  for (let i = 0; i < 100; i++) { ids.push(`f${i}`); fixed.set(`f${i}`, [(i % 10) * 30, Math.floor(i / 10) * 30]) }
  ids.push('alone'); fixed.set('alone', [20000, 5000])
  // A chain of 3 nodes and 4 leaves on the node that is alone: a free node starts beside the node before it.
  edges.push(['a', 'alone'], ['b', 'a'], ['c', 'b'])
  for (let l = 0; l < 4; l++) edges.push([`l${l}`, 'alone'])
  ids.push('a', 'b', 'c', 'l0', 'l1', 'l2', 'l3')
  // 200 leaves on the 100 nodes: a size from the mean of the fixed nodes gives them edges of more than 30 units.
  for (let g = 0; g < 200; g++) { ids.push(`g${g}`); edges.push([`g${g}`, `f${g % 100}`]) }
  for (let z = 0; z < 20; z++) ids.push(`z${z}`)
  const at = new Map(forceLayout(ids, edges, { fixed }).map(([id, x, y]) => [id, [x, y]]))
  const far = (a, b) => Math.hypot(at.get(a)[0] - at.get(b)[0], at.get(a)[1] - at.get(b)[1])
  for (const [a, b] of edges) assert.ok(far(a, b) > 4 && far(a, b) < 30, `the edge ${a} ${b} is ${far(a, b)} long`)
  // The layout takes the fixed node at (150, 150) as the middle. A node with no path to a fixed node has the full gravity.
  const out = Array.from({ length: 20 }, (_, z) => Math.hypot(at.get(`z${z}`)[0] - 150, at.get(`z${z}`)[1] - 150)).sort((a, b) => a - b)
  assert.ok(out[19] < 60, `a free node with no edge is ${out[19]} from the middle of the 100 fixed nodes`)
  const apart = layoutNumbers([...at].filter(([id]) => !fixed.has(id)).map(([id, [x, y]]) => [id, x, y]))
  assert.ok(apart.at(0) > 4, `two free nodes are ${apart.at(0)} apart`)
})

test('layout: with two fixed nodes, a free node with no edge is near one of them, and a free node with an edge to each is between them', () => {
  const fixed = new Map([['a', [0, 10000]], ['b', [10000, 0]]])
  const at = new Map(forceLayout(['a', 'b', 'both', 'z0', 'z1', 'z2'], [['both', 'a'], ['b', 'both']], { fixed }).map(([id, x, y]) => [id, [x, y]]))
  const far = (id, [x, y]) => Math.hypot(at.get(id)[0] - x, at.get(id)[1] - y)
  for (const z of ['z0', 'z1', 'z2']) assert.ok(Math.min(far(z, [0, 10000]), far(z, [10000, 0])) < 40, `${z} is at ${at.get(z)}`)
  assert.ok(far('both', [5000, 5000]) < 20, `the node between is at ${at.get('both')}`)
})

test('layout: two free nodes with an edge between them start beside their own fixed nodes, in each order of the nodes', () => {
  for (const ids of [['A', 'B', 'a', 'b'], ['B', 'A', 'a', 'b'], ['A', 'B', 'b', 'a']]) {
    const fixed = new Map([['A', [0.001, 0]], ['B', [10000, 1 / 3]]])
    const at = new Map(forceLayout(ids, [['a', 'A'], ['b', 'B'], ['a', 'b']], { fixed, rounds: 0 }).map(([id, x, y]) => [id, [x, y]]))
    assert.ok(Math.hypot(at.get('a')[0], at.get('a')[1]) < 8 && Math.hypot(at.get('b')[0] - 10000, at.get('b')[1]) < 8, `${ids}: a at ${at.get('a')}, b at ${at.get('b')}`)
    assert.deepEqual([at.get('A'), at.get('B')], [[0.001, 0], [10000, 1 / 3]], 'a fixed node keeps each digit of its position')
  }
})

test('layout: the attraction of an edge grows with the square of its length', () => {
  // 300 leaves on one node. With an attraction that grows with the length, the leaves come to rest farther out.
  const ids = ['hub'], edges = []
  for (let l = 0; l < 300; l++) { ids.push(`l${l}`); edges.push([`l${l}`, 'hub']) }
  const pos = forceLayout(ids, edges), [, hx, hy] = pos[0]
  const long = pos.slice(1).map(([, x, y]) => Math.hypot(x - hx, y - hy)).sort((a, b) => a - b)
  assert.ok(long[150] > 38 && long[150] < 52, `half of the edges are shorter than ${long[150]}`)
})

test('layout: a free node at the position of a fixed node leaves it, and the same seed moves it the same way', () => {
  // At 2 ** 53 the numbers are 2 apart. With this seed the start of the free node rounds to the position of the
  // fixed node.
  const p = 2 ** 53, fixed = new Map([['fixed', [p, p]]])
  const a = forceLayout(['free', 'fixed'], [], { fixed, seed: 11 })
  assert.deepEqual(a[1], ['fixed', p, p])
  assert.ok(a[0][1] !== p || a[0][2] !== p, 'the free node is still on the fixed node')
  assert.deepEqual(forceLayout(['free', 'fixed'], [], { fixed, seed: 11 }), a)
})

// G: a -> b, and c alone.
function abc(s) { s.task('g', () => { s.addGraph('G'); s.addNodes('G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]); s.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }]) }) }

test('view.layout makes a new view with positions, and keep: among holds placed nodes', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('/g/G', { ids: ['a', 'b'], positions: [['a', 5, 5]] }))
  const v2 = s.task('layout', () => ops['view.layout'](`/g/G/:${v1}`, { keep: 'among' }))
  assert.notEqual(v2, v1)
  const pos = s.viewNodes(v2)
  assert.deepEqual(pos[0], ['a', 5, 5])
  assert.ok(pos[1][1] != null && pos[1][2] != null)
  assert.deepEqual(s.viewNodes(v1), [['a', 5, 5], ['b', null, null]], 'the old view stays')
  assert.equal(s.view(v2).version, s.view(v1).version, 'the same version of the graph')
  done()
})

// The geometry of the tests of keep: 'beside', with no code of ops.mjs. Points are [x, y].
const turnOf = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
/** The convex hull (gift wrapping), counterclockwise. */
function wrap(points) {
  // In hundredths, so that the sign of a turn is exact.
  const all = [...new Map(points.map(p => p.map(v => Math.round(v * 100))).map(p => [`${p}`, p])).values()]
  const first = all.reduce((a, b) => (b[0] < a[0] || b[0] === a[0] && b[1] < a[1] ? b : a)), out = [first]
  for (;;) {
    const at = out.at(-1), rest = all.filter(p => p !== at)
    if (!rest.length) break
    const far = p => Math.hypot(p[0] - at[0], p[1] - at[1])
    const next = rest.reduce((a, b) => { const t = turnOf(at, a, b); return t < 0 || t === 0 && far(b) > far(a) ? b : a })
    if (next === first) break
    out.push(next)
  }
  return out.map(p => p.map(v => v / 100))
}
const areaOf = h => Math.abs(h.reduce((sum, p, i) => { const q = h[(i + 1) % h.length]; return sum + p[0] * q[1] - p[1] * q[0] }, 0)) / 2
/** The distance from a point to a hull, 0 for a point in it. */
function distanceTo(h, p) {
  if (h.length > 2 && h.every((a, i) => turnOf(a, h[(i + 1) % h.length], p) >= 0)) return 0
  return Math.min(...h.map((a, i) => {
    const b = h[(i + 1) % h.length], ux = b[0] - a[0], uy = b[1] - a[1]
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ux + (p[1] - a[1]) * uy) / (ux * ux + uy * uy || 1)))
    return Math.hypot(p[0] - a[0] - t * ux, p[1] - a[1] - t * uy)
  }))
}
/** The distance between two hulls that do not overlap: one of its two ends is a corner. */
const between = (a, b) => Math.min(...a.map(p => distanceTo(b, p)), ...b.map(p => distanceTo(a, p)))
const sidesOf = h => h.length < 2 ? [] : h.map((a, i) => [a, h[(i + 1) % h.length]])
/** Two hulls can cross with each corner of one outside the other: then a side of one crosses a side of the other. */
const crossing = (a, b) => sidesOf(a).some(([p, q]) => sidesOf(b).some(([u, v]) => turnOf(p, q, u) * turnOf(p, q, v) < 0 && turnOf(u, v, p) * turnOf(u, v, q) < 0))
const gapOf = h => Math.max(10, 0.05 * Math.sqrt(areaOf(h)))
// Each coordinate of a new node is a multiple of 0.01, and the layout uses the placed nodes in hundredths, so the
// group can be this far from its exact place.
const ROUNDING = 0.02
/** keep: 'beside' with the checks that hold for each input. Gives the positions, the hull of the placed nodes and the gap. */
function beside(fixed, fresh, edges, opts = {}) {
  const ids = [...fixed.keys(), ...fresh], rows = layoutBeside(ids, edges, { rounds: 30, ...opts, fixed })
  assert.deepEqual(rows.map(r => r[0]), ids, 'the order of the nodes')
  const at = new Map(rows.map(([id, x, y]) => [id, [x, y]]))
  for (const [id, p] of fixed) assert.deepEqual(at.get(id), p, `${id} does not move`)
  const alone = forceLayout(fresh, edges.filter(e => e.every(id => fresh.includes(id))), { rounds: 30, ...opts })
  const [, aloneX, aloneY] = alone[0], [movedX, movedY] = at.get(fresh[0])
  for (const [id, x, y] of alone) {
    const [X, Y] = at.get(id)
    assert.ok(Math.hypot(X - movedX - (x - aloneX), Y - movedY - (y - aloneY)) < 1e-6, `${id}: the group moves as one body`)
  }
  const held = wrap([...fixed.values()]), moved = wrap(fresh.map(id => at.get(id))), gap = gapOf(held)
  for (const id of fresh) assert.ok(distanceTo(held, at.get(id)) >= gap - ROUNDING, `${id} is outside the hull of the placed nodes, with the gap`)
  assert.ok(!crossing(held, moved), 'the two hulls do not cross')
  assert.ok(Math.abs(between(held, moved) - gap) <= ROUNDING, `the two hulls are the gap apart: ${between(held, moved)}, not ${gap}`)
  return { at, held, gap }
}
const named = (prefix, points) => new Map(points.map((p, i) => [`${prefix}${i}`, p]))

test('keep beside: for any placed nodes, new nodes and edges, the group moves as one body to a free place', () => {
  const point = fc.tuple(fc.integer({ min: -400, max: 400 }), fc.integer({ min: -400, max: 400 }))
  // A copy of a point that differs in its last digits, as two ways to calculate one position give: the hull of the
  // placed nodes must not get a side from it.
  const noise = fc.integer({ min: -5, max: 5 }).map(k => k * 1e-14)
  const twins = fc.array(fc.tuple(point, noise, noise), { minLength: 1, maxLength: 6 }).map(rows => rows.flatMap(([[x, y], dx, dy]) => [[x + 0.3, y + 0.7], [x + 0.3 + dx, y + 0.7 + dy]]))
  // Points on a line and points at one position too: their hull has no area.
  const line = fc.tuple(point, point).chain(([a, d]) => fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 1, maxLength: 6 }).map(ks => ks.map(k => [a[0] + k * d[0], a[1] + k * d[1]])))
  const placed = fc.oneof(fc.array(point, { minLength: 1, maxLength: 12 }), line, twins)
  const input = placed.chain(points => fc.integer({ min: 1, max: 8 }).chain(n => {
    const node = fc.oneof(fc.nat(points.length - 1).map(i => `p${i}`), fc.nat(n - 1).map(i => `n${i}`))
    return fc.record({ points: fc.constant(points), n: fc.constant(n), edges: fc.array(fc.tuple(node, node), { maxLength: 10 }), seed: fc.nat(1000) })
  }))
  fc.assert(fc.property(input, ({ points, n, edges, seed }) => {
    const fresh = Array.from({ length: n }, (_, i) => `n${i}`), fixed = named('p', points)
    beside(fixed, fresh, edges, { seed })
  }), { numRuns: 500 })
})

test('keep beside: the group moves to the nearest free place of the offset with the shortest edges', () => {
  const fixed = named('p', [[0, 0], [300, 0], [300, 200], [0, 200], [150, 100]]), fresh = ['n0', 'n1', 'n2', 'n3']
  for (const to of ['p0', 'p1', 'p2', 'p4']) {
    const edges = [['n0', 'n1'], ['n1', 'n2'], ['n2', 'n3'], ['n0', to], ['p4', 'n3']]
    const { at, held, gap } = beside(fixed, fresh, edges)
    const alone = new Map(forceLayout(fresh, edges.slice(0, 3), { rounds: 30 }).map(([id, x, y]) => [id, [x, y]]))
    const joined = [['n0', to], ['n3', 'p4']].map(([n, p]) => [0, 1].map(k => fixed.get(p)[k] - alone.get(n)[k]))
    const wanted = [0, 1].map(k => (joined[0][k] + joined[1][k]) / 2)
    const got = [0, 1].map(k => at.get('n0')[k] - alone.get('n0')[k]), far = Math.hypot(got[0] - wanted[0], got[1] - wanted[1])
    assert.ok(far > 1, 'the wanted place is not free in this sample')
    for (let k = 0; k < 720; k++) {
      const a = k * Math.PI / 360, r = far - 0.5
      const moved = wrap([...alone.values()].map(([x, y]) => [x + wanted[0] + r * Math.cos(a), y + wanted[1] + r * Math.sin(a)]))
      const apart = !moved.some(p => distanceTo(held, p) === 0) && !held.some(p => distanceTo(moved, p) === 0)
      assert.ok(!apart || between(held, moved) < gap, `a free place is nearer, at ${k / 2} degrees (${to})`)
    }
  }
})

test('keep beside: the group lands on the side of the placed nodes that its edges go to', () => {
  const grid = Array.from({ length: 100 }, (_, i) => [(i % 10) * 50, Math.floor(i / 10) * 50]), fixed = named('p', grid)
  const fresh = Array.from({ length: 8 }, (_, i) => `n${i}`)
  const sides = { left: [p => p[0] === 0, p => p[0] < 0], right: [p => p[0] === 450, p => p[0] > 450], low: [p => p[1] === 0, p => p[1] < 0], high: [p => p[1] === 450, p => p[1] > 450] }
  for (const [side, [at0, beyond]] of Object.entries(sides)) {
    const ends = [...fixed].filter(([, p]) => at0(p)).map(([id]) => id)
    const { at, gap } = beside(fixed, fresh, [['n0', 'n1'], ...ends.map((id, i) => i % 2 ? [id, fresh[i % 8]] : [fresh[i % 8], id])])
    assert.equal(gap, 22.5, 'the gap grows with the placed nodes')
    for (const id of fresh) assert.ok(beyond(at.get(id)), `${side}: ${id} at ${at.get(id)}`)
  }
})

test('keep beside: with no edge to a placed node, the group goes to the free place nearest to the middle of the placed nodes', () => {
  // p0 is at the left side, and the middle of the placed nodes is the middle of the box: the long sides are nearest.
  const fixed = named('p', [[5, 50], [0, 0], [300, 0], [300, 100], [0, 100], [295, 50]]), fresh = ['n0', 'n1', 'n2']
  const { at } = beside(fixed, fresh, [['n0', 'n1'], ['p0', 'p1']])
  const x = fresh.reduce((sum, id) => sum + at.get(id)[0], 0) / 3, y = fresh.reduce((sum, id) => sum + at.get(id)[1], 0) / 3
  assert.ok(Math.abs(x - 150) < 1 && Math.abs(y - 50) > 50, `the middle of the group is at ${x}, ${y}`)
})

test('keep beside: placed nodes that differ in their last digits, and placed nodes far from the origin', () => {
  const pairs = [[-174.0345004825082, -197.84960951555968], [-174.03450048250824, -197.8496095155597], [-123.44440572124181, 69.87304308911462], [-123.44440572124182, 69.87304308911463], [69.28397597246055, 55.78416914482793], [69.28397597246054, 55.78416914482789], [135.09942271518491, -184.00242588669175], [135.0994227151849, -184.00242588669173], [-197.21745177973875, 166.28793793091916], [-197.21745177973875, 166.28793793091913]]
  beside(named('p', pairs), ['n0', 'n1', 'n2'], [['n0', 'p0']], { rounds: 5 })
  beside(named('p', [[836.2499999999998, 452.9200000000004], [836.2499999999997, 452.92000000000013], [1003.9500000000003, 672.1000000000005], [862.0500000000002, 486.6399999999999], [1042.65, 722.6800000000003]]), ['n'], [], { rounds: 1, seed: 2 })
  // The same square at each place: the group has the same place beside it. The area of the hull must not lose its digits.
  const square = o => named('q', [[o + 0.25, o + 0.25], [o + 1000.5, o + 0.25], [o + 1000.5, o + 1000.5], [o + 0.25, o + 1000.5]])
  const beside0 = layoutBeside(['q0', 'q1', 'q2', 'q3', 'n0', 'n1'], [['n0', 'n1']], { fixed: square(0) }).slice(4)
  for (const o of [1e6, 1e10, 1e12]) {
    const far = layoutBeside(['q0', 'q1', 'q2', 'q3', 'n0', 'n1'], [['n0', 'n1']], { fixed: square(o) }).slice(4)
    far.forEach(([id, x, y], i) => assert.ok(Math.hypot(x - o - beside0[i][1], y - o - beside0[i][2]) < 0.02, `${id} at an origin of ${o}: ${x - o}, ${y - o}, not ${beside0[i].slice(1)}`))
  }
})

test('keep beside: one placed node, two, a line, one new node, and nodes at one position', () => {
  // slope: the rounding of its area gives a value below 0, whose square root is not a number.
  const cases = { one: [[5, 7]], two: [[0, 0], [30, 40]], row: [[0, 0], [10, 0], [500, 0]], column: [[3, -50], [3, 0], [3, 80]], diagonal: [[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]], slope: [[17.84, 12.74], [35.68, 25.48], [8.92, 6.37]], same: [[4, 4], [4, 4], [4, 4]] }
  for (const [name, points] of Object.entries(cases)) for (const fresh of [['n0'], ['n0', 'n1'], ['n0', 'n1', 'n2', 'n3', 'n4']]) for (const edges of [[], [['n0', 'p0']]]) {
    assert.equal(beside(named('p', points), fresh, edges).gap, 10, name)
  }
  const fixed = named('p', [[0, 0], [100, 0], [0, 100]])
  assert.deepEqual(layoutBeside(['p0', 'p1', 'p2'], [], { fixed }), [['p0', 0, 0], ['p1', 100, 0], ['p2', 0, 100]], 'no new node')
  assert.deepEqual(layoutBeside(['a', 'b', 'c'], [['a', 'b']], { seed: 4 }), forceLayout(['a', 'b', 'c'], [['a', 'b']], { seed: 4 }), 'no placed node')
})

test('view.layout: keep has three values, and each write is a new view', () => {
  const { s, ops, done } = fresh()
  const ids = Array.from({ length: 12 }, (_, i) => `v${i}`).sort(), placed = [['v0', 0.123, 0], ['v1', 200, 0], ['v2', 200, 200], ['v3', 0, 200]]
  const edges = [['v0', 'v1'], ['v4', 'v5'], ['v5', 'v6'], ['v1', 'v7'], ['v8', 'v2']]
  s.task('g', () => { s.addGraph('G'); s.addNodes('G', ids.map(id => ({ id }))); s.addEdges('G', edges.map(([src, tgt], i) => ({ id: `e${i}`, src, tgt }))) })
  const v = s.task('v', () => ops['view.make']('/g/G', { ids, positions: placed }))
  const layout = o => s.viewNodes(s.task('layout', () => ops['view.layout'](`/g/G/:${v}`, o)))
  const byId = rows => new Map(rows.map(([id, ...p]) => [id, p])), same = (a, b) => assert.deepEqual(byId(a), byId(b))
  const fixed = byId(placed), opts = { rounds: 40, seed: 3 }
  same(layout({ ...opts, keep: 'none' }), forceLayout(ids, edges, opts))
  same(layout(opts), forceLayout(ids, edges, opts))
  same(layout({ ...opts, keep: 'among' }), forceLayout(ids, edges, { ...opts, fixed }))
  const one = layout({ ...opts, keep: 'beside' })
  same(one, layoutBeside(ids, edges, { ...opts, fixed }))
  assert.deepEqual(layout({ ...opts, keep: 'beside' }), one, 'the same seed gives the same result')
  assert.notDeepEqual(layout({ ...opts, seed: 4, keep: 'beside' }), one)
  for (const [id, x, y] of placed) assert.deepEqual(byId(one).get(id), [x, y])
  for (const keep of [true, false, 'yes', null])
    assert.throws(() => ops['view.layout'](`/g/G/:${v}`, { keep }), /^Error: argument 2 of view\.layout at \.keep must be 'none', 'among' or 'beside'$/)
  done()
})

test('view.place makes a new view with some positions changed', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('/g/G', { positions: [['a', 1, 1], ['b', 2, 2]] }))
  const v2 = s.task('place', () => ops['view.place'](`/g/G/:${v1}`, [['b', 9, 9], ['c', 3, 3]]))
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['b', 9, 9], ['c', 3, 3]])
  assert.throws(() => s.task('bad', () => ops['view.place'](`/g/G/:${v1}`, [['zz', 1, 1]])), /position of node "zz", which is not in the view/)
  for (const bad of [[null, 5], [1, NaN], ['1', 2]]) {
    // A position that is not a number is refused by the shape, NaN by the store.
    assert.throws(() => s.task('bad', () => ops['view.place'](`/g/G/:${v1}`, [['a', ...bad]])), /position of node "a" must be two finite numbers|at \[0\]\[[12]\] must be a number/)
  }
  assert.deepEqual(s.viewNodes(v1)[0], ['a', 1, 1], 'a bad position does not remove the old one')
  for (const bad of ['a', [1], [['a']].concat(null)]) assert.throws(() => s.task('bad', () => ops['view.place'](`/g/G/:${v1}`, bad)), /^Error: argument 2 of view\.place( at \[0\])? must be a list/)
  done()
})

test('a write on a name makes a view of the newest version and moves the name; a write on an id keeps its version and moves no name', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]) })
  const v1 = s.task('show', () => ops['view.show']('/g/G/tsai', ['a', 'b', 'a']))
  assert.equal(typeof v1, 'number')
  assert.deepEqual(ops['view.of']('/g/G/tsai'), some(v1))
  assert.deepEqual(ops['view.nodes']('/g/G/tsai'), [['a', none], ['b', none]])
  const v2 = s.task('place', () => ops['view.place']('/g/G/tsai', [['a', 1, 1]]))
  const v3 = s.task('add', () => ops['view.add']('/g/G/tsai', ['c', 'a']))
  assert.deepEqual(ops['view.nodes']('/g/G/tsai'), [['a', some({ x: 1, y: 1 })], ['b', none], ['c', none]])
  // The newest version: b is gone, so the next write on the name leaves it out.
  s.task('rm', () => ops['g.removeNodes']('/g/G', ['b']))
  // b is gone from the newest version and still in the old view: its removal is not an error.
  const v4 = s.task('remove', () => ops['view.remove']('/g/G/tsai', ['c', 'b']))
  assert.deepEqual(ops['view.nodes']('/g/G/tsai'), [['a', some({ x: 1, y: 1 })]])
  // Pinned to the head of the graph when the view was made: the version of rm, which g.history lists.
  assert.equal(ops['view.get']('/g/G/tsai').version, s.history('G').find(c => c.name === 'rm').version)
  // An id: the new view keeps the version of v3 (b is still there) and the name stays on v4.
  const d = s.task('detached', () => ops['view.place'](`/g/G/:${v3}`, [['b', 2, 2]]))
  assert.equal(typeof d, 'number')
  assert.equal(ops['view.get'](`/g/G/:${d}`).version, ops['view.get'](`/g/G/:${v3}`).version)
  assert.deepEqual(ops['view.nodes'](`/g/G/:${d}`), [['a', some({ x: 1, y: 1 })], ['b', some({ x: 2, y: 2 })], ['c', none]])
  assert.deepEqual(ops['view.of']('/g/G/tsai'), some(v4))
  assert.ok(new Set([v1, v2, v3, v4, d]).size === 5)
  assert.throws(() => s.task('typo', () => ops['view.remove']('/g/G/tsai', ['zz'])), /node "zz" is not in the view/)
  for (const [op, ...a] of [['view.remove', ['a']], ['view.place', [['a', 1, 1]]], ['view.layout'], ['view.refresh'], ['view.get'], ['view.nodes']])
    assert.throws(() => s.task('none', () => ops[op]('/g/G/other', ...a)), /no view named other in graph G/, op)
  s.task('h', () => ops['g.addGraph']('/g/H'))
  assert.throws(() => s.task('bad', () => ops['view.add'](`/g/H/:${v1}`, ['a'])), /view \d+ is a view of graph G, not of H/)
  assert.throws(() => s.task('bad', () => ops['view.show']('/g/G/tsai', ['zz'])), /no node "zz" in graph G/)
  done()
})

// A page with no name follows the newest descendant of its view (store.mjs, newestDescendant). A write on a view path makes a
// child of the view of the path, as a git commit on a branch or on a detached HEAD. view.make starts no chain, also with
// from, and view.name moves a name with no new view, as git branch -f.
test('a write on a name or an id makes a child of the view of the path; view.make and view.name make none', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('show', () => ops['view.show']('/g/G/main', ['a']))
  const v2 = s.task('add', () => ops['view.add']('/g/G/main', ['b']))
  assert.equal(s.newestDescendant(v1), v2, 'a write on a name')
  const d = s.task('detached', () => ops['view.place'](`/g/G/:${v1}`, [['a', 1, 1]]))
  assert.equal(s.newestDescendant(v1), d, 'a write on an id: a fork')
  assert.equal(s.newestDescendant(v2), v2, 'a sibling is not newer')
  const r = s.task('refresh', () => ops['view.refresh'](`/g/G/:${d}`))
  assert.equal(s.newestDescendant(d), r, 'view.refresh on an id')
  const m = s.task('make', () => ops['view.make']('/g/G', { from: `/g/G/:${r}` }))
  assert.equal(s.newestDescendant(r), r, 'view.make with from is not a child')
  s.task('name', () => ops['view.name'](`/g/G/main/:${m}`))
  const n = s.task('look', () => ops['view.look']('/g/G/main', { nodes: [{ id: 'a', radius: 2 }] }))
  assert.deepEqual([s.newestDescendant(v2), s.newestDescendant(m)], [v2, n], 'view.name moves the branch: the next write is a child of m')
  done()
})

test('nameMoves gives each move of a name after a commit, and the view that a write made the new view from', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const seq = () => s.logSince(Infinity).seq, moves = (since, upto = seq()) => s.nameMoves('G', 'main', since, upto)
  const s0 = seq()
  const v1 = s.task('show', () => ops['view.show']('/g/G/main', ['a']))
  assert.deepEqual(moves(s0), [{ kind: 'head', view: v1 }], 'a new name on a new view with no parent')
  const s1 = seq()
  const v2 = s.task('add', () => ops['view.add']('/g/G/main', ['b']))
  assert.deepEqual(moves(s1), [{ kind: 'from', view: v2, from: v1 }], 'a write on the name: from the newest view')
  const s2 = seq()
  const d = s.task('detached', () => ops['view.place'](`/g/G/:${v1}`, [['a', 1, 1]]))
  assert.deepEqual(moves(s2), [], 'a write on a view with no name moves no name')
  s.task('name', () => ops['view.name'](`/g/G/main/:${d}`))
  assert.deepEqual(moves(s2), [{ kind: 'head', view: d }], 'view.name to a view that an earlier commit made: not a write from its parent')
  const s3 = seq()
  s.task('reset', () => ops['view.name'](`/g/G/main/:${v1}`))
  const w = s.task('from', () => ops['view.place'](`/g/G/main/:${v2}`, [['b', 2, 2]]))
  assert.ok(v1 < v2 && v2 < w)
  assert.deepEqual(moves(s3), [{ kind: 'head', view: v1 }, { kind: 'from', view: w, from: v2 }], 'each move, oldest first; a write from a view with a larger id than the newest view')
  assert.deepEqual(moves(s3, s3 + 1), [{ kind: 'head', view: v1 }], 'only the moves up to a commit')
  const s4 = seq()
  const last = s.task('two', () => { ops['view.place'](`/g/G/main/:${v1}`, [['a', 3, 3]]); return ops['view.place']('/g/G/main', [['a', 4, 4]]) })
  assert.deepEqual(moves(s4), [{ kind: 'from', view: last, from: v1 }], 'one task made two views: from the first view that the task did not make')
  const s5 = seq()
  s.task('both', () => { const x = ops['view.place'](`/g/G/:${v2}`, [['b', 5, 5]]); ops['view.name'](`/g/G/main/:${x}`) })
  assert.deepEqual(moves(s5).map(m => [m.kind, m.from]), [['from', v2]], 'known limit: a task that makes a view and names it is a write from the parent')
  const s6 = seq()
  s.task('drop', () => ops['view.drop']('/g/G/main'))
  assert.deepEqual(moves(s6), [{ kind: 'drop' }])
  assert.deepEqual(moves(s5, s6), [{ kind: 'from', view: s.viewOf('G', 'main', { version: s6 }), from: v2 }], 'a drop after the last commit of the range is not in it')
  const again = s.task('again', () => ops['view.show'](`/g/G/main/:${v2}`, ['a']))
  assert.deepEqual(moves(s6), [{ kind: 'drop' }, { kind: 'from', view: again, from: v2 }], 'a write makes the name again')
  assert.deepEqual(moves(seq()), [], 'no move after the last commit')
  assert.deepEqual(s.nameMoves('G', 'other', 0, seq()), [], 'a name that never was')
  done()
})

test('view.drop removes a name, and an undo gives it back on a copy of its view; view.names() lists the names of all graphs', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addGraph']('/g/H'); ops['g.addNodes']('/g/G', [{ id: 'a' }]) })
  const w = s.task('show', () => { ops['view.show']('/g/H/main', []); return ops['view.show']('/g/G/tsai', ['a']) })
  const h = ops['view.of']('/g/H/main').value
  assert.deepEqual(ops['view.names'](), [{ graph: 'G', name: 'tsai', view: w, path: '/g/G/tsai' }, { graph: 'H', name: 'main', view: h, path: '/g/H/main' }])
  s.task('drop', () => ops['view.drop']('/g/G/tsai'))
  assert.deepEqual(ops['view.of']('/g/G/tsai'), none)
  assert.deepEqual(ops['view.names']('/g/G'), [])
  assert.deepEqual(ops['view.get'](`/g/G/:${w}`).nodes, 1, 'the view stays')
  assert.throws(() => s.task('again', () => ops['view.drop']('/g/G/tsai')), /no view named tsai in graph G/)
  ops['g.undo']('/g/G')
  const back = ops['view.of']('/g/G/tsai').value
  assert.ok(back > w, 'a new view id')
  assert.deepEqual(ops['view.nodes'](`/g/G/:${back}`), ops['view.nodes'](`/g/G/:${w}`))
  // In one task, the moves apply in order: a name that the task made can be removed, and a second removal fails.
  s.task('made and removed', () => { ops['view.show']('/g/G/tmp', ['a']); ops['view.drop']('/g/G/tmp') })
  assert.deepEqual(ops['view.of']('/g/G/tmp'), none)
  s.task('named and removed', () => { ops['view.name'](`/g/G/tmp/:${w}`); ops['view.drop']('/g/G/tmp') })
  assert.deepEqual(ops['view.of']('/g/G/tmp'), none)
  assert.throws(() => s.task('twice', () => { ops['view.name'](`/g/G/tmp/:${w}`); ops['view.drop']('/g/G/tmp'); ops['view.drop']('/g/G/tmp') }), /no view named tmp in graph G/)
  // A task that moves a name away and back changes no row, so it makes no version.
  const w2 = s.task('another', () => ops['view.make']('/g/G'))
  const versions = s.history('G').length
  s.task('there and back', () => { ops['view.name'](`/g/G/tsai/:${w2}`); ops['view.name'](`/g/G/tsai/:${back}`) })
  assert.deepEqual([s.viewOf('G', 'tsai'), s.history('G').length], [back, versions])
  done()
})

test('view.make copies the positions of another view with from', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => ops['view.make']('/g/G', { positions: [['a', 1, 1], ['c', 3, 3]] }))
  const v2 = s.task('v2', () => ops['view.make']('/g/G', { ids: ['a', 'b'], from: `/g/G/:${v1}` }))
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['b', null, null]])
  s.task('h', () => { s.addGraph('H'); s.addNodes('H', [{ id: 'a' }]) })
  assert.throws(() => s.task('bad', () => ops['view.make']('/g/H', { from: `/g/G/:${v1}` })), /view \d+ is a view of graph G, not of H/)
  assert.throws(() => s.task('bad', () => ops['view.make']('/g/G', { from: `/g/H/:${v1}` })), /view \d+ is a view of graph G, not of H/)
  assert.throws(() => s.task('bad', () => ops['view.make']('/g/G', { from: v1 })), /^Error: argument 2 of view\.make at \.from must be the path of a view: a string such as \/g\/<graph>\/<name>$/)
  assert.throws(() => s.task('bad', () => ops['view.make']('/g/G', { from: '/g/G/nope' })), /^Error: no view named nope in graph G$/)
  assert.throws(() => s.task('bad', () => ops['view.make']('/g/G', { from: `/g/G/:${v1}`, positions: 'x' })), /at \.positions must be a list/)
  done()
})

test('view.refresh makes a view of the newest version with the nodes and positions that are still there, and moves the name', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v1 = s.task('v', () => { const w = ops['view.make']('/g/G', { positions: [['a', 1, 1], ['b', 2, 2]] }); ops['view.name'](`/g/G/main/:${w}`); return w })
  s.task('change', () => { s.removeNodes('G', ['b']); s.addNodes('G', [{ id: 'd' }]) })
  const v2 = s.task('refresh', () => ops['view.refresh']('/g/G/main'))
  assert.equal(s.viewOf('G', 'main'), v2)
  assert.deepEqual(s.viewNodes(v2), [['a', 1, 1], ['c', null, null]], 'b is gone, d was not in the view')
  assert.ok(s.view(v2).version > s.view(v1).version)
  assert.throws(() => s.task('none', () => ops['view.refresh']('/g/G/other')), /no view named other in graph G/)
  done()
})

test('the read ops of views', () => {
  const { s, ops, done } = fresh()
  abc(s)
  const v = s.task('v', () => { const w = ops['view.make']('/g/G'); ops['view.name'](`/g/G/main/:${w}`); return w })
  assert.deepEqual(ops['view.of']('/g/G/main'), some(v))
  assert.deepEqual(ops['view.of']('/g/G/other'), none)
  assert.deepEqual(ops['view.names']('/g/G'), [{ graph: 'G', name: 'main', view: v, path: '/g/G/main' }])
  assert.equal(ops['view.get'](`/g/G/:${v}`).nodes, 3)
  assert.deepEqual(ops['view.nodes'](`/g/G/:${v}`, { limit: 1, offset: 1 }), [['b', none]])
  const w = s.task('p', () => ops['view.place'](`/g/G/:${v}`, [['b', 1, 2]]))
  assert.deepEqual(ops['view.nodes'](`/g/G/:${w}`, { limit: 1, offset: 1 }), [['b', some({ x: 1, y: 2 })]])
  done()
})

test('the layout stops at the deadline of the run, and its task rolls back', () => {
  const { s, done } = fresh()
  const ops = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  abc(s)
  const v = s.task('v', () => s.makeView('G'))
  // The task writes before the layout throws, so the checks below fail if it does not roll back.
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); ops['view.layout'](`/g/G/:${v}`, { rounds: 1e9 }) }), /the layout passed the deadline of the run/)
  assert.throws(() => s.view(v + 1), /no view/, 'the task rolled back: no new view')
  assert.ok(!s.nodes('G').some(n => n.id === 'z'), 'the task rolled back: no new node')
  done()
})

test('a CSV import stops at the deadline of the run, and a path that is not a file is refused', async () => {
  const { dir, s, done } = fresh()
  const late = makeOps(s, { fly: () => null, viewport: () => null }, { until: Date.now() - 1 })
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id\na\nb\n')
  s.task('g', () => s.addGraph('G'))
  await assert.rejects(atask(s, 'imp', () => late['io.importCsv']('/g/G', { nodes: { path: path.join(dir, 'n.csv') } })), /passed the deadline of the run/)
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
  assert.throws(() => s.task('layout', () => { s.addNodes('G', [{ id: 'z' }]); s.makeView('G'); late['view.layout'](`/g/G/:${v}`, { rounds: 0 }) }), /passed the deadline of the run/)
  assert.throws(() => s.view(v + 1), /no view/)
  assert.ok(!s.nodes('G').some(n => n.id === 'z'))
  done()
})

test('a write on a name at a view id starts from that view, keeps its version and moves the name (#199)', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }]) })
  const v1 = s.task('show', () => ops['view.show']('/g/G/main', ['a', 'b']))
  // The newest version has no node: a write on the name alone gives an empty view.
  s.task('clear', () => ops['g.removeNodes']('/g/G', ['a', 'b']))
  const empty = s.task('place', () => ops['view.place']('/g/G/main', []))
  assert.deepEqual(ops['view.nodes']('/g/G/main'), [])
  const v2 = s.task('from v1', () => ops['view.place'](`/g/G/main/:${v1}`, [['a', 1, 2]]))
  assert.deepEqual(ops['view.of']('/g/G/main'), some(v2), 'the name moved')
  assert.equal(ops['view.get']('/g/G/main').version, ops['view.get'](`/g/G/:${v1}`).version, 'the version of view 1')
  assert.deepEqual(ops['view.nodes']('/g/G/main'), [['a', some({ x: 1, y: 2 })], ['b', none]])
  assert.equal(s.newestDescendant(v1), v2, 'a child of the view of the path')
  assert.equal(s.newestDescendant(empty), empty, 'not a child of the old head of the name')
  // A name that has no view is refused, so that a wrong name does not make a new name while the real name stays.
  // view.show and view.add make a name, as they do for a name alone.
  for (const [op, ...a] of [['view.remove', ['b']], ['view.place', []], ['view.look', {}], ['view.layout'], ['view.refresh']])
    assert.throws(() => s.task('typo', () => ops[op](`/g/G/mian/:${v2}`, ...a)), /^Error: no view named mian in graph G$/, op)
  assert.deepEqual(ops['view.names']('/g/G').map(n => n.name), ['main'])
  const v3 = s.task('other', () => ops['view.show'](`/g/G/other/:${v2}`, ['a']))
  assert.deepEqual(ops['view.nodes']('/g/G/other'), [['a', some({ x: 1, y: 2 })]])
  const added = s.task('add', () => ops['view.add'](`/g/G/added/:${v2}`, []))
  assert.deepEqual(ops['view.of']('/g/G/added'), some(added))
  assert.deepEqual(ops['view.of']('/g/G/other'), some(v3))
  assert.deepEqual(ops['view.of']('/g/G/main'), some(v2))
  // view.refresh gives the newest version, also from a view id.
  const v4 = s.task('refresh', () => ops['view.refresh'](`/g/G/main/:${v2}`))
  assert.deepEqual(ops['view.of']('/g/G/main'), some(v4))
  assert.deepEqual(ops['view.nodes']('/g/G/main'), [])
  // A read of a name at a view id reads that view, and the undo of the write moves the name back.
  assert.deepEqual(ops['view.nodes'](`/g/G/main/:${v1}`), [['a', none], ['b', none]])
  assert.deepEqual(ops['g.undo']('/g/G'), some('refresh'))
  assert.deepEqual(ops['view.nodes']('/g/G/main'), [['a', some({ x: 1, y: 2 })], ['b', none]])
  assert.throws(() => s.task('bad', () => ops['view.place']('/g/G/main/:999', [])), /999/)
  assert.ok(new Set([v1, empty, v2, v3, v4]).size === 5)
  done()
})

test('a run uses each graph that a path names, also a path that an op refuses later', () => {
  const { s, cam, done } = fresh()
  const used = []
  const ops = makeOps(s, cam, { used: g => used.push(g) })
  const usedBy = f => { used.length = 0; try { f() } catch { /* the graphs count also when the op fails */ } return [...used] }
  s.task('g', () => { ops['g.addGraph']('/g/A'); ops['g.addGraph']('/g/B'); ops['view.show']('/g/A/main', []) })
  assert.deepEqual(usedBy(() => s.task('h', () => ops['g.addHom']('/h/h', '/g/A', '/g/B'))), ['A', 'B'], 'the dom and the cod of a hom')
  assert.deepEqual(usedBy(() => ops['g.mapOf']('/h/h')), [], 'a hom alone names no graph')
  assert.deepEqual(usedBy(() => ops['g.count']('/g/A')), ['A'])
  assert.deepEqual(usedBy(() => ops['view.get']('/g/A/main')), ['A'])
  assert.deepEqual(usedBy(() => ops['view.names']()), [])
  assert.deepEqual(usedBy(() => ops['g.undo']('/h/h')), [])
  assert.deepEqual(usedBy(() => ops['g.undo']('/g/B')), ['B'])
  assert.deepEqual(usedBy(() => ops['cam.go']('/g/A/main', '/g/B/main', who)), ['A', 'B'])
  assert.deepEqual(usedBy(() => ops['view.get']('/g/A/nope')), ['A'], 'the op fails, and the run used the graph')
  assert.deepEqual(usedBy(() => ops['view.get']('A', 'main')), [], 'a path that is refused names no graph')
  done()
})

test('g.graphs, g.homs and view.names give the path of each row, which the ops take', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/A'); ops['g.addGraph']('/g/B'); ops['g.addHom']('/h/h', '/g/A', '/g/B'); ops['view.show']('/g/A/main', []) })
  assert.deepEqual(ops['g.graphs'](), [{ id: 'A', path: '/g/A' }, { id: 'B', path: '/g/B' }])
  assert.deepEqual(ops['g.homs'](), [{ id: 'h', dom: 'A', cod: 'B', path: '/h/h' }])
  for (const g of ops['g.graphs']()) assert.deepEqual(ops['g.count'](g.path), { nodes: 0, edges: 0 })
  for (const h of ops['g.homs']()) assert.deepEqual(ops['g.mapOf'](h.path), { nodes: [], edges: [] })
  for (const n of ops['view.names']()) assert.equal(ops['view.get'](n.path).id, n.view)
  assert.deepEqual(ops['g.history']('/h/h').map(c => c.name), ['g'])
  done()
})

test('the ops pass a graph to undo and history, a version to the reads, and a source hom to addHom', async () => {
  const { s, ops, done } = fresh()
  await atask(s, 'one', async () => { ops['g.addGraph']('/g/G'); ops['g.addGraph']('/g/T'); ops['g.addNodes']('/g/G', [{ id: 'a' }]); ops['g.addNodes']('/g/T', [{ id: 'N' }]) })
  await atask(s, 'hom', async () => { ops['g.addHom']('/h/h', '/g/G', '/g/T'); ops['g.mapNodes']('/h/h', [['a', 'N']]) })
  const v = ops['g.history']('/g/G').at(-1).version
  await atask(s, 'two', async () => ops['g.addNodes']('/g/G', [{ id: 'b' }]))
  await atask(s, 'hom2', async () => ops['g.addHom']('/h/h2', '/g/G', '/g/T', { from: '/h/h' }))
  assert.deepEqual(ops['g.mapOf']('/h/h2').nodes, [['a', 'N']])
  assert.deepEqual(ops['g.count']('/g/G', { version: v }), { nodes: 1, edges: 0 })
  assert.deepEqual(ops['g.nodes']('/g/G', { version: v }).map(n => n.id), ['a'])
  assert.deepEqual(ops['g.history']('/g/G').map(c => c.name), ['one', 'two'])
  assert.deepEqual(ops['g.undo']('/g/G'), some('two'))
  assert.deepEqual(ops['g.undo'](), some('hom2'), 'with no graph: the last task of this session')
  assert.deepEqual(ops['g.history']('/g/G').map(c => c.undo), [none, none, some(3)])
  assert.deepEqual(ops['g.undo']('/g/T'), some('one'))
  assert.deepEqual(ops['g.undo']('/g/T'), none, 'nothing left to take back')
  done()
})

// An absent value is a case of a sum type, never null (dong3 CLAUDE.md). The store keeps null inside;
// the ops change it at their boundary.
test('an edge label is some or none, also from a CSV with an empty label field', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'e.csv'), 'src,tgt,rel\na,b,\nb,a,K\n')
  await atask(s, 'g', async () => {
    ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }])
    await ops['io.importCsv']('/g/G', { edges: { path: path.join(dir, 'e.csv'), label: 'rel' } })
    ops['g.addEdges']('/g/G', [{ id: 'x', src: 'a', tgt: 'a' }])
  })
  assert.deepEqual(ops['g.edges']('/g/G').map(e => [e.id, e.label]), [['e0', none], ['e1', some('K')], ['x', none]])
  assert.deepEqual(ops['g.neighbors']('/g/G', 'b').map(e => e.label), [none, some('K')])
  assert.deepEqual(ops['g.edges']('/g/G', { label: 'K' }).map(e => e.id), ['e1'])
  done()
})

test('a prop patch is {set, remove}', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a', props: { k: 1, gone: 2 } }]); ops['g.addEdges']('/g/G', [{ id: 'e', src: 'a', tgt: 'a', props: { w: 1 } }]) })
  s.task('p', () => {
    ops['g.setNodeProps']('/g/G', [['a', { set: { k: 3, n: 'x' }, remove: ['gone'] }], ['a', { remove: ['n'] }]])
    ops['g.setEdgeProps']('/g/G', [['e', { set: { w: 2 } }]])
  })
  assert.deepEqual(ops['g.nodes']('/g/G')[0].props, { k: 3 })
  assert.deepEqual(ops['g.edges']('/g/G')[0].props, { w: 2 })
  const bad = [
    [{ k: 1 }, /argument 2 of g.setNodeProps at \[0\]\[1\]\.k is not a key of it: use set or remove/],
    [{ set: { k: 1 }, remove: ['k'] }, /the patch of node a sets and removes k/],
    [{ remove: 'k' }, /at \[0\]\[1\]\.remove must be a list/],
    [{ set: [1] }, /at \[0\]\[1\]\.set must be an object/],
    ['k', /at \[0\]\[1\] must be an object/],
  ]
  for (const [p, re] of bad) assert.throws(() => s.task('bad', () => ops['g.setNodeProps']('/g/G', [['a', p]])), re)
  done()
})

test('view.bounds gives the box of the placed nodes of a view, with each disc whole, or none', () => {
  const { s, ops, cam, done } = fresh()
  const many = Array.from({ length: 1200 }, (_, i) => `m${String(i).padStart(4, '0')}`)
  s.task('g', () => {
    ops['g.addGraph']('/g/G')
    ops['g.addNodes']('/g/G', [...['a', 'b', 'c', 'free'], ...many].map(id => ({ id })))
    ops['view.show']('/g/G/main', [{ id: 'a', radius: 3 }, 'b', { id: 'c', radius: none }, 'free'])
    ops['view.place']('/g/G/main', [['a', 10, 20], ['b', -5, 40], ['c', 0, 0]])
    ops['view.show']('/g/G/loose', ['free', 'a'])
    ops['view.show']('/g/G/many', many)
    ops['view.place']('/g/G/many', many.map((id, i) => [id, i, -i]))
  })
  const all = ops['view.bounds']('/g/G/main')
  assert.deepEqual(all, some({ x0: -5, y0: 0, x1: 13, y1: 40 }), 'the disc of a is whole, and free has no position')
  assert.deepEqual(ops['view.bounds'](`/g/G/main/:${s.viewOf('G', 'main')}`), all, 'the path of a view id reads that view')
  assert.deepEqual(ops['view.bounds']('/g/G/main', { ids: ['a'] }), some({ x0: 7, y0: 17, x1: 13, y1: 23 }))
  assert.deepEqual(ops['view.bounds']('/g/G/main', { ids: ['b'] }), some({ x0: -5, y0: 40, x1: -5, y1: 40 }), 'one point: a box with no area')
  assert.deepEqual(ops['view.bounds']('/g/G/main', { ids: ['b', 'c', 'nope', 'free', 'b'] }), some({ x0: -5, y0: 0, x1: 0, y1: 40 }), 'an id that the view does not have and a node with no position are not in the box')
  for (const [o, why] of [[{ ids: [] }, 'no id'], [{ ids: ['nope'] }, 'an id that the view does not have'], [{ ids: ['free'] }, 'a node with no position']]) assert.deepEqual(ops['view.bounds']('/g/G/main', o), none, why)
  assert.deepEqual(ops['view.bounds']('/g/G/loose'), none, 'a view with no placed node')
  assert.deepEqual(ops['view.bounds']('/g/G/many'), some({ x0: 0, y0: -1199, x1: 1199, y1: 0 }), 'more rows than a paged read gives')
  assert.throws(() => ops['view.bounds']('/g/G/nope'), /no view named nope in graph G/)
  const join = (p, q) => p.tag === 'none' ? q : q.tag === 'none' ? p : some({ x0: Math.min(p.value.x0, q.value.x0), y0: Math.min(p.value.y0, q.value.y0), x1: Math.max(p.value.x1, q.value.x1), y1: Math.max(p.value.y1, q.value.y1) })
  const parts = [['a'], ['free'], ['b', 'c'], []].map(ids => ops['view.bounds']('/g/G/main', { ids }))
  assert.deepEqual(parts.reduce(join, none), all, 'the boxes of the parts join to the box of the whole')
  ops['cam.fly']('/g/G/main', { ...who, box: all.value, ms: 0 })
  assert.deepEqual(cam.flew, { ...who, box: all.value, ms: 0 })
  ops['cam.fly']('/g/G/main', { ...who, box: ops['view.bounds']('/g/G/main', { ids: ['b'] }).value })
  assert.deepEqual(cam.flew, { ...who, box: { x0: -5, y0: 40, x1: -5, y1: 40 } }, 'cam.fly takes a box with no area')
  done()
})

test('cam.viewport is some viewport, or none when no page shows the graph', () => {
  const { ops, cam, done } = fresh()
  assert.deepEqual(ops['cam.viewport']('/g/G/main', who), none)
  cam.open = 1
  assert.deepEqual(ops['cam.viewport']('/g/G/main', who), some({ x: 1, y: 2, zoom: 3, width: 4, height: 5 }))
  done()
})

test('cam.select sorts the ids, drops repeats and gives a missing list as empty, and refuses a selection over the limit', () => {
  const { ops, cam, done } = fresh()
  cam.open = 1
  assert.deepEqual(ops['cam.select']('/g/G/main', { ...who, nodes: ['b', 'a', 'b'] }), [{ ...who, view: 1, nodes: ['a', 'b'], edges: [] }])
  assert.deepEqual(cam.selected, { ...who, items: { nodes: ['a', 'b'], edges: [] } })
  const many = n => Array.from({ length: n }, (_, i) => `n${i}`)
  ops['cam.select']('/g/G/main', { ...who, nodes: many(SELECTION_MAX - 1), edges: ['e'] })
  assert.throws(() => ops['cam.select']('/g/G/main', { ...who, nodes: many(SELECTION_MAX), edges: ['e'] }), /at most 10000 ids/)
  assert.throws(() => ops['cam.select']('/g/G/main', { ...who, nodes: ['x'.repeat(2 << 20)] }), /bytes as JSON/)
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
    await call('g.addGraph', '/g/G'); await call('g.addGraph', '/g/T')
    await call('io.importCsv', '/g/G', { nodes: { path: path.join(dir, 'n.csv'), label: 'kind' }, edges: { path: path.join(dir, 'e.csv'), label: 'rel' } })
    await call('g.addNodes', '/g/T', [{ id: 't' }]); await call('g.addEdges', '/g/T', [{ id: 'tt', src: 't', tgt: 't' }])
    await call('g.addEdges', '/g/G', [{ id: 'x', src: 'a', tgt: 'a' }, { id: 'u', ends: ['a', 'b'] }])
    await call('g.setNodeProps', '/g/G', [['a', { set: { k: 1 } }]]); await call('g.setEdgeProps', '/g/G', [['x', { set: { k: 1 } }]])
    await call('g.addHom', '/h/h', '/g/G', '/g/T'); await call('g.mapNodes', '/h/h', [['a', 't']]); await call('g.mapEdges', '/h/h', [['x', 'tt']])
  })
  await atask(s, 'v', async () => {
    const v = await call('view.make', '/g/G', { positions: [['a', 1, 2]] }); await call('view.name', `/g/G/main/:${v}`)
    const w = await call('view.place', `/g/G/:${v}`, [['b', 3, 4]]); await call('view.layout', `/g/G/:${w}`, { rounds: 1 }); await call('view.refresh', '/g/G/main')
    await call('view.show', '/g/G/tmp', ['a']); await call('view.add', '/g/G/tmp', ['b']); await call('view.remove', '/g/G/tmp', ['b']); await call('view.drop', '/g/G/tmp')
    await call('view.look', '/g/G/main', { nodes: [{ id: 'a', radius: 2, color: '#f80' }], edges: [{ id: 'x', title: 'self' }] })
  })
  await atask(s, 'rm', async () => { await call('g.removeEdges', '/g/G', ['x']); await call('g.addNodes', '/g/G', [{ id: 'z' }]); await call('g.removeNodes', '/g/G', ['z']) })
  for (const [op, ...a] of [['g.checkHom', '/h/h'], ['g.graphs'], ['g.homs'], ['g.mapOf', '/h/h'], ['g.count', '/g/G'], ['g.nodes', '/g/G'], ['g.edges', '/g/G'], ['g.neighbors', '/g/G', 'a'], ['g.darts', '/g/G'],
    ['view.get', '/g/G/:1'], ['view.nodes', '/g/G/main/:1'], ['view.nodeLooks', '/g/G/main'], ['view.edgeLooks', '/g/G/main'], ['view.bounds', '/g/G/main'], ['view.bounds', '/g/G/main', { ids: [] }], ['view.pages', '/g/G'], ['view.names', '/g/G'], ['view.names'], ['view.of', '/g/G/nope'], ['io.readCsv', path.join(dir, 'n.csv')], ['cam.fly', '/g/G/main', { ...who, x: 0, y: 0, zoom: 1 }], ['cam.go', '/g/G/main', '/g/H/other', who], ['cam.selection', '/g/G/main'], ['cam.select', '/g/G/main', { ...who, nodes: ['a'] }],
    ['g.undo', '/g/G'], ['g.history', '/g/G'], ['g.history', '/h/h'], ['g.history'], ['g.undo'], ['g.undo'], ['g.undo'], ['g.undo']]) await call(op, ...a)
  cam.open = 0
  await call('cam.viewport', '/g/G/main', who)
  assert.deepEqual(await call('cam.snapshot', '/g/G/main', { session: 'session-1' }), { kind: 'noPage', session: 'session-1' })
  assert.deepEqual(await call('cam.render', '/g/G/main'), { kind: 'noPage' })
  assert.deepEqual(Object.keys(ops).filter(k => k.includes('.') && !called.has(k)), [], 'each op is called')
  done()
})

// U: a - b (undirected, u), a -> b and b -> a (directed, d1 and d2), b - b (an undirected loop, l), a -> a (a directed loop, m).
function sorts(ops, s) {
  s.task('sorts', () => {
    ops['g.addGraph']('/g/U'); ops['g.addNodes']('/g/U', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    ops['g.addEdges']('/g/U', [{ id: 'u', ends: ['a', 'b'], label: 'cooperates' }, { id: 'd1', src: 'a', tgt: 'b' }, { id: 'd2', src: 'b', tgt: 'a' }, { id: 'l', ends: ['b', 'b'] }, { id: 'm', src: 'a', tgt: 'a' }])
  })
}

test('an edge is directed {src, tgt} or undirected {ends}: a read gives the ends in the shape that g.addEdges takes', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const edges = ops['g.edges']('/g/U')
  assert.deepEqual(edges.find(e => e.id === 'u'), { id: 'u', ends: ['a', 'b'], label: some('cooperates'), props: {} })
  assert.deepEqual(edges.find(e => e.id === 'd1'), { id: 'd1', src: 'a', tgt: 'b', label: none, props: {} })
  assert.deepEqual(edges.map(e => 'ends' in e), [false, false, true, false, true], 'd1, d2, l, m, u')
  assert.deepEqual(ops['g.count']('/g/U'), { nodes: 3, edges: 5 })
  assert.deepEqual(ops['g.neighbors']('/g/U', 'b').map(e => e.id), ['d1', 'd2', 'l', 'u'], 'each edge once, also the loop')
  // The ends of a read go back into a write with no change, in a second graph. The label is an Option in a read and a string in a write.
  s.task('copy', () => {
    ops['g.addGraph']('/g/V'); ops['g.addNodes']('/g/V', [{ id: 'a' }, { id: 'b' }])
    ops['g.addEdges']('/g/V', edges.map(({ label, ...e }) => label.tag === 'some' ? { ...e, label: label.value } : e))
  })
  assert.deepEqual(ops['g.edges']('/g/V'), edges)
  done()
})

test('g.addEdges refuses an edge with both shapes, with half a shape, or with ends that are not two node ids', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const add = e => () => s.task('bad', () => ops['g.addEdges']('/g/U', [e]))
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
  assert.equal(ops['g.count']('/g/U').edges, 5, 'no refused edge is in the graph')
  done()
})

test('g.darts: a directed edge is one dart, an undirected edge is two, and an undirected self-loop is its own rev', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  const darts = ops['g.darts']('/g/U')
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
  assert.equal(sum, 2 * ops['g.count']('/g/U').edges - 1, 'the sum of the degrees is 2|E| minus the undirected self-loops')
  // A page is a page of edges, and a filter selects edges.
  assert.deepEqual(ops['g.darts']('/g/U', { label: 'cooperates' }).map(d => [d.edge, d.half]), [['u', 0], ['u', 1]])
  assert.deepEqual(ops['g.darts']('/g/U', { limit: 1, offset: 4 }).map(d => [d.edge, d.half]), [['u', 0], ['u', 1]], 'the two darts of an edge stay in one page')
  assert.deepEqual(ops['g.darts']('/g/U', { limit: 2 }).map(d => d.edge), ['d1', 'd2'])
  s.task('more', () => ops['g.removeEdges']('/g/U', ['u']))
  const older = ops['g.history']('/g/U')[0].version
  assert.equal(ops['g.darts']('/g/U', { version: older }).length, 6, 'the darts of an older version')
  assert.equal(ops['g.darts']('/g/U').length, 4)
  done()
})

test('a hom through the ops: the ends of an undirected edge match in either order, and the sort is kept', () => {
  const { s, ops, done } = fresh()
  sorts(ops, s)
  s.task('kinds', () => {
    ops['g.addGraph']('/g/K'); ops['g.addNodes']('/g/K', [{ id: 'x' }, { id: 'y' }])
    ops['g.addEdges']('/g/K', [{ id: 'U', ends: ['y', 'x'] }, { id: 'D', src: 'x', tgt: 'y' }])
  })
  s.task('typing', () => { ops['g.addHom']('/h/t', '/g/U', '/g/K'); ops['g.mapNodes']('/h/t', [['a', 'x'], ['b', 'y']]); ops['g.mapEdges']('/h/t', [['u', 'U'], ['d1', 'D']]) })
  assert.deepEqual(ops['g.checkHom']('/h/t').broken, [])
  assert.throws(() => s.task('bad', () => ops['g.mapEdges']('/h/t', [['d2', 'U']])), /hom t: these mapped edges do not go to an edge of their sort between the images of their ends: d2/)
  assert.throws(() => s.task('bad', () => ops['g.mapEdges']('/h/t', [['d2', 'D']])), /images of their ends: d2/, 'a directed edge keeps its order')
  done()
})

test('import CSV: undirected makes each row an undirected edge between its two columns', async () => {
  const { dir, s, ops, done } = fresh()
  fs.writeFileSync(path.join(dir, 'n.csv'), 'id\na\nb\n')
  fs.writeFileSync(path.join(dir, 'e.csv'), 'id,from,to,rel,since\ne1,a,b,KNOWS,2020\ne2,b,b,KNOWS,2021\n')
  await atask(s, 'import', async () => {
    ops['g.addGraph']('/g/G')
    assert.deepEqual(await ops['io.importCsv']('/g/G', { nodes: { path: path.join(dir, 'n.csv') }, edges: { path: path.join(dir, 'e.csv'), id: 'id', src: 'from', tgt: 'to', label: 'rel', undirected: true } }), { nodes: 2, edges: 2 })
  })
  assert.deepEqual(ops['g.edges']('/g/G'), [
    { id: 'e1', ends: ['a', 'b'], label: some('KNOWS'), props: { since: '2020' } },
    { id: 'e2', ends: ['b', 'b'], label: some('KNOWS'), props: { since: '2021' } },
  ])
  await atask(s, 'directed', async () => {
    ops['g.addGraph']('/g/H'); ops['g.addNodes']('/g/H', [{ id: 'a' }, { id: 'b' }])
    await ops['io.importCsv']('/g/H', { edges: { path: path.join(dir, 'e.csv'), id: 'id', src: 'from', tgt: 'to', undirected: false } })
  })
  assert.deepEqual(ops['g.edges']('/g/H').map(e => [e.src, e.tgt]), [['a', 'b'], ['b', 'b']], 'undirected: false, or no undirected: directed edges')
  done()
})

// #229: g.nodes, g.edges and g.darts read by a list of ids, for example the ids of cam.selection.
test('g.nodes, g.edges and g.darts take ids; a list of more than a selection can hold is refused', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => {
    ops['g.addGraph']('/g/G')
    ops['g.addNodes']('/g/G', [{ id: 'a', labels: ['P'], props: { k: 1 } }, { id: 'b' }, { id: 'c' }])
    ops['g.addEdges']('/g/G', [{ id: 'e1', src: 'a', tgt: 'b', label: 'r', props: { w: 1 } }, { id: 'e2', src: 'b', tgt: 'c' }, { id: 'e3', ends: ['a', 'c'] }])
  })
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: ['c', 'a', 'gone'] }), [{ id: 'a', labels: ['P'], props: { k: 1 } }, { id: 'c', labels: [], props: {} }])
  assert.deepEqual(ops['g.edges']('/g/G', { ids: ['e2', 'e1'] }).map(e => [e.id, e.label]), [['e1', some('r')], ['e2', none]], 'an edge row has the shape of g.edges')
  assert.deepEqual(ops['g.darts']('/g/G', { ids: ['e3', 'e1'] }).map(d => d.edge), ['e1', 'e3', 'e3'], 'the darts of the edges with these ids: an undirected edge has two')
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: ['a', 'b'], label: 'P' }).map(n => n.id), ['a'], 'ids and label must both match')
  const v1 = ops['g.history']('/g/G').at(-1).version
  s.task('rm', () => ops['g.removeNodes']('/g/G', ['a']))
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: ['a'] }), [])
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: ['a'], version: v1 }).map(n => n.id), ['a'], 'with the version of a view, the read gives the item that the page shows')
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: [] }), [])
  // g.darts takes the same options as g.edges: the label, the where, the version and the page select edges.
  const dartsOf = o => ops['g.darts']('/g/G', { ids: ['e1', 'e2', 'e3'], ...o }).map(d => d.edge)
  assert.deepEqual(dartsOf({}), ['e2'], 'the edges of the removed node are removed')
  assert.deepEqual(dartsOf({ version: v1 }), ['e1', 'e2', 'e3', 'e3'])
  assert.deepEqual(dartsOf({ version: v1, label: 'r' }), ['e1'])
  assert.deepEqual(dartsOf({ version: v1, where: { w: 1 } }), ['e1'])
  assert.deepEqual(dartsOf({ version: v1, limit: 1, offset: 2 }), ['e3', 'e3'], 'a page counts edges: the third edge has two darts')
  // The most ids: what one selection can hold, so each result of cam.selection is a legal argument.
  const many = n => Array.from({ length: n }, (_, i) => `x${i}`)
  assert.deepEqual(ops['g.nodes']('/g/G', { ids: many(SELECTION_MAX) }), [])
  for (const op of ['g.nodes', 'g.edges', 'g.darts'])
    assert.throws(() => ops[op]('/g/G', { ids: many(SELECTION_MAX + 1) }), new RegExp(`^Error: argument 2 of ${op.replace('.', '\\.')} at \\.ids must be a list of at most ${SELECTION_MAX} ids: read the rest with one more op$`))
  assert.throws(() => ops['g.nodes']('/g/G', { ids: 'a' }), /^Error: argument 2 of g\.nodes at \.ids must be a list$/)
  assert.throws(() => ops['g.nodes']('/g/G', { ids: ['a', 1] }), /^Error: argument 2 of g\.nodes at \.ids\[1\] must be a string$/)
  // More than 1000 rows with no limit throw, as for a read with no ids: the ids do not change the rule of a page.
  s.task('many', () => ops['g.addNodes']('/g/G', many(1001).map(id => ({ id }))))
  assert.throws(() => ops['g.nodes']('/g/G', { ids: many(1001) }), /^Error: g\.nodes gives more than 1000 rows: give limit \(and offset\) to read a page/)
  assert.equal(ops['g.nodes']('/g/G', { ids: many(1001), limit: 1000, offset: 1000 }).length, 1)
  assert.equal(ops['g.nodes']('/g/G', { ids: many(1000) }).length, 1000)
  done()
})

test('a where value that is not a scalar is refused, and the error names no null', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a', props: { k: 1 } }]) })
  assert.throws(() => ops['g.nodes']('/g/G', { where: { k: [1] } }), /^Error: argument 2 of g.nodes at \.where\.k must be a string, a number or a boolean$/)
  done()
})

// Each param of each op in edsl/: the depth-aware split keeps a nested { a, b } as one param.
function declaredParams() {
  const dir = path.join(REPO, 'plugins/quiver/server/edsl')
  const out = new Map()
  for (const ns of fs.readdirSync(dir).map(f => f.replace(/\.d\.ts$/, '')).filter(n => n !== 'types' && n !== 'run'))
    for (const [, name, params] of fs.readFileSync(path.join(dir, `${ns}.d.ts`), 'utf8').matchAll(/function (\w+)(?:<[^(]*>)?\((.*)\): Op</g)) {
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
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a', props: { k: 1 } }, { id: 'b' }]) })
  const cases = [
    [() => ops['g.nodes']('/g/G', { wher: { k: 1 } }), /^Error: argument 2 of g\.nodes at \.wher is not a key of it: use label, where, version, ids, limit or offset$/],
    [() => ops['g.nodes']('/g/G', { limt: 1 }), /at \.limt is not a key of it/],
    [() => ops['g.nodes']('/g/G', { where: 'k=1' }), /^Error: argument 2 of g\.nodes at \.where must be an object$/],
    [() => ops['g.count']('/g/G', {}, 'extra'), /^Error: g\.count takes up to 2 arguments, not 3$/],
    [() => ops['g.addGraph'](), /^Error: argument 1 of g\.addGraph is missing: it must be the path of a graph: a string such as \/g\/<graph>$/],
    [() => ops['g.addNodes']('/g/G', [{ id: 'c', prop: { k: 1 } }]), /^Error: argument 2 of g\.addNodes at \[0\]\.prop is not a key of it: use id, labels or props$/],
    [() => ops['g.addNodes']('/g/G', [{ labels: [] }]), /^Error: argument 2 of g\.addNodes at \[0\]\.id is missing: it must be a string$/],
    [() => ops['g.addNodes']('/g/G', [{ id: 'c', labels: 'P' }]), /at \[0\]\.labels must be a list$/],
    [() => ops['g.setNodeProps']('/g/G', [['a', { set: { k: 2 } }, 'x']]), /at \[0\] must be a list of 2$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, node: 'a', zoom: 1, x: 1 }), /^Error: argument 2 of cam\.fly at \.x is not a key of it: use session, node, zoom or ms$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, x: 1, zoom: 1 }), /^Error: argument 2 of cam\.fly at \.y is missing: it must be a number$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, node: 'a' }), /^Error: argument 2 of cam\.fly at \.zoom is missing: it must be a number$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 0, y0: 0, x1: 1, y1: 1 }, zoom: 1 }), /^Error: argument 2 of cam\.fly at \.zoom is not a key of it: use session, box or ms$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 0, y0: 0, x1: 1, y1: 1 }, node: 'a' }), /^Error: argument 2 of cam\.fly at \.node is not a key of it: use session, box or ms$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 0, y0: 0, x1: 1 } }), /^Error: argument 2 of cam\.fly at \.box\.y1 is missing: it must be a number$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 2, y0: 0, x1: 1, y1: 1 } }), /^Error: argument 2 of cam\.fly at \.box must be a box \{x0, y0, x1, y1\} of finite numbers with x0 <= x1 and y0 <= y1$/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 0, y0: NaN, x1: 1, y1: 1 } }), /at \.box must be a box/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: -1e308, y0: 0, x1: 1e308, y1: 1 } }), /at \.box must be a box/],
    [() => ops['cam.fly']('/g/G/main', { ...who, box: { x0: 1e308, y0: 0, x1: 1.1e308, y1: 1 } }), /at \.box must be a box/],
    ...[['cam.fly', 2, { x: 0, y: 0, zoom: 1 }], ['cam.fly', 2, { node: 'a', zoom: 1 }], ['cam.fly', 2, { box: { x0: 0, y0: 0, x1: 1, y1: 1 } }], ['cam.viewport', 2, {}], ['cam.select', 2, { nodes: ['a'] }], ['cam.go', 3, {}], ['cam.snapshot', 2, { scale: 1 }]].flatMap(([op, n, o]) => {
      const call = (...last) => () => ops[op]('/g/G/main', ...n === 3 ? ['/g/G/main'] : [], ...last)
      const error = text => ({ message: `argument ${n} of ${op} ${text}` }), want = 'must be the id of a web session: 8 to 64 letters, digits, "_" or "-"'
      return [[call(), error('is missing: it must be an object')], [call(o), error(`at .session is missing: it ${want}`)],
        ...['', 'short-1', 'x'.repeat(65), 'has space', 'session-1\n', 12345678].map(session => [call({ ...o, session }), error(`at .session ${want}`)])]
    }),
    [() => ops['cam.snapshot']('/g/G/main', { session: 'session-1', px: 600 }), /^Error: argument 2 of cam\.snapshot at \.px is not a key of it: use session or scale$/],
    [() => ops['cam.snapshot']('/g/G/main', { session: 'session-1', box: { x0: 0, y0: 0, x1: 1, y1: 1 } }), /^Error: argument 2 of cam\.snapshot at \.box is not a key of it: use session or scale$/],
    [() => ops['cam.render']('/g/G/main', { scale: 0.5 }), /^Error: argument 2 of cam\.render at \.scale is not a key of it: use box or px$/],
    [() => ops['view.bounds']('/g/G/main', { ids: 'a' }), /^Error: argument 2 of view\.bounds at \.ids must be a list$/],
    [() => ops['view.place']('/g/G/:1', [['a', 1]]), /at \[0\] must be a list of 3$/],
    [() => ops['cam.go']('/g/G/main'), /^Error: argument 2 of cam\.go is missing: it must be the path of a view: a string such as \/g\/<graph>\/<name>$/],
    [() => ops['cam.go'](true, '/g/G/main'), /^Error: argument 1 of cam\.go must be the path of a view: a string such as \/g\/<graph>\/<name>$/],
    [() => ops['cam.go']('G', '/g/G/main'), /^Error: G is not the path of a view: give \/g\/<graph>\/<name>, \/g\/<graph>\/<name>\/:<id> or \/g\/<graph>\/:<id>$/],
    [() => ops['cam.go']('/g/G/main/:3?t=abc', '/g/G/main'), /is not the path of a view: .* \(the path without the token, \?t=\.\.\.\)$/],
    [() => ops['cam.viewport']('/g/G', who), /^Error: \/g\/G is not the path of a view/],
    [() => ops['cam.viewport']('/g/G/v/:3', who), /^Error: \/g\/G\/v\/:3 is not the path of a view/],
    // A call of 0.13 gets the form of the path, not the error of its argument count or of a later argument.
    [() => ops['view.show']('G', 'main', ['a']), /^Error: G is not the path of a view: give /],
    [() => ops['view.get']('G', 'main'), /^Error: G is not the path of a view: give /],
    [() => ops['view.get']('G', 1), /^Error: G is not the path of a view: give /],
    [() => ops['view.nodes']('G', 'main', { limit: 1 }), /^Error: G is not the path of a view: give /],
    [() => ops['view.name']('G', 'main', 1), /^Error: G is not the path of a view name at a view id: give \/g\/<graph>\/<name>\/:<id>$/],
    [() => ops['view.of']('G', 'main'), /^Error: G is not the path of a view name: give /],
    [() => ops['g.mapNodes']('h', 'not pairs'), /^Error: h is not the path of a hom: give /],
    [() => ops['g.addHom']('h', 'G', 'G'), /^Error: h is not the path of a hom: give /],
    // Each kind of path refuses the forms of the other kinds, and an id of the old form.
    [() => ops['g.nodes']('G'), /^Error: G is not the path of a graph: give \/g\/<graph>$/],
    [() => ops['g.nodes']('/g/G/main'), /^Error: \/g\/G\/main is not the path of a graph: give \/g\/<graph>$/],
    [() => ops['g.nodes']('/g/a b'), /is not the path of a graph/],
    [() => ops['g.nodes']('/h/G'), /is not the path of a graph/],
    [() => ops['view.get']('/g/G'), /^Error: \/g\/G is not the path of a view/],
    [() => ops['view.get']('/g/G/main/:0'), /is not the path of a view/],
    [() => ops['view.get']('/g/G/main/:1/x'), /is not the path of a view/],
    [() => ops['view.name']('/g/G/main'), /^Error: \/g\/G\/main is not the path of a view name at a view id: give \/g\/<graph>\/<name>\/:<id>$/],
    [() => ops['view.name']('/g/G/:1'), /is not the path of a view name at a view id/],
    [() => ops['view.name']('/g/G/v/:1'), /is not the path of a view name at a view id/],
    [() => ops['view.name']('/g/G/main/:1', 1), /^Error: view\.name takes up to 1 arguments, not 2$/],
    [() => ops['view.drop']('/g/G/v'), /is not the path of a view name/],
    [() => ops['view.drop']('/g/G/:1'), /is not the path of a view name/],
    [() => ops['view.of']('/g/G'), /is not the path of a view name/],
    [() => ops['g.mapOf']('h'), /^Error: h is not the path of a hom: give \/h\/<hom>$/],
    [() => ops['g.mapOf']('/g/G'), /is not the path of a hom/],
    [() => ops['g.addHom']('/h/h', 'G', '/g/G'), /^Error: G is not the path of a graph/],
    [() => ops['g.addHom']('/h/h', '/g/G', '/g/G', { from: 'k' }), /^Error: k is not the path of a hom/],
    [() => ops['g.addHom']('/h/h', '/g/G', '/g/G', { from: 1 }), /^Error: argument 4 of g\.addHom at \.from must be the path of a hom: a string such as \/h\/<hom>$/],
    [() => ops['g.undo']('/g/G/main'), /^Error: \/g\/G\/main is not the path of a graph or a hom: give \/g\/<graph> or \/h\/<hom>$/],
    [() => ops['g.undo']('G'), /is not the path of a graph or a hom/],
    [() => ops['g.undo']({ hom: 'h' }), /^Error: argument 1 of g\.undo must be the path of a graph or a hom: a string such as \/g\/<graph> or \/h\/<hom>$/],
    [() => ops['g.history'](3), /^Error: argument 1 of g\.history must be the path of a graph or a hom/],
  ]
  for (const [call, re] of cases) assert.throws(call, re)
  assert.equal(s.nodes('G').length, 2, 'no refused call wrote')
  done()
})

test('a prop value that is an Option is refused: the store keeps values, not Options', () => {
  const { s, ops, done } = fresh()
  s.task('g', () => { ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }]); ops['g.addEdges']('/g/G', [{ id: 'e', src: 'a', tgt: 'b' }]) })
  const msg = 'is an Option: for some(v) give v, and for none leave the key out (in a patch, remove the key)'
  const cases = [
    [() => ops['g.addNodes']('/g/G', [{ id: 'c', props: { note: none } }]), `argument 2 of g.addNodes at [0].props.note ${msg}`],
    [() => ops['g.addEdges']('/g/G', [{ id: 'f', src: 'a', tgt: 'b', props: { w: some(1) } }]), `argument 2 of g.addEdges at [0].props.w ${msg}`],
    [() => ops['g.setNodeProps']('/g/G', [['a', { set: { note: { value: 'x', tag: 'some' } } }]]), `argument 2 of g.setNodeProps at [0][1].set.note ${msg}`],
    [() => ops['g.setEdgeProps']('/g/G', [['e', { set: { note: { tag: 'none' } } }]]), `argument 2 of g.setEdgeProps at [0][1].set.note ${msg}`],
  ]
  for (const [call, text] of cases) assert.throws(call, { message: text })
  // Only those two exact shapes: a value with a tag field and other keys, or an Option deeper inside, is a value.
  s.task('ok', () => ops['g.addNodes']('/g/G', [{ id: 'd', props: { kind: { tag: 'none', why: 'x' }, list: [none], t: { tag: 'some' } } }]))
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
  s.task('g', () => ops['g.addGraph']('/g/G'))
  const n = path.join(dir, 'n.csv'), e = path.join(dir, 'e.csv')
  for (const [o, col] of [[{ nodes: { path: n, label: 'knd' } }, 'knd'], [{ nodes: { path: n, id: 'key' } }, 'key'], [{ edges: { path: e, src: 'from', tgt: 'to', label: 'rel' } }, 'rel'], [{ edges: { path: e } }, 'src']])
    await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('/g/G', o)), { message: new RegExp(`has no column "${col}": its columns are `) })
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
  s.task('g', () => ops['g.addGraph']('/g/G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('/g/G', { nodes: { path: f } })), msg)
  await atask(s, 'i', () => ops['io.importCsv']('/g/G', { nodes: { path: f, ragged: true } }))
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
  s.task('g', () => ops['g.addGraph']('/g/G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('/g/G', { nodes: { path: f, label: 'k' } })),
    /h\.csv has the column "k" 2 times: rename one of them/)
  await atask(s, 'i', () => ops['io.importCsv']('/g/G', { nodes: { path: f, label: 'k (2)' } }))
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
  s.task('g', () => ops['g.addGraph']('/g/G'))
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('/g/G', { nodes: { path: f, label: '' } })), /e\.csv has no column "": its columns are id, kind/)
  fs.writeFileSync(f, 'src,tgt\na,b\n')
  await assert.rejects(atask(s, 'i', () => ops['io.importCsv']('/g/G', { edges: { path: f, id: '' } })), /has no column ""/)
  done()
})

test('a paged read with no limit refuses more than 1000 rows, and a read with a limit gives its page', () => {
  const { s, ops, done } = fresh()
  const many = Array.from({ length: 1001 }, (_, i) => ({ id: `n${String(i).padStart(4, '0')}` }))
  s.task('g', () => {
    ops['g.addGraph']('/g/G'); ops['g.addNodes']('/g/G', [...many, { id: 'hub' }])
    ops['g.addEdges']('/g/G', many.map((n, i) => ({ id: `e${i}`, src: 'hub', tgt: n.id })))
  })
  const v = s.task('v', () => ops['view.make']('/g/G'))
  const msg = (what, more = '') => ({ message: `${what} gives more than 1000 rows: give limit (and offset) to read a page${more}` })
  assert.throws(() => ops['g.nodes']('/g/G'), msg('g.nodes', '; g.count gives the number of nodes of the graph'))
  assert.throws(() => ops['g.edges']('/g/G', {}), msg('g.edges', '; g.count gives the number of edges of the graph'))
  assert.throws(() => ops['g.neighbors']('/g/G', 'hub'), msg('g.neighbors'))
  assert.throws(() => ops['view.nodes'](`/g/G/:${v}`), msg('view.nodes', '; view.get(at).nodes gives the number of nodes of the view'))
  assert.equal(ops['g.nodes']('/g/G', { limit: 2000 }).length, 1002)
  assert.equal(ops['g.nodes']('/g/G', { offset: 1000, limit: 1000 }).length, 2)
  assert.equal(ops['g.nodes']('/g/G', { label: 'none' }).length, 0, 'a filter that gives few rows needs no limit')
  done()
})

// #164: a look for each node and edge of a view.
function looked() {
  const t = fresh()
  t.s.task('g', () => {
    t.ops['g.addGraph']('/g/G')
    t.ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    t.ops['g.addEdges']('/g/G', [{ id: 'ab', src: 'a', tgt: 'b' }, { id: 'bc', src: 'b', tgt: 'c' }])
  })
  return t
}
const nodeLook = (radius, color, title) => ({ radius, color, title })

test('looks: view.show takes a look with an id, and view.nodeLooks gives each field as the value or none', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('/g/G/main', ['a', { id: 'b', radius: 3, color: '#f80' }], { edges: [{ id: 'ab', width: 0.5, title: 'knows' }] }))
  assert.deepEqual(ops['view.nodeLooks']('/g/G/main'), [['b', nodeLook(3, '#f80', none)]], 'a node with no look has no row')
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main'), [['ab', { width: 0.5, color: none, title: 'knows' }]])
  const d = s.drawView(s.viewOf('G', 'main'))
  assert.deepEqual(d.nodes.map(n => n[1]), [[], [['radius', 3], ['color', '#f80']]])
  assert.deepEqual(d.edges.map(e => e[3]), [[['width', 0.5], ['title', 'knows']]])
  done()
})

test('looks: a write on a view keeps the looks of the items that stay, and an edge that leaves loses its look', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('/g/G/main', [{ id: 'a', title: 'A' }, 'b', 'c'], { edges: [{ id: 'ab', color: '#00ff00' }, { id: 'bc', width: 2 }] })
    ops['view.place']('/g/G/main', [['a', 1, 1]])
    ops['view.layout']('/g/G/main', { rounds: 1, keep: 'among' })
    ops['view.add']('/g/G/main', ['a'])
    ops['view.remove']('/g/G/main', ['c'])
  })
  assert.deepEqual(ops['view.nodeLooks']('/g/G/main'), [['a', nodeLook(none, none, 'A')]])
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main').map(r => r[0]), ['ab'], 'bc left with c, with no error')
  s.task('rm', () => ops['g.removeEdges']('/g/G', ['ab']))
  s.task('r', () => ops['view.refresh']('/g/G/main'))
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main'), [], 'the newest version has no edge ab')
  assert.deepEqual(ops['view.nodeLooks']('/g/G/main').map(r => r[0]), ['a'])
  done()
})

test('looks: view.look changes only the fields given, none removes one, and the nodes and positions stay', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('/g/G/main', [{ id: 'a', radius: 1, color: '#123' }, 'b'], { edges: [{ id: 'ab', width: 1, title: 't' }] })
    ops['view.place']('/g/G/main', [['b', 5, 6]])
    ops['view.look']('/g/G/main', { nodes: [{ id: 'a', color: none, title: 'A' }, { id: 'b', radius: 2 }], edges: [{ id: 'ab', title: none }] })
  })
  assert.deepEqual(ops['view.nodeLooks']('/g/G/main'), [['a', nodeLook(1, none, 'A')], ['b', nodeLook(2, none, none)]])
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main'), [['ab', { width: 1, color: none, title: none }]])
  assert.deepEqual(ops['view.nodes']('/g/G/main'), [['a', none], ['b', some({ x: 5, y: 6 })]])
  s.task('clear', () => ops['view.look']('/g/G/main', { edges: [{ id: 'ab', width: none }] }))
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main'), [], 'a look with no field is no look')
  done()
})

test('looks: a look that the code reads can be written back as it is', () => {
  const { s, ops, done } = looked()
  s.task('v', () => {
    ops['view.show']('/g/G/main', [{ id: 'a', radius: 1, title: 'A' }, { id: 'b', color: '#123' }, 'c'], { edges: [{ id: 'ab', width: 2, color: '#fff' }, { id: 'bc', title: 't' }] })
    ops['view.show']('/g/G/copy', ['a', 'b', 'c'])
  })
  const nodes = ops['view.nodeLooks']('/g/G/main'), edges = ops['view.edgeLooks']('/g/G/main')
  s.task('back', () => ops['view.look']('/g/G/copy', { nodes: nodes.map(([id, l]) => ({ id, ...l })), edges: edges.map(([id, l]) => ({ id, ...l })) }))
  assert.deepEqual([ops['view.nodeLooks']('/g/G/copy'), ops['view.edgeLooks']('/g/G/copy')], [nodes, edges])
  done()
})

test('looks: a look of an item that is not in the view is refused', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('/g/G/main', ['a', 'b']))
  assert.throws(() => s.task('n', () => ops['view.look']('/g/G/main', { nodes: [{ id: 'c', radius: 1 }] })), /look of node "c", which is not in the view/)
  assert.throws(() => s.task('e', () => ops['view.look']('/g/G/main', { edges: [{ id: 'bc', width: 1 }] })), /look of edge "bc", which is not in the view/)
  assert.throws(() => s.task('x', () => ops['view.add']('/g/G/main', ['a'], { edges: [{ id: 'nope', width: 1 }] })), /look of edge "nope", which is not in the view/)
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
  ]) assert.throws(() => s.task('v', () => ops['view.show']('/g/G/main', items)), re, JSON.stringify(items))
  for (const c of ['#abc', '#AABBCC', '#aabbcc80']) s.task('ok', () => ops['view.show']('/g/G/main', [{ id: 'a', color: c }]))
  done()
})

test('looks: view.make takes looks, and with from copies the looks of that view', () => {
  const { s, ops, done } = looked()
  const [v, w] = s.task('v', () => {
    const v = ops['view.make']('/g/G', { ids: [{ id: 'a', radius: 4 }, 'b', 'c'], edges: [{ id: 'bc', color: '#fff' }] })
    return [v, ops['view.make']('/g/G', { ids: ['a', { id: 'b', title: 'B' }], from: `/g/G/:${v}` })]
  })
  assert.deepEqual(ops['view.nodeLooks'](`/g/G/:${v}`).map(r => r[0]), ['a'])
  assert.deepEqual(ops['view.nodeLooks'](`/g/G/:${w}`), [['a', nodeLook(4, none, none)], ['b', nodeLook(none, none, 'B')]])
  assert.deepEqual(ops['view.edgeLooks'](`/g/G/:${w}`), [], 'c is not in w, so bc is not')
  done()
})

test('looks: a change of a look only is a change of the drawn view', () => {
  const { s, ops, done } = looked()
  const v = s.task('v', () => ops['view.show']('/g/G/main', ['a', 'b']))
  const w = s.task('l', () => ops['view.look']('/g/G/main', { nodes: [{ id: 'a', color: '#f00' }], edges: [{ id: 'ab', width: 2 }] }))
  const dv = s.drawView(v), dw = s.drawView(w)
  assert.deepEqual(dw.nodes.filter((n, i) => JSON.stringify(n) !== JSON.stringify(dv.nodes[i])).map(n => n[0]), ['a'])
  assert.deepEqual(dw.edges.map(e => [e[2], e[3]]), [['ab', [['width', 2]]]])
  done()
})

test('a read of a view that does not match its graph gives what it can, and one warning for each problem of each view in the run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ops-'))
  const file = path.join(dir, 'quiver.db')
  const s = openStore(file)
  const warnings = []
  const ops = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none }, { warn: w => warnings.push(w) })
  s.task('g', () => {
    ops['g.addGraph']('/g/G')
    ops['g.addNodes']('/g/G', [{ id: 'a' }, { id: 'b' }])
    ops['g.addEdges']('/g/G', [{ id: 'ab', src: 'a', tgt: 'b' }])
    ops['view.show']('/g/G/main', [{ id: 'a', radius: 1 }, 'b'], { edges: [{ id: 'ab', width: 2 }] })
  })
  const w = s.viewOf('G', 'main'), at = s.view(w).version
  assert.deepEqual(ops['view.nodes']('/g/G/main').map(r => r[0]), ['a', 'b'])
  assert.deepEqual(warnings, [], 'a view that matches gives no warning')
  const db = new DatabaseSync(file)
  db.exec("DELETE FROM node WHERE graph = 'G' AND id = 'b'; DELETE FROM edge WHERE graph = 'G' AND id = 'ab'")
  db.close()
  const again = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none }, { warn: w => warnings.push(w) })
  assert.deepEqual(again['view.nodes']('/g/G/main').map(r => r[0]), ['a', 'b'])
  assert.deepEqual(again['view.nodeLooks']('/g/G/main').map(r => r[0]), ['a'])
  assert.deepEqual(again['view.edgeLooks']('/g/G/main').map(r => r[0]), ['ab'])
  assert.equal(again['view.get']('/g/G/main').nodes, 2)
  assert.deepEqual(warnings, [
    `view ${w} does not match version ${at} of graph G: it has nodes that the version does not have: "b"`,
    `view ${w} does not match version ${at} of graph G: it has looks of edges that the version does not have: "ab"`,
  ], 'each problem once, for all the reads of the view in one run')
  // A write on the name reads the old view too, and the new view matches its graph.
  warnings.length = 0
  const fixed = s.task('fix', () => again['view.refresh']('/g/G/main'))
  assert.equal(warnings.length, 0, 'the old view warned once in this run already')
  assert.deepEqual(s.viewProblems(fixed), [])
  assert.deepEqual(again['view.nodes']('/g/G/main').map(r => r[0]), ['a'])
  s.close(); fs.rmSync(dir, { recursive: true, force: true })
})

test('a run does not check a view that it made: the view matched when it was made, and the commit checks the writes after it', () => {
  const { s, ops, done } = looked()
  const checked = []
  const viewProblems = s.viewProblems
  s.viewProblems = w => { checked.push(w); return viewProblems(w) }
  s.task('v', () => ops['view.show']('/g/G/main', ['a', 'b']))
  const first = s.viewOf('G', 'main')
  assert.deepEqual(checked, [], 'a new name has no old view')
  // A second run. Each write on a name reads the old view: after the first write, the view that the write before it made.
  const run = makeOps(s, { pages: () => [], fly: () => ({ pages: 0 }), viewport: () => none })
  s.task('loop', () => { for (let i = 0; i < 3; i++) run['view.place']('/g/G/main', [['a', i, i]]) })
  s.task('add', () => run['view.add']('/g/G/main', ['c']))
  const made = s.task('make', () => run['view.make']('/g/G', { from: '/g/G/main' }))
  assert.deepEqual(run['view.nodes'](`/g/G/:${made}`).map(r => r[0]), ['a', 'b', 'c'])
  assert.deepEqual(checked, [first], 'only the view that this run did not make')
  done()
})

test('looks: a task fails when a later write replaces the edge of a look that a write on the view carried, with an end outside the view', () => {
  const { s, ops, done } = looked()
  s.task('v', () => ops['view.show']('/g/G/main', ['a', 'b'], { edges: [{ id: 'ab', width: 2 }] }))
  const move = tgt => s.task('carry', () => {
    ops['g.addNodes']('/g/G', [{ id: 'd' }])
    ops['view.place']('/g/G/main', [['a', 1, 1]])
    ops['g.removeEdges']('/g/G', ['ab'])
    ops['g.addEdges']('/g/G', [{ id: 'ab', src: 'a', tgt }])
  })
  assert.throws(() => move('c'), /view \d+ has looks of edges with an end outside the view: "ab"/)
  assert.throws(() => s.task('node', () => { ops['g.addNodes']('/g/G', [{ id: 'd' }]); ops['view.place']('/g/G/main', [['a', 1, 1]]); ops['g.removeNodes']('/g/G', ['b']) }), /view \d+ has nodes that its version does not have: "b"/)
  move('b')
  assert.deepEqual(ops['view.edgeLooks']('/g/G/main').map(r => r[0]), ['ab'], 'both ends in the view: the carried look stays')
  done()
})
