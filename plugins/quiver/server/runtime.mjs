// The eDSL runtime of quiver: the agent's code runs as the body of a generator in a QuickJS (WASM)
// sandbox. The code yields plain op objects, and this host runs each op and sends the result back.
// So the code can wait for async ops (a camera move, a file) without a promise in the sandbox.
//
// task(name, body) is sugar in the sandbox: it yields begin, then the body, then commit or rollback.
// A guest that stops at the deadline or the memory limit does not run its finally blocks (measured in
// the spike of plan 024), so the host rolls back every task that is still open.
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'

// The boundary carries JSON. JSON has no undefined, and it changes Infinity, NaN and an absent array
// item into null and a Set or a Map into {}, with no error. So the prelude checks each op and the
// result of the run in the sandbox, where the real types are still visible, and refuses with the
// place of the value. A null is refused too: an absent value is a case of a sum type (some, none).
const PRELUDE = names => `
// An op is also iterable, so yield* op gives its result too: the types (edsl.d.ts) can type yield*, not yield.
function* __once() { return yield this }
const __op = name => (...args) => ({ op: name, args, [Symbol.iterator]: __once })
const some = value => ({ tag: 'some', value })
const none = Object.freeze({ tag: 'none' })
// The checks recurse, so a value deeper than this is refused before it can overflow the stack of the sandbox.
const __DEPTH = 500  // the check itself overflowed the stack at about 1000 levels (measured)
const __key = k => /^[A-Za-z_$][\\w$]*$/.test(k) ? '.' + k : '[' + JSON.stringify(k) + ']'
// path: the keys from the top, a number for a list. The text of the place is made only for an error.
function __bad(what, path, why, verb = 'is') {
  const at = (path.length > 20 ? path.slice(0, 10) : path).map(k => typeof k === 'number' ? '[' + k + ']' : __key(k)).join('')
  throw new Error(what + (at ? ' at ' + at + (path.length > 20 ? '...' : '') : '') + ' ' + verb + ' ' + why)
}
// Gives a copy of v with the values that the check read, and the host gets the JSON of the copy: a getter
// could give JSON.stringify another value after the check (a filter {k: 1} became {}).
// A key named toJSON or __proto__ is refused, also as data: JSON.stringify calls a toJSON, and an assignment
// to __proto__ changes the prototype. A string must be well formed: SQLite stores half of a character
// (a lone surrogate) as U+FFFD, so an id, a where value or a task name named another thing.
const __HALF = 'half of a character (a lone surrogate): do not cut a string in the middle of a character'
const __JS_KEY = 'a key that JavaScript gives a meaning to: rename the key'
function __carry(v, what, path, parents) {
  const t = typeof v
  if (t === 'string') { if (!v.isWellFormed()) __bad(what, path, __HALF, 'has'); return v }
  if (t === 'boolean') return v
  if (t === 'number') { if (!Number.isFinite(v)) __bad(what, path, v + ', which JSON cannot carry'); return v }
  if (v === null) __bad(what, path, 'null')
  if (v === undefined) __bad(what, path, 'undefined')
  if (t !== 'object') __bad(what, path, 'a ' + t)
  if (parents.has(v)) __bad(what, path, 'a cycle')
  if (path.length >= __DEPTH) __bad(what, path, 'deeper than ' + __DEPTH + ' levels')
  const list = Array.isArray(v)
  if (!list) {
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null) {
      const kind = typeof v.constructor === 'function' && v.constructor.name || Object.prototype.toString.call(v).slice(8, -1)
      __bad(what, path, (/^[AEIOU]/.test(kind) ? 'an ' : 'a ') + kind)
    }
  }
  for (const k of ['toJSON', '__proto__']) if (Object.hasOwn(v, k)) { path.push(k); __bad(what, path, __JS_KEY) }
  parents.add(v)
  let out
  if (list) { out = []; for (let i = 0; i < v.length; i++) { path.push(i); out.push(__carry(v[i], what, path, parents)); path.pop() } }
  else {
    out = Object.create(null)
    for (const k of Object.keys(v)) {
      path.push(k)
      if (!k.isWellFormed()) __bad(what, path, __HALF, 'has')
      out[k] = __carry(v[k], what, path, parents)
      path.pop()
    }
  }
  parents.delete(v)
  return out
}
// Gives the op to send: its name and a copy of its arguments, each read once.
function __checkOp(o) {
  const op = o?.op, args = o?.args
  if (typeof op !== 'string' || !Array.isArray(args)) return { op: typeof op === 'string' ? op : '(' + typeof op + ')', args: [] }
  // A trailing undefined is an argument that the code did not give.
  let n = args.length
  while (n && args[n - 1] === undefined) n--
  const out = []
  for (let i = 0; i < n; i++) out.push(__carry(args[i], 'argument ' + (i + 1) + ' of ' + op, [], new Set()))
  return { op, args: out }
}
for (const n of ${JSON.stringify(names)}) {
  const [ns, f] = n.split('.')
  globalThis[ns] ??= {}
  globalThis[ns][f] = __op(n)
}
function* task(name, body) {
  yield { op: 'begin', args: [name] }
  let ok = false
  try { const r = yield* body(); ok = true; return r }
  finally { yield { op: ok ? 'commit' : 'rollback', args: [name] } }
}
const __logs = []
// __show uses more stack for each level than __carry: a list of about 300 levels overflowed at the limit of 500 (measured).
const __SHOW_DEPTH = 100
// log is for the eye, not a boundary: it shows each value as it is, so a value that JSON cannot carry is not lost.
function __show(v, parents) {
  if (v === undefined || v === null || typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'bigint') return v + 'n'
  if (typeof v === 'function') return 'function' + (v.name ? ' ' + v.name : '')
  if (typeof v !== 'object') return String(v)
  if (parents.includes(v)) return '[cycle]'
  if (parents.length >= __SHOW_DEPTH) return '[too deep]'
  parents.push(v)
  const list = xs => '[' + xs.map(x => __show(x, parents)).join(',') + ']'
  let out
  if (Array.isArray(v)) out = list(Array.from(v))
  else if (v instanceof Set) out = 'Set ' + list([...v])
  else if (v instanceof Map) out = 'Map ' + list([...v])
  else if (v instanceof Date) out = 'Date ' + (isNaN(v) ? 'invalid' : v.toISOString())
  else if (v instanceof Error || v instanceof RegExp) out = String(v)
  else {
    const proto = Object.getPrototypeOf(v)
    const kind = proto === Object.prototype || proto === null ? '' : (typeof v.constructor === 'function' && v.constructor.name || 'object') + ' '
    out = kind + '{' + Object.keys(v).map(k => JSON.stringify(k) + ':' + __show(v[k], parents)).join(',') + '}'
  }
  parents.pop()
  return out
}
function log(...a) { __logs.push(a.map(x => typeof x === 'string' ? x : __show(x, [])).join(' ')) }
let __it
globalThis.__start = () => { __it = main() }
// json is {v} for a result (no v: the op gave no value) or {e} for an error.
globalThis.__step = (kind, json) => {
  try { return __advance(kind, json) }
  catch (e) {
    // The host shows the message of an Error. A thrown value that is not an Error (undefined, a symbol, '')
    // has no message, and an empty error would read as a run that did not fail.
    if (e instanceof Error) throw e
    throw new Error('the code threw ' + __show(e, []))
  }
}
function __advance(kind, json) {
  const m = JSON.parse(json)
  let r = kind === 'throw' ? __it.throw(new Error(m.e)) : __it.next(m.v)
  for (;;) {
    if (r.done) {
      return JSON.stringify({ done: true, value: r.value === undefined ? undefined : __carry(r.value, 'the result of the run', [], new Set()) })
    }
    // A refused op is an error at its yield, so the code can catch it as the error of any op.
    try { return JSON.stringify({ done: false, value: __checkOp(r.value) }) }
    catch (e) { r = __it.throw(e) }
  }
}
globalThis.__logs = () => JSON.stringify(__logs)
`

