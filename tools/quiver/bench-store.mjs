#!/usr/bin/env node
// Times the quiver store on a large graph of money transfers (#196): each account is a node, each transfer
// an edge, and a quotient hom maps each account to its owner. Not a test: it measures the store.mjs it is given.
// Usage: node tools/quiver/bench-store.mjs [--server <dir of store.mjs>] [--accounts N] [--transfers M] [--runs K]
// Each run prints one JSON line with the times in ms and the counts of the work; the last line gives the
// median and the range of each time.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    server: { type: 'string', default: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/quiver/server') },
    accounts: { type: 'string', default: '2007' },
    transfers: { type: 'string', default: '20009' },
    runs: { type: 'string', default: '5' },
  },
})
/** @param {'accounts' | 'transfers' | 'runs'} name */
function count(name) {
  const n = Number(values[name])
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer: ${values[name]}`)
  return n
}
const A = count('accounts'), T = count('transfers'), RUNS = count('runs')
const NEIGHBORS = 20
const { openStore } = await import(pathToFileURL(path.join(values.server, 'store.mjs')).href)

/** @typedef {{ importCommit: number, homWrites: number, homCommit: number, checkHom: number, neighbors: number }} Times */
/** @type {(keyof Times)[]} */
const TIMES = ['importCommit', 'homWrites', 'homCommit', 'checkHom', 'neighbors']

/**
 * A seeded generator (mulberry32), so that each run builds the same graph.
 * @param {number} seed
 * @returns {(n: number) => number} an integer in [0, n)
 */
function random(seed) {
  return n => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

/**
 * @template R
 * @param {() => R} f
 * @returns {[number, R]} the time of f in ms, and its result
 */
function timed(f) {
  const t = performance.now()
  const r = f()
  return [Math.round(performance.now() - t), r]
}

/**
 * @template X
 * @param {X[]} xs
 * @param {number} size
 * @returns {X[][]}
 */
const chunks = (xs, size) => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, (i + 1) * size))

/** @param {string} file */
function run(file) {
  const rnd = random(7)
  const owners = Math.max(1, Math.floor(A / 3))
  const owner = (/** @type {number} */ a) => `o${a % owners}`
  const transfers = Array.from({ length: T }, (_, i) => ({ id: `t${i}`, a: rnd(A), b: rnd(A), amount: 100 + rnd(1e6) }))
  const s = openStore(file)
  try {
    s.begin('import'); s.addGraph('T')
    for (const c of chunks(Array.from({ length: A }, (_, i) => ({ id: `a${i}` })), 5000)) s.addNodes('T', c)
    for (const c of chunks(transfers.map(t => ({ id: t.id, src: `a${t.a}`, tgt: `a${t.b}`, props: { amount: t.amount } })), 5000)) s.addEdges('T', c)
    const [importCommit] = timed(() => s.commit())

    const pair = (/** @type {{ a: number, b: number }} */ t) => `${owner(t.a)}>${owner(t.b)}`
    const pairs = new Map(transfers.map(t => [pair(t), t]))
    s.begin('owners'); s.addGraph('O')
    s.addNodes('O', Array.from({ length: owners }, (_, i) => ({ id: `o${i}` })))
    for (const c of chunks([...pairs].map(([id, t]) => ({ id, src: owner(t.a), tgt: owner(t.b) })), 5000)) s.addEdges('O', c)
    s.addHom('own', 'T', 'O')
    s.mapNodes('own', Array.from({ length: A }, (_, i) => [`a${i}`, owner(i)]))
    for (const c of chunks(transfers.map(t => [t.id, pair(t)]), 5000)) s.mapEdges('own', c)
    // A read runs the kept writes, so the commit time below is the checks of the hom and the SQL COMMIT.
    const [homWrites] = timed(() => s.count('O'))
    const [homCommit] = timed(() => s.commit())
    const [checkHom, check] = timed(() => s.checkHom('own'))
    let neighborRows = 0
    const [neighbors] = timed(() => { for (let i = 0; i < NEIGHBORS; i++) neighborRows += s.neighbors('T', `a${i}`, { limit: 1000 }).length })
    /** @type {Times} */
    const times = { importCommit, homWrites, homCommit, checkHom, neighbors }
    return { ...times, unmappedNodes: check.unmappedNodes, unmappedEdges: check.unmappedEdges, broken: check.broken.length, neighborRows }
  } finally {
    s.close()
  }
}

/** @param {number[]} xs */
function spread(xs) {
  const s = [...xs].sort((x, y) => x - y)
  const mid = s.length >> 1
  return { median: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, min: s[0], max: s[s.length - 1] }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-bench-'))
try {
  /** @type {Times[]} */
  const all = []
  for (let i = 1; i <= RUNS; i++) {
    const r = run(path.join(dir, `run${i}.db`))
    all.push(r)
    console.log(JSON.stringify({ run: i, accounts: A, transfers: T, neighborCalls: NEIGHBORS, ...r }))
  }
  console.log(JSON.stringify({ summary: Object.fromEntries(TIMES.map(k => [k, spread(all.map(r => r[k]))])) }))
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
