// A run with lang 'ts': the code is checked against the types of the eDSL (the files of edsl/) with tsc, and the
// JavaScript that tsc writes is run. A type error stops the run before any op, so no write happens.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EDSL = path.join(HERE, 'edsl')
const DTS = fs.readdirSync(EDSL).filter(f => f.endsWith('.d.ts')).map(f => path.join(EDSL, f))
// The package exports no path to its CLI, so the path comes from its package.json. It is found at the first
// TypeScript run, not at import: a store without the package still runs JavaScript.
const findTsc = () => {
  try { return path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc') }
  catch { throw new Error('TypeScript is not installed: run npm ci in the folder of the quiver plugin, or run the code with lang "js"') }
}
// The annotation makes a plain yield give unknown, so only yield* gives the type of an op; the result must be JSON.
const HEAD = 'function* main(): Generator<Op<unknown>, Json | void, unknown> {\n'

// SIGKILL to the whole process group: the native tsc does not stop on SIGTERM (it finishes the check and exits 0;
// measured: a limit of 200 ms ended after 7 s). And where Node has no process.execve, the wrapper of the package
// runs the native tsc as its child, so a kill of the wrapper alone leaves the check running.
// A detached group does not end with the server: an exit (shutdown calls process.exit) kills the checks that run.
const running = new Set()
const killGroup = pid => { try { process.kill(-pid, 'SIGKILL') } catch { /* the group ended */ } }
process.on('exit', () => running.forEach(killGroup))
const tsc_ = (args, timeoutMs) => new Promise(resolve => {
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(child.pid)
  child.on('exit', () => running.delete(child.pid))
  let text = '', killed = false
  child.stdout.on('data', d => { text += d })
  child.stderr.on('data', d => { text += d })
  const timer = setTimeout(() => { killed = true; killGroup(child.pid) }, timeoutMs)
  child.on('error', e => { clearTimeout(timer); resolve({ code: -1, killed, text: e.message }) })
  child.on('close', code => { clearTimeout(timer); resolve({ code, killed, text }) })
})

// Gives the JavaScript source that defines main; throws with the type errors, at the lines of the code.
// tsc: the path of the CLI, for a test.
export async function compileTs(code, { timeoutMs = 30000, tsc = findTsc() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-ts-'))
  try {
    const src = path.join(dir, 'run.ts')
    fs.writeFileSync(src, `${HEAD}${code}\n}\n`)
    // es2024: QuickJS 0.32 has its methods (toSorted, findLast, Object.groupBy, measured); es2022 refused them.
    const args = [tsc, '--strict', '--noUncheckedIndexedAccess', '--exactOptionalPropertyTypes', '--target', 'es2024', '--lib', 'es2024', '--types', '', '--noEmitOnError', '--pretty', 'false', '--rootDir', dir, '--outDir', path.join(dir, 'out'), ...DTS, src]
    const out = await tsc_(args, timeoutMs)
    if (out.killed) throw new Error(`the type check took longer than ${timeoutMs / 1000} s`)
    if (out.code !== 0) {
      // An exit with no diagnostic is a failure of tsc itself (no binary for this platform, a crash).
      if (!/error TS\d+/.test(out.text)) throw new Error(`the type check failed (the run did not start): ${out.text.trim() || `exit ${out.code}`}`)
      const lines = out.text.split('\n').filter(Boolean).map(l => {
        const m = /run\.ts\((\d+),(\d+)\): (.*)$/.exec(l)
        return m ? `line ${m[1] - 1}, column ${m[2]}: ${m[3]}` : l
      })
      throw new Error(`type errors (the run did not start):\n${lines.join('\n')}`)
    }
    return fs.readFileSync(path.join(dir, 'out', 'run.js'), 'utf8')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
