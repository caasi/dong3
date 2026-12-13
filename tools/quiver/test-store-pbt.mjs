#!/usr/bin/env node
// Property-based tests of the store: properties that hold for any content of a graph, not for one sample.
// Run `npm ci` in tools/quiver first (fast-check).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))

// SQLite compares TEXT byte by byte (BINARY collation). For ASCII ids, a JS string comparison gives the same order.
const ID = fc.stringMatching(/^[A-Za-z0-9_-]{1,3}$/)
const have = fc.uniqueArray(ID, { maxLength: 12 })
const given = fc.uniqueArray(ID, { minLength: 1, maxLength: 12 })

// One store for each test and a new graph for each run: a new store file for each run took most of the time.
/** @param {(s: any, g: string, have: string[], given: string[]) => void} check */
function forAll(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-pbt-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  let n = 0
  try {
    fc.assert(fc.property(have, given, (h, g) => check(s, `G${n++}`, h, g)), { numRuns: 200 })
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }) }
}

const smallest = (/** @type {string[]} */ list) => list.reduce((a, b) => (b < a ? b : a))
/** @param {() => void} f @returns {string | null} */
const errorOf = f => { try { f(); return null } catch (e) { return /** @type {Error} */ (e).message } }

/** Graph g: nodes p, q and the ids of `nodes`; one edge from p to q for each id of `edges`. */
function seed(/** @type {any} */ s, /** @type {string} */ g, /** @type {string[]} */ nodes, /** @type {string[]} */ edges) {
  s.task('seed', () => {
    s.addGraph(g)
    s.addNodes(g, [...new Set(['p', 'q', ...nodes])].map(id => ({ id })))
    if (edges.length) s.addEdges(g, edges.map(id => ({ id, src: 'p', tgt: 'q' })))
  })
}

// Each check reads the whole id list once, and SQLite can pick a different plan for that read when the indexes
// change. The id that an error names must not depend on that plan.

test('an add of nodes that exist names the smallest of them', () => {
  forAll((s, g, nodes, add) => {
    seed(s, g, nodes, [])
    const dup = add.filter(id => id === 'p' || id === 'q' || nodes.includes(id))
    const got = errorOf(() => s.task('add', () => s.addNodes(g, add.map(id => ({ id })))))
    assert.equal(got, dup.length ? `node ${JSON.stringify(smallest(dup))} exists in graph ${g}` : null)
  })
})

test('an add of edges that exist names the smallest of them', () => {
  forAll((s, g, edges, add) => {
    seed(s, g, [], edges)
    const dup = add.filter(id => edges.includes(id))
    const got = errorOf(() => s.task('add', () => s.addEdges(g, add.map(id => ({ id, src: 'q', tgt: 'p' })))))
    assert.equal(got, dup.length ? `edge ${JSON.stringify(smallest(dup))} exists in graph ${g}` : null)
  })
})

test('a removal of nodes that are missing names the smallest of them', () => {
  forAll((s, g, nodes, remove) => {
    seed(s, g, nodes, [])
    const missing = remove.filter(id => id !== 'p' && id !== 'q' && !nodes.includes(id))
    const got = errorOf(() => s.task('remove', () => s.removeNodes(g, remove)))
    assert.equal(got, missing.length ? `no node ${JSON.stringify(smallest(missing))} in graph ${g}` : null)
  })
})

test('a removal of edges that are missing names the smallest of them', () => {
  forAll((s, g, edges, remove) => {
    seed(s, g, [], edges)
    const missing = remove.filter(id => !edges.includes(id))
    const got = errorOf(() => s.task('remove', () => s.removeEdges(g, remove)))
    assert.equal(got, missing.length ? `no edge ${JSON.stringify(smallest(missing))} in graph ${g}` : null)
  })
})
