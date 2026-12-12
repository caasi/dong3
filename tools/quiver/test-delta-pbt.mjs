#!/usr/bin/env node
// Property-based test of the view deltas: a page that shows view a and applies drawChange(a, b) shows the
// nodes and edges of view b. tools/quiver/tla/ViewDeltas.tla takes this step as given (when the page
// shows e.from, Deliver sets shown to e.to), and checks the order of the events and the guards.
// test-views.mjs checks a few fixed views. This test checks random pairs of views that share ids.
// Usage: node tools/quiver/test-delta-pbt.mjs (run npm ci in tools/quiver/ first)
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { drawChange } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))

// The functions byId and applied of page.html, cut out as test-views.mjs does.
const html = fs.readFileSync(path.join(REPO, 'plugins/quiver/server/page.html'), 'utf8')
const fn = name => new RegExp(`^function ${name}\\(\\w\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(html)[0]
const pageApplied = d => new Function('d', `${fn('byId')}\n${fn('applied')}\nconst D = byId(d)\nreturn applied`)(d)

// drawView sorts with SQLite ORDER BY on TEXT, which compares the UTF-8 bytes.
const utf8Order = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// A drawn view in the shape that drawView gives, with ids from a pool, so that two views share ids.
const view = ids => fc.record({
  nodes: fc.uniqueArray(fc.record({
    id: fc.constantFrom(...ids),
    label: fc.option(fc.constantFrom('A', 'B'), { nil: null }),
    x: fc.option(fc.integer({ min: -3, max: 3 }), { nil: null }),
    y: fc.option(fc.integer({ min: -3, max: 3 }), { nil: null }),
    look: fc.constantFrom([], [['radius', 2]], [['color', '#f00']]),
  }), { selector: n => n.id, maxLength: ids.length }),
  edges: fc.uniqueArray(fc.record({
    id: fc.constantFrom('e1', 'e2', 'e3', 'e4'), s: fc.nat(), t: fc.nat(),
    label: fc.option(fc.constantFrom('r', 's'), { nil: null }),
    look: fc.constantFrom([], [['width', 3]]),
  }), { selector: e => e.id, maxLength: 4 }),
}).map(({ nodes, edges }) => {
  const ns = [...nodes].sort((p, q) => utf8Order(p.id, q.id)).map(n => [n.id, n.label, n.x, n.y, n.look])
  const es = ns.length
    ? edges.map(e => [e.s % ns.length, e.t % ns.length, e.label, e.id, e.look]).sort((p, q) => utf8Order(p[3], q[3]))
    : []
  return { nodes: ns, edges: es }
})

// Nodes by id, and edges by id with their ends as node ids. The test compares by id, not by order:
// the page sorts with the JavaScript `<` (UTF-16 code units) and drawView sorts by UTF-8 bytes, so the
// order of the nodes is different for ids above U+FFFF.
const byIdMaps = d => ({
  nodes: new Map(d.nodes.map(n => [n[0], JSON.stringify(n)])),
  edges: new Map(d.edges.map(([a, b, label, id, look]) => [id, JSON.stringify([d.nodes[a][0], d.nodes[b][0], label, look])])),
})
const sameMap = (m, n) => m.size === n.size && [...m].every(([k, v]) => n.get(k) === v)
const sameById = (x, y) => {
  const p = byIdMaps(x), q = byIdMaps(y)
  return sameMap(p.nodes, q.nodes) && sameMap(p.edges, q.edges)
}

const pools = {
  ascii: ['a', 'b', 'c', 'd', 'e'],
  // Ids below and above the surrogates of UTF-16, and one above U+FFFF.
  unicode: ['a', 'Z', '\u{FF01}', '\u{1F600}', '\u{E000}', '\u{E9}'],
}
for (const [name, ids] of Object.entries(pools)) {
  test(`the page shows view b after the change from view a (${name} ids)`, () => {
    fc.assert(fc.property(view(ids), view(ids), (a, b) => sameById(pageApplied(a)(drawChange(a, b)), b)),
      { numRuns: 2000, seed: 7 })
  })
}
