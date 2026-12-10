#!/usr/bin/env node
// Checks the eDSL runtime of quiver (plugins/quiver/server/runtime.mjs) with the real store:
// the cases of the sandbox spike of plan 024, as tests.
// Usage: node --test tools/quiver/test-runtime.mjs   (needs npm ci in plugins/quiver)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { openStore } = await import(path.join(REPO, 'plugins/quiver/server/store.mjs'))
const { runCode } = await import(path.join(REPO, 'plugins/quiver/server/runtime.mjs'))

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-rt-'))
  const s = openStore(path.join(dir, 'quiver.db'))
  const ops = {
    begin: name => s.begin(name), commit: () => s.commit(), rollback: () => s.rollback(),
    'g.addGraph': id => s.addGraph(id), 'g.addNodes': (g, n) => s.addNodes(g, n), 'g.addEdges': (g, e) => s.addEdges(g, e),
    'g.nodes': g => s.nodes(g), 'g.history': () => s.history(),
    'cam.wait': ms => new Promise(r => setTimeout(() => r(ms), ms)),
  }
  const abort = () => { const names = []; while (s.openTasks()) { names.push('task'); s.rollback() } return names }
  return { s, run: (code, opts) => runCode(code, ops, abort, opts), done: () => { s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
const ids = rows => rows.map(r => r.id)

test('a task builds a graph, waits for an async op, and returns a value', async () => {
  const { s, run, done } = fresh()
  const r = await run(`
    const n = yield* task('build', function* () {
      yield g.addGraph('G')
      yield g.addNodes('G', [{ id: 'a' }, { id: 'b' }])
      yield g.addEdges('G', [{ id: 'e', src: 'a', tgt: 'b' }])
      yield cam.wait(20)
      return (yield g.nodes('G')).length
    })
    log('nodes', n)
    return n`)
  assert.deepEqual(r, { result: 2, logs: ['nodes 2'] })
  assert.deepEqual(s.history().map(c => c.name), ['build'])
  done()
})

test('a failed op rolls the task back, and the error comes back', async () => {
  const { s, run, done } = fresh()
  const r = await run(`yield* task('bad', function* () { yield g.addGraph('G'); yield g.addEdges('G', [{ id: 'e', src: 'a', tgt: 'zz' }]) })`)
  assert.match(r.error, /no node "a" in graph G/)
  assert.deepEqual(s.graphs(), [])
  assert.equal(s.openTasks(), 0)
  done()
})

test('the code catches an inner task: only the inner task rolls back', async () => {
  const { s, run, done } = fresh()
  const r = await run(`
    yield* task('outer', function* () {
      yield g.addGraph('G')
      yield g.addNodes('G', [{ id: 'a' }])
      try { yield* task('inner', function* () { yield g.addNodes('G', [{ id: 'b' }]); yield g.addEdges('G', [{ id: 'e', src: 'b', tgt: 'zz' }]) }) }
      catch (e) { log('caught') }
    })`)
  assert.deepEqual(r.logs, ['caught'])
  assert.deepEqual(ids(s.nodes('G')), ['a'])
  done()
})

test('a write without a task is refused', async () => {
  const { run, done } = fresh()
  assert.match((await run(`yield g.addGraph('G')`)).error, /task/)
  done()
})

test('a runaway loop stops at the deadline, and the host rolls back the open task', async () => {
  const { s, run, done } = fresh()
  const r = await run(`yield* task('loop', function* () { yield g.addGraph('G'); while (true) {} })`, { stepMs: 300 })
  assert.match(r.error, /interrupted/)
  assert.deepEqual(r.rolledBack, ['task'])
  assert.deepEqual(s.graphs(), [])
  done()
})

test('memory exhaustion stops the run, and nothing stays open', async () => {
  const { s, run, done } = fresh()
  const r = await run(`yield* task('mem', function* () { yield g.addGraph('G'); const xs = []; while (true) xs.push('x'.repeat(1000)) })`, { memBytes: 8 << 20, stepMs: 20000 })
  assert.match(r.error, /memory/)
  assert.deepEqual(s.graphs(), [])
  assert.equal(s.openTasks(), 0)
  done()
})

test('the sandbox has no require, process, fetch or timers', async () => {
  const { run, done } = fresh()
  const r = await run(`return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof WebAssembly]`)
  assert.deepEqual(r.result, ['undefined', 'undefined', 'undefined', 'undefined', 'undefined'])
  done()
})

test('a syntax error and an unknown op come back as errors', async () => {
  const { run, done } = fresh()
  assert.match((await run(`yield (`)).error, /SyntaxError/)
  assert.match((await run(`yield { op: 'rm', args: [] }`)).error, /unknown op/)
  done()
})

test('a run that ends with a task still open rolls it back, and says so', async () => {
  const { s, run, done } = fresh()
  const r = await run(`yield { op: 'begin', args: ['x'] }; yield g.addGraph('G'); return 'ok'`)
  assert.match(r.error, /the run ended with an open task/)
  assert.equal(s.openTasks(), 0)
  assert.deepEqual(s.graphs(), [])
  done()
})

test('an op name of the Object prototype is not an op', async () => {
  const { run, done } = fresh()
  const r = await run(`return yield { op: 'constructor', args: [1] }`)
  assert.match(r.error, /unknown op "constructor"/)
  done()
})
