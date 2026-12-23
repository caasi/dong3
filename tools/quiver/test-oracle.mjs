#!/usr/bin/env node
// Differential test of the hom checks of the store (plugins/quiver/server/store.mjs) against the Lean
// oracle (tools/quiver/lean/Oracle.lean). Its `preserves` is a hand-written copy of the definition that
// the Lean proofs use (Store.Hom.Preserves), for finite graphs. For random graphs and maps, the commit of
// the store must accept a map when the oracle accepts it, and checkHom must give the same unmapped counts.
// An edge is [id, src, tgt, undirected]: an undirected edge is between src and tgt (#167).
// Usage: node tools/quiver/test-oracle.mjs (run bash tools/quiver/test-lean.sh first: it builds the oracle)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const ORACLE = path.join(HERE, 'lean/.lake/build/bin/oracle')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))

const CASES = 500
// mulberry32, with a fixed seed. Do not use a plain LCG: its low bits repeat with a short period, and
// then the maps never hit the edge case below.
let seed = 42
const next = () => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const rnd = n => Math.floor(next() * n)
const graph = p => {
  const nodes = Array.from({ length: 1 + rnd(4) }, (_, i) => `${p}n${i}`)
  const edges = Array.from({ length: rnd(5) }, (_, i) => [`${p}e${i}`, nodes[rnd(nodes.length)], nodes[rnd(nodes.length)], rnd(2) === 1])
  return { nodes, edges }
}
// Each map stays inside its two graphs, so the only reason for the store to refuse it is preservation.
const partial = (from, to) => from.filter(() => rnd(3) > 0).map(a => [a, to[rnd(to.length)]])
const pairOf = (c, e, f) => [c.dom.edges.find(x => x[0] === e), c.cod.edges.find(x => x[0] === f), new Map(c.nmap)]
// An edge image of the same sort whose source fits and whose target does not, in neither order. A check of the
// source only accepts it.
const sourceOnly = (c, e, f) => {
  const [de, ce, m] = pairOf(c, e, f)
  return de[3] === ce[3] && m.get(de[1]) === ce[1] && m.get(de[2]) !== ce[2] && !(m.get(de[1]) === ce[2] && m.get(de[2]) === ce[1])
}
// An edge image whose ends fit only in the other order. For an undirected edge the map is legal, and a check of
// one order refuses it. For a directed edge it is not, and a check of both orders accepts it.
const otherOrder = (c, e, f, undirected) => {
  const [de, ce, m] = pairOf(c, e, f)
  return de[3] === undirected && ce[3] === undirected && m.get(de[1]) === ce[2] && m.get(de[2]) === ce[1] && !(m.get(de[1]) === ce[1] && m.get(de[2]) === ce[2])
}
// An edge image whose ends fit, with another sort. A check of the ends only accepts it.
const otherSort = (c, e, f) => {
  const [de, ce, m] = pairOf(c, e, f)
  return de[3] !== ce[3] && m.get(de[1]) === ce[1] && m.get(de[2]) === ce[2]
}

