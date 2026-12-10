// The eDSL runtime of quiver: the agent's code runs as the body of a generator in a QuickJS (WASM)
// sandbox. The code yields plain op objects, and this host runs each op and sends the result back.
// So the code can wait for async ops (a camera move, a file) without a promise in the sandbox.
//
// task(name, body) is sugar in the sandbox: it yields begin, then the body, then commit or rollback.
// A guest that stops at the deadline or the memory limit does not run its finally blocks (measured in
// the spike of plan 024), so the host rolls back every task that is still open.
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'

const PRELUDE = names => `
const __op = name => (...args) => ({ op: name, args })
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
function log(...a) { __logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')) }
let __it
globalThis.__start = () => { __it = main() }
globalThis.__step = (kind, json) => {
  const v = JSON.parse(json)
  const r = kind === 'throw' ? __it.throw(new Error(v)) : __it.next(v)
  return JSON.stringify({ done: r.done, value: r.value === undefined ? null : r.value })
}
globalThis.__logs = () => JSON.stringify(__logs)
`

let quickjs
const engine = async () => quickjs ??= await getQuickJS()

// ops: { 'g.addNodes': async (...args) => result, ... } and the three task ops begin, commit, rollback.
// abort: called when the guest stops with tasks still open; it rolls them back.
export async function runCode(code, ops, abort, { stepMs = 2000, totalMs = 120000, memBytes = 64 << 20 } = {}) {
  const QuickJS = await engine()
  const rt = QuickJS.newRuntime()
  rt.setMemoryLimit(memBytes)
  rt.setMaxStackSize(1 << 20)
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
      throw new Error(e?.message ? `${e.name ?? 'Error'}: ${e.message}` : JSON.stringify(e))
    }
    const v = vm.dump(r.value)
    r.value.dispose()
    return v
  }
  const readLogs = () => { try { logs = JSON.parse(call('__logs')) } catch { /* a dead guest keeps the logs it gave before */ } }
  try {
    const src = `${PRELUDE(names)}\nfunction* main() {\n${code}\n}`
    const r = vm.evalCode(src, 'run.js')
    if (r.error) { const e = vm.dump(r.error); r.error.dispose(); throw new Error(`${e?.name ?? 'Error'}: ${e?.message ?? JSON.stringify(e)}`) }
    r.value.dispose()
    call('__start')
    let step = JSON.parse(call('__step', 'next', 'null'))
    while (!step.done) {
      if (Date.now() > end) throw new Error(`the run took longer than ${totalMs / 1000} s`)
      const { op, args } = step.value ?? {}
      // Own properties only: a name such as constructor must not reach the prototype of the op table.
      const fn = typeof op === 'string' && Object.hasOwn(ops, op) ? ops[op] : null
      let kind = 'next', payload
      if (!fn) { kind = 'throw'; payload = `unknown op ${JSON.stringify(op)}: yield an op such as g.addNodes(...)` }
      else try { payload = await fn(...(args ?? [])) } catch (e) { kind = 'throw'; payload = e.message }
      step = JSON.parse(call('__step', kind, JSON.stringify(payload ?? null)))
    }
    readLogs()
    // A raw begin with no commit keeps the SQLite write transaction open, and every other session waits on it.
    const left = abort()
    if (left.length) return { error: `the run ended with an open task: use task(name, body), or yield commit`, logs, rolledBack: left }
    return { result: step.value, logs }
  } catch (e) {
    readLogs()
    const rolledBack = abort()
    return { error: e.message, logs, ...(rolledBack.length && { rolledBack }) }
  } finally {
    vm.dispose()
    rt.dispose()
  }
}