// The guest can change its own prelude, so the host refuses a null again, in each argument and in the result.
// After JSON, the host can see only null: the other values that JSON cannot carry are the check of the prelude.
const keyOf = k => /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`
// path: as in the prelude, made into text only for an error.
const refuseNull = (v, what, path = []) => {
  if (v === null) {
    const at = path.map(k => typeof k === 'number' ? `[${k}]` : keyOf(k)).join('')
    throw new Error(`${what}${at && ` at ${at}`} is null`)
  }
  if (typeof v !== 'object') return
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) { path.push(i); refuseNull(v[i], what, path); path.pop() }
  else for (const k in v) { path.push(k); refuseNull(v[k], what, path); path.pop() }
}

let quickjs
const engine = async () => quickjs ??= await getQuickJS()

// ops: { 'g.addNodes': async (...args) => result, ... } and the three task ops begin, commit, rollback.
// wrapped: the code defines function* main() itself (the output of compileTs), in place of its body.
// abort: called when the guest stops with tasks still open; it rolls them back.
export async function runCode(code, ops, abort, { stepMs = 2000, totalMs = 120000, memBytes = 64 << 20, wrapped = false } = {}) {
  const QuickJS = await engine()
  const rt = QuickJS.newRuntime()
  rt.setMemoryLimit(memBytes)
  // Below the stack of Node: with 1 MB, a deep recursion overflowed the stack of the host first, and the
  // runtime aborted at dispose with the error and the logs lost. With 256 KB, the guest gets
  // InternalError: stack overflow, which it can catch (measured on Node 24).
  rt.setMaxStackSize(256 << 10)
  const vm = rt.newContext()
  const end = Date.now() + totalMs
  const names = Object.keys(ops).filter(n => n.includes('.'))
  let logs = []
  const call = (name, ...args) => {
    rt.setInterruptHandler(shouldInterruptAfterDeadline(Math.min(Date.now() + stepMs, end)))
    const fn = vm.getProp(vm.global, name), hs = args.map(a => vm.newString(a))
    const r = vm.callFunction(fn, vm.undefined, ...hs)
    fn.dispose(); hs.forEach(h => h.dispose())
    if (r.error) {
      const e = vm.dump(r.error)
      r.error.dispose()
      // The limit is not in the error of QuickJS. The time of a step grows with the number of values that the
      // code builds and the boundary copies: 10000 rows of 100 props (1M values) took 1.7 s of the 2 s, 200000
      // rows of 2 props passed and 50000 rows of 40 props did not (2026-12-11, on one machine; another machine
      // was about 1.5 times slower). So the advice is in values, not rows.
      if (e?.name === 'InternalError' && e.message === 'interrupted') {
        throw new Error(Date.now() < end
          ? `InternalError: interrupted: the code ran for more than ${stepMs / 1000} s with no op. Send less in one op (at most about 300000 values: 10000 rows of 30 props), or yield an op more often`
          : `InternalError: interrupted: the run took longer than ${totalMs / 1000} s`)
      }
      throw new Error(e?.message ? `${e.name ?? 'Error'}: ${e.message}` : JSON.stringify(e) || 'the run failed with no message')
    }
    const v = vm.dump(r.value)
    r.value.dispose()
    return v
  }
  const readLogs = () => { try { logs = JSON.parse(call('__logs')) } catch { /* a dead guest keeps the logs it gave before */ } }
  try {
    // Strict mode for the whole source: the directive must come first, and tsc checks the code as strict code.
    const src = `"use strict";\n${PRELUDE(names)}\n${wrapped ? code : `function* main() {\n${code}\n}`}`
    const r = vm.evalCode(src, 'run.js')
    if (r.error) { const e = vm.dump(r.error); r.error.dispose(); throw new Error(`${e?.name ?? 'Error'}: ${e?.message ?? JSON.stringify(e)}`) }
    r.value.dispose()
    call('__start')
    let step = JSON.parse(call('__step', 'next', '{}'))
    while (!step.done) {
      if (Date.now() > end) throw new Error(`the run took longer than ${totalMs / 1000} s`)
      const { op, args } = step.value ?? {}
      // Own properties only: a name such as constructor must not reach the prototype of the op table.
      const fn = typeof op === 'string' && Object.hasOwn(ops, op) ? ops[op] : null
      let kind = 'next', payload
      if (!fn) { kind = 'throw'; payload = `unknown op ${JSON.stringify(op)}: yield an op such as g.addNodes(...)` }
      else try {
        (args ?? []).forEach((a, i) => refuseNull(a, `argument ${i + 1} of ${op}`))
        payload = await fn(...(args ?? []))
      } catch (e) { kind = 'throw'; payload = e.message }
      step = JSON.parse(call('__step', kind, JSON.stringify(kind === 'throw' ? { e: payload } : { v: payload })))
    }
    if (step.value !== undefined) refuseNull(step.value, 'the result of the run')
    readLogs()
    // A raw begin with no commit keeps the SQLite write transaction open, and every other session waits on it.
    const left = abort()
    if (left.length) return { error: `the run ended with an open task: use task(name, body), or yield commit`, logs, rolledBack: left }
    return { result: step.value, logs }
  } catch (e) {
    readLogs()
    const rolledBack = abort()
    // QuickJS 2025-09-13 does not compile a yield in the head of a for...of in a generator (caasi/dong3#166,
    // fixed in bellard/quickjs@69090b9, in no release yet). The compile of the run fails, so no op runs, also
    // when the loop is in a function that is never called, and the code cannot catch the error. The message
    // depends on the shape: a bare yield gives stack underflow, a yield inside a call (Object.entries(yield* op))
    // gives nip_catch. Another fault can give the same message, so the advice says "can". Remove the advice with
    // the upgrade that has the fix: the test of #166 then fails.
    if (/^InternalError: (stack underflow|nip_catch: no catch op)/.test(e.message)) {
      return { error: `${e.message}. In QuickJS, a yield in the head of a for...of can cause this error, before the first op of the run: write const xs = yield* op; for (const x of xs)`, logs, rolledBack }
    }
    return { error: e.message, logs, rolledBack }
  } finally {
    vm.dispose()
    rt.dispose()
  }
}
