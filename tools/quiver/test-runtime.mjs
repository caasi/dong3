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
    'test.args': (...a) => a,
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
  assert.equal(r.error, 'InternalError: interrupted: the code ran for more than 0.3 s with no op. Send less in one op (at most about 300000 values: 10000 rows of 30 props), or yield an op more often')
  const total = await run(`while (true) {}`, { stepMs: 1000, totalMs: 300 })
  assert.equal(total.error, 'InternalError: interrupted: the run took longer than 0.3 s')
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

// The boundary of the sandbox carries JSON. A value that JSON cannot carry, or a null, is refused
// with its place, so that nothing becomes null or {} with no error (the CLAUDE.md rule on absent values).
test('a trailing undefined argument is left out, and an undefined field is refused', async () => {
  const { run, done } = fresh()
  assert.deepEqual((await run(`return yield test.args('a', undefined, undefined)`)).result, ['a'])
  // JSON drops an undefined field, so a filter { where: { k: undefined } } would match every node.
  const r = await run(`try { yield test.args({ a: 1, where: { k: undefined } }) } catch (e) { return e.message }`)
  assert.equal(r.result, 'argument 1 of test.args at .where.k is undefined')
  assert.match((await run(`return { a: undefined }`)).error, /the result of the run at \.a is undefined/)
  done()
})

test('a null or a value that JSON cannot carry is refused in the sandbox, with its place', async () => {
  const { run, done } = fresh()
  const cases = [
    ['null', /argument 1 of test\.args is null/],
    ['1, { a: [1, null] }', /argument 2 of test\.args at \.a\[1\] is null/],
    ['{ limit: Infinity }', /argument 1 of test\.args at \.limit is Infinity, which JSON cannot carry/],
    ['NaN', /argument 1 of test\.args is NaN/],
    ['{ ids: new Set(["a"]) }', /argument 1 of test\.args at \.ids is a Set/],
    ['new Map()', /argument 1 of test\.args is a Map/],
    ['new Date(0)', /argument 1 of test\.args is a Date/],
    ['() => 1', /argument 1 of test\.args is a function/],
    ['1n', /argument 1 of test\.args is a bigint/],
    ['undefined, 2', /argument 1 of test\.args is undefined/],
    ['[1, undefined]', /argument 1 of test\.args at \[1\] is undefined/],
    ['[1, , 3]', /argument 1 of test\.args at \[1\] is undefined/],
    ['{ "a b": null }', /argument 1 of test\.args at \["a b"\] is null/],
  ]
  for (const [args, re] of cases) {
    const r = await run(`try { yield test.args(${args}); return 'sent' } catch (e) { return 'caught: ' + e.message }`)
    assert.match(r.result, /^caught: /, args)
    assert.match(r.result, re, args)
  }
  const loop = await run(`const a = {}; a.self = a; try { yield test.args(a) } catch (e) { return e.message }`)
  assert.match(loop.result, /argument 1 of test\.args at \.self is a cycle/)
  done()
})

test('the host refuses a null also when the code yields a raw op', async () => {
  const { run, done } = fresh()
  const r = await run(`try { yield { op: 'test.args', args: [1, { a: null }] } } catch (e) { return e.message }`)
  assert.match(r.result, /argument 2 of test\.args at \.a is null/)
  done()
})

test('a result of the run that JSON cannot carry is an error, not a lost value', async () => {
  const { run, done } = fresh()
  assert.match((await run(`return () => 1`)).error, /the result of the run is a function/)
  assert.match((await run(`function* f() {}; return f()`)).error, /the result of the run is a (Generator|object)/)
  assert.match((await run(`return { a: null }`)).error, /the result of the run at \.a is null/)
  assert.equal((await run(`return`)).result, undefined, 'no result is fine')
  done()
})

test('some and none build an Option', async () => {
  const { run, done } = fresh()
  assert.deepEqual((await run(`return [some(1), none]`)).result, [{ tag: 'some', value: 1 }, { tag: 'none' }])
  done()
})

