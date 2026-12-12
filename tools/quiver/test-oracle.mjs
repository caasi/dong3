#!/usr/bin/env node
// Differential test of the hom checks of the store (plugins/quiver/server/store.mjs) against the Lean
// oracle (tools/quiver/lean/Oracle.lean). Its `preserves` is a hand-written copy of the definition that
// the Lean proofs use (Store.Hom.Preserves), for finite graphs. For random graphs and maps, the commit of
// the store must accept a map when the oracle accepts it, and checkHom must give the same unmapped counts.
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
  const edges = Array.from({ length: rnd(5) }, (_, i) => [`${p}e${i}`, nodes[rnd(nodes.length)], nodes[rnd(nodes.length)]])
  return { nodes, edges }
}
// Each map stays inside its two graphs, so the only reason for the store to refuse it is preservation.
const partial = (from, to) => from.filter(() => rnd(3) > 0).map(a => [a, to[rnd(to.length)]])
// An edge image whose source fits and whose target does not. A check of the source only accepts it.
const sourceOnly = (c, e, f) => {
  const de = c.dom.edges.find(x => x[0] === e), ce = c.cod.edges.find(x => x[0] === f), m = new Map(c.nmap)
  return m.get(de[1]) === ce[1] && m.get(de[2]) !== ce[2]
}

function makeCase() {
  const dom = graph('d'), cod = graph('c')
  const nmap = partial(dom.nodes, cod.nodes)
  const img = new Map(nmap)
  // Each edge image is one of: an edge whose two ends fit, an edge whose source only fits, or any edge.
  const emap = cod.edges.length ? dom.edges.filter(() => rnd(3) > 0).map(([e, s, t]) => {
    const good = cod.edges.filter(f => f[1] === img.get(s) && f[2] === img.get(t))
    const half = cod.edges.filter(f => f[1] === img.get(s) && f[2] !== img.get(t))
    const k = rnd(4), pick = l => l[rnd(l.length)][0]
    return [e, k < 2 && good.length ? pick(good) : k === 2 && half.length ? pick(half) : pick(cod.edges)]
  }) : []
  return { dom, cod, nmap, emap }
}

// What the store does with the case: a map that it refuses is { accept: false }.
function storeResult(s, c, i) {
  const [D, C, h] = [`D${i}`, `C${i}`, `h${i}`]
  s.task('graphs', () => {
    s.addGraph(D); s.addGraph(C)
    s.addNodes(D, c.dom.nodes.map(id => ({ id }))); s.addNodes(C, c.cod.nodes.map(id => ({ id })))
    s.addEdges(D, c.dom.edges.map(([id, src, tgt]) => ({ id, src, tgt })))
    s.addEdges(C, c.cod.edges.map(([id, src, tgt]) => ({ id, src, tgt })))
  })
  try {
    s.task('hom', () => { s.addHom(h, D, C); s.mapNodes(h, c.nmap); s.mapEdges(h, c.emap) })
  } catch (e) {
    // Only a refusal for preservation counts: any other error is a fault of the test or of the store.
    if (!/do not keep their ends/.test(e.message)) throw e
    return { accept: false }
  }
  const r = s.checkHom(h)
  return { accept: true, broken: r.broken.length, unmappedNodes: r.unmappedNodes, unmappedEdges: r.unmappedEdges }
}

test('the store accepts a map exactly when the Lean oracle does, with the same unmapped counts', () => {
  assert.ok(fs.existsSync(ORACLE), `${ORACLE} is missing: run bash tools/quiver/test-lean.sh first`)
  const cases = Array.from({ length: CASES }, makeCase)
  // The edge case must stay common, or the test cannot see a store that checks the source only.
  const hits = cases.filter(c => c.emap.some(([e, f]) => sourceOnly(c, e, f))).length
  assert.ok(hits >= CASES / 10, `only ${hits} of ${CASES} cases have an edge image whose source only fits`)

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
