// The harness that the daemon tests and the browser tests of quiver share: a data directory with its own port (world),
// and a small MCP client over stdio for a session in it. Needs npm ci in plugins/quiver, bash and openssl.
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// The daemon ends this long after its last session, unless a session gives another time.
export const GRACE = 1500
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return
  assert.fail(`timed out: ${what}`)
}
export const urlOf = result => /https:\/\/\S+/.exec(result.content[0].text)?.[0]
export const procs = () => execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n')
  .map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), args: m[2].trim() }))

// What this test file has open, as functions that close it. node:test runs the after hook of a file while its before
// hook still runs in two cases: no test of the file matches the name pattern, and the before hook goes over its time
// limit. So the after hook cannot close a value that the before hook gives. It calls end(), which closes what is open
// now, and each later step of the setup finds that the file ended.
const open = []
let ended = false
/** Fails when the test file ended: a setup calls it before each thing that it opens. */
export function live() { if (ended) throw new Error('the test file ended before its setup was complete') }
/** Gives the function that closes a thing that is open now. After end(), it closes the thing at once.
 * @param {() => unknown} close */
export async function atEnd(close) { if (ended) await close(); else open.push(close) }
/** The after hook of each test file: closes what the file has open, the newest first, and fails with the first error. */
export async function end() {
  ended = true
  const errors = []
  for (let close = open.pop(); close; close = open.pop()) try { await close() } catch (e) { errors.push(e) }
  if (errors.length) throw errors[0]
}

// A minimal MCP client over stdio, for a session that reads the data directory data.
function session(world, data = world.DATA, extra = {}) {
  live()
  const env = { ...process.env, QUIVER_DATA: data, QUIVER_GRACE_MS: String(GRACE), ...extra }
  const child = spawn(process.execPath, [path.join(REPO, 'plugins/quiver/server/quiver.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d; process.stderr.write(d) })
  let buf = '', id = 0
  const waiting = new Map()
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
      waiting.get(msg.id)?.resolve(msg); waiting.delete(msg.id)
    }
  })
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) { reject(new Error(`the session process ended before ${method}`)); return }
    waiting.set(++id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  // A call that still waits when the process ends would wait for ever.
  child.on('close', code => { for (const w of waiting.values()) w.reject(new Error(`the session process ended (exit ${code}) before its answer`)); waiting.clear() })
  world.started.push(child)
  return {
    child, stderr: () => stderr,
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      return r.result
    },
    tools: async () => (await rpc('tools/list')).result.tools,
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
    end: () => child.stdin.end(),
  }
}

// The files and the port of a world in the directory tmp.
async function place(tmp, DATA) {
  const TLS = path.join(tmp, 'tls')
  // The CA script of wingman: the test needs a CA, and quiver uses a CA that the user already has.
  execFileSync('bash', [path.join(REPO, 'plugins/wingman/bin/wingman-tls'), TLS, '127.0.0.1'], { stdio: 'ignore' })
  const CA = fs.readFileSync(path.join(TLS, 'ca.pem'))
  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  // The file can end while this function waits for the port: then the directory is gone, and must stay gone.
  live()
  fs.mkdirSync(DATA, { recursive: true })
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port,
    tls: { cert: path.join(TLS, 'server.pem'), key: path.join(TLS, 'server-key.pem'), ca: path.join(TLS, 'ca.pem') },
  }))
  const listening = () => new Promise(resolve => {
    const c = net.connect(port, '127.0.0.1')
    c.on('connect', () => { c.destroy(); resolve(true) }).on('error', () => resolve(false))
  })
  const sockets = () => { try { return fs.readdirSync(path.join(DATA, 'sessions')).filter(f => f.endsWith('.sock')) } catch { return [] } }
  return { CA, port, listening, sockets }
}

/** A data directory with its own port and its own CA, and the sessions that start in it. close() ends the sessions
 * and the daemon, and removes the directory. end() calls it too, and a second call does nothing new. */
export async function world() {
  live()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quiver-test-'))
  const started = [], DATA = path.join(tmp, 'data')
  const daemons = () => procs().filter(p => p.args.startsWith(`${process.execPath} ${path.join(DATA, 'daemon')}/daemon-v`))
  // Before the first await, so that end() finds this world at each later moment.
  atEnd(close)
  const w = { tmp, DATA, daemons, started, ...await place(tmp, DATA) }
  // A session that answered initialize: hello is the result of initialize.
  async function open(extra = {}) { const s = session(w, DATA, extra); return Object.assign(s, { hello: await s.init() }) }
  async function close() {
    // A session that still runs holds the pipes of this process, so the test file would not end.
    for (const child of started) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise(r => child.once('close', r)) }
    for (const d of daemons()) process.kill(d.pid)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return Object.assign(w, { session: (data, extra) => session(w, data, extra), open, close })
}