test('yield* an op gives its result, as yield does', async () => {
  const { run, done } = fresh()
  const r = await run(`yield* task('g', function* () { yield* g.addGraph('G') }); const a = yield* g.history(); const b = yield g.history(); return [a.length, b.length]`)
  assert.deepEqual(r.result, [1, 1])
  done()
})

test('log shows each value as it is, also a value that JSON cannot carry', async () => {
  const { run, done } = fresh()
  const r = await run(`const a = { x: 1 }; a.self = a
    log('text', { x: 1, s: 'q' }, [1, , 3], null)
    log(undefined, NaN, -Infinity, 2n, new Set([1, 'b']), new Map([['k', 1]]), function f() {}, { a: undefined }, a)
    return 1`)
  assert.deepEqual(r.logs, [
    'text {"x":1,"s":"q"} [1,undefined,3] null',
    'undefined NaN -Infinity 2n Set [1,"b"] Map [["k",1]] function f {"a":undefined} {"x":1,"self":[cycle]}',
  ])
  done()
})

test('the code runs in strict mode: a write to the frozen none or to an undeclared name is an error', async () => {
  const { run, done } = fresh()
  assert.equal((await run(`try { none.tag = 'some'; return 'no error' } catch (e) { return e.name }`)).result, 'TypeError')
  assert.equal((await run(`try { count = 1; return 'no error' } catch (e) { return e.name }`)).result, 'ReferenceError')
  done()
})

test('the host refuses a null in the result also when the code turned off the check of its prelude', async () => {
  const { run, done } = fresh()
  const r = await run(`__carry = v => v; return { a: [1, null] }`)
  assert.match(r.error, /the result of the run at \.a\[1\] is null/)
  done()
})

test('log shows an error with its message, and a RegExp as itself', async () => {
  const { run, done } = fresh()
  const r = await run(`try { null.x } catch (e) { log(e, [new RangeError('r')], { e: new Error('m') }) }
    log(/a+b/g)
    return 1`)
  assert.deepEqual(r.logs, ["TypeError: cannot read property 'x' of null [RangeError: r] {\"e\":Error: m}", '/a+b/g'])
  done()
})

// QuickJS 2025-09-13 (quickjs-emscripten 0.32.0) does not compile a yield in the head of a for...of inside a
// generator (caasi/dong3#166). The fix is bellard/quickjs@69090b9, in no release yet. Until then the error says what to write.
test('a yield in the head of a for...of stops the run before its first op, and the error gives the workaround', async () => {
  const { s, run, done } = fresh()
  const cases = [
    ['yield* test.args(1, 2)', /^InternalError: stack underflow/],
    ['yield test.args(1, 2)', /^InternalError: stack underflow/],
    ['Object.entries(yield* test.args({ a: 1 }))', /^InternalError: nip_catch: no catch op/],
  ]
  for (const [head, error] of cases) {
    // The op before the loop does not run: the compile of the run fails, so nothing is written.
    const r = await run(`yield* task('t', function* () { yield* g.addGraph('G') }); for (const x of ${head}) log(x); return 1`)
    assert.match(r.error, error)
    assert.match(r.error, /const xs = yield\* op; for \(const x of xs\)/)
  }
  assert.deepEqual(s.graphs(), [])
  assert.deepEqual(await run(`const xs = yield* test.args(1, 2); for (const x of xs) log(x); return 2`), { result: 2, logs: ['1', '2'] })
  done()
})