function makeCase() {
  const dom = graph('d'), cod = graph('c')
  const img = new Map(partial(dom.nodes, cod.nodes))
  // Random graphs seldom hold an image in the other order, or an image of the other sort. So a case whose graphs
  // have two nodes gets one more edge between two nodes of the domain, with an image between their two images:
  // the draw picks the sort of the edge, whether the image keeps the order, and whether it keeps the sort.
  const planted = []
  if (dom.nodes.length > 1 && cod.nodes.length > 1) {
    const [s, t] = dom.nodes, [a, b] = cod.nodes, u = rnd(2) === 1
    img.set(s, a); img.set(t, b)
    dom.edges.push(['dp', s, t, u])
    cod.edges.push(['cp', ...(rnd(2) ? [a, b] : [b, a]), rnd(2) ? u : !u])
    planted.push(['dp', 'cp'])
  }
  const nmap = [...img]
  // Each edge image comes from one of these lists, when the list has an edge: the edges whose two ends fit in the
  // same order (of the same sort, or of the other sort), the edges of the same sort whose ends fit in the other
  // order, the edges whose source only fits, or all edges.
  const emap = cod.edges.length ? dom.edges.filter(([e]) => e !== 'dp' && rnd(3) > 0).map(([e, s, t, u]) => {
    const fits = cod.edges.filter(f => f[1] === img.get(s) && f[2] === img.get(t))
    const lists = [fits.filter(f => f[3] === u), fits.filter(f => f[3] !== u),
      cod.edges.filter(f => f[3] === u && f[1] === img.get(t) && f[2] === img.get(s) && f[1] !== f[2]),
      cod.edges.filter(f => f[1] === img.get(s) && f[2] !== img.get(t)), cod.edges].filter(l => l.length)
    const list = lists[rnd(lists.length)]
    return [e, list[rnd(list.length)][0]]
  }) : []
  return { dom, cod, nmap, emap: [...emap, ...planted] }
}

// What the store does with the case: a map that it refuses is { accept: false }.
function storeResult(s, c, i) {
  const [D, C, h] = [`D${i}`, `C${i}`, `h${i}`]
  s.task('graphs', () => {
    s.addGraph(D); s.addGraph(C)
    s.addNodes(D, c.dom.nodes.map(id => ({ id }))); s.addNodes(C, c.cod.nodes.map(id => ({ id })))
    const row = ([id, src, tgt, undirected]) => undirected ? { id, ends: [src, tgt] } : { id, src, tgt }
    s.addEdges(D, c.dom.edges.map(row))
    s.addEdges(C, c.cod.edges.map(row))
  })
  try {
    s.task('hom', () => { s.addHom(h, D, C); s.mapNodes(h, c.nmap); s.mapEdges(h, c.emap) })
  } catch (e) {
    // Only a refusal for preservation counts: any other error is a fault of the test or of the store.
    if (!/do not go to an edge of their sort between the images of their ends/.test(e.message)) throw e
    return { accept: false }
  }
  const r = s.checkHom(h)
  return { accept: true, broken: r.broken.length, unmappedNodes: r.unmappedNodes, unmappedEdges: r.unmappedEdges }
}

test('the store accepts a map exactly when the Lean oracle does, with the same unmapped counts', () => {
  assert.ok(fs.existsSync(ORACLE), `${ORACLE} is missing: run bash tools/quiver/test-lean.sh first`)
  const cases = Array.from({ length: CASES }, makeCase)
  // Each edge case must stay common, or the test cannot see a store that checks the source only, one order only,
  // both orders for every sort, or the ends without the sort.
  const common = (what, hit) => {
    const hits = cases.filter(c => c.emap.some(([e, f]) => hit(c, e, f))).length
    assert.ok(hits >= CASES / 20, `only ${hits} of ${CASES} cases have an edge image ${what}`)
  }
  common('whose source only fits', sourceOnly)
  common('that is undirected and fits only in the other order', (c, e, f) => otherOrder(c, e, f, true))
  common('that is directed and fits only in the other order', (c, e, f) => otherOrder(c, e, f, false))
  common('whose ends fit, with another sort', otherSort)

  const want = JSON.parse(execFileSync(ORACLE, { input: JSON.stringify(cases) }).toString())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-oracle-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  try {
    cases.forEach((c, i) => {
      const got = storeResult(s, c, i)
      const expected = want[i].accept
        ? { accept: true, broken: 0, unmappedNodes: want[i].unmappedNodes, unmappedEdges: want[i].unmappedEdges }
        : { accept: false }
      assert.deepEqual(got, expected, `case ${i}: ${JSON.stringify(c)}`)
    })
  } finally {
    s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const accepted = want.filter(w => w.accept).length
  assert.ok(accepted >= CASES / 10 && accepted <= CASES * 0.9, `the oracle accepted ${accepted} of ${CASES} cases`)
})