test('a deep recursion or a deep value is an error of the run, and the sandbox stays usable', async () => {
  const { run, done } = fresh()
  const deep = n => `let v = 1; for (let i = 0; i < ${n}; i++) v = { a: v };`
  assert.deepEqual(await run(`function f(n) { return f(n + 1) } try { f(0) } catch (e) { return String(e) }`), { result: 'InternalError: stack overflow', logs: [] })
  const logged = await run(`${deep(5000)} log('before'); log(v); return 1`)
  assert.deepEqual(logged.logs.slice(0, 1), ['before'])
  assert.equal(logged.result, 1)
  assert.match(logged.logs[1], /too deep/)
  // The list and the object of 300 and 400 levels overflowed the stack when log stopped only at 500.
  const list = await run(`let l = 1; for (let i = 0; i < 300; i++) l = [l]; let o = 1; for (let i = 0; i < 400; i++) o = { a: o }; log(l); log(o); return 1`)
  assert.equal(list.result, 1, list.error)
  assert.ok(list.logs.every(l => l.endsWith('[too deep]' + ']'.repeat(100)) || l.endsWith('[too deep]' + '}'.repeat(100))), 'log stops at 100 levels')
  assert.match((await run(`${deep(5000)} return v`)).error, /the result of the run at (\.a){5}.* is deeper than 500 levels/)
  assert.match((await run(`${deep(1500)} yield test.args(v)`)).error, /argument 1 of test.args at (\.a){5}.* is deeper than 500 levels/)
  assert.deepEqual((await run(`${deep(499)} return v`)).error, undefined, "499 levels and the number pass")
  assert.equal((await run('return 2')).result, 2, 'a later run works')
  done()
})

test('a throw of a value with no message is still an error of the run', async () => {
  const { run, done } = fresh()
  for (const [v, want] of [['undefined', /threw undefined/], ["Symbol('s')", /threw Symbol\(s\)/], ["''", /threw ""/], ['{}', /threw \{\}/]]) {
    const r = await run(`throw ${v}`)
    assert.ok('error' in r, `throw ${v} gives an error`)
    assert.match(r.error, want)
  }
  done()
})

test('the host gets the value that the check read: a getter is read once', async () => {
  const { run, done } = fresh()
  // A getter that gives 1 to the check and undefined after it made the filter {} before.
  const got = await run(`let n = 0; return yield test.args({ where: { get k() { return ++n === 1 ? 1 : undefined } } })`)
  assert.deepEqual(got.result, [{ where: { k: 1 } }])
  done()
})

test('a key that JavaScript gives a meaning to (toJSON, __proto__) is refused at each depth, also as data', async () => {
  const { run, done } = fresh()
  const why = 'a key that JavaScript gives a meaning to: rename the key'
  assert.match((await run(`const v = { k: 1 }; Object.defineProperty(v, 'toJSON', { value: () => ({}) }); return v`)).error,
    new RegExp(`the result of the run at \\.toJSON is ${why}`))
  assert.match((await run(`yield test.args([{ a: 1, toJSON() { return 2 } }])`)).error, /argument 1 of test\.args at \[0\]\.toJSON is a key that/)
  assert.match((await run(`yield test.args({ props: { toJSON: 'x' } })`)).error, /at \.props\.toJSON is a key that/)
  assert.match((await run(`yield test.args(JSON.parse('{"a": [{"__proto__": 5}]}'))`)).error, /at \.a\[0\]\.__proto__ is a key that/)
  assert.deepEqual((await run(`return yield test.args({ constructor: 1 })`)).result, [{ constructor: 1 }], 'constructor is a plain key')
  done()
})

test('a string with half of a character is refused at each depth, as a value and as a key', async () => {
  const { run, done } = fresh()
  const why = 'has half of a character \\(a lone surrogate\\): do not cut a string in the middle of a character'
  // SQLite stores a lone surrogate in SQL text as U+FFFD: a where value or a task name matched or named another thing.
  for (const [code, at] of [
    [`yield test.args('😀a'.slice(1))`, 'argument 1 of test.args'],
    [`yield test.args({ where: { k: 'x\\ud800' } })`, 'argument 1 of test.args at .where.k'],
    [`yield test.args({ ['k\\udc00']: 1 })`, 'argument 1 of test.args at \\["k\\\\udc00"\\]'],
    [`yield* task('import-\\ud800', function* () {})`, 'argument 1 of begin'],
    [`return ['\\ud800']`, 'the result of the run at \\[0\\]'],
  ]) assert.match((await run(code)).error ?? '', new RegExp(`${at.replaceAll('.', '\\.')} ${why}`), code)
  done()
})
