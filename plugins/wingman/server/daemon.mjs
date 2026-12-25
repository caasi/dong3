#!/usr/bin/env node
// wingman daemon: holds the LAN HTTPS port for every wingman session of one data directory,
// forwards /<id>/... to the Unix socket of the session that registered <id>, and owns the
// ASR and TTS backends. Sessions connect to <data>/daemon.sock (JSON lines); the first session
// that finds no daemon starts one. The daemon exits GRACE_MS after the last connection closes.
//
// The numbered rules are the ones checked with TLA+ (Daemon.tla, RULES.md of the design spike).
// Each one is required: without it a checked property fails.
//
// A session runs this file from a copy, <data>/daemon/daemon-v<N>.mjs (rule 8), so it can use
// Node built-ins only: no node_modules, no file next to the plugin.
//
// Usage: node daemon-v<N>.mjs <data dir> <plugin root>
import https from 'node:https'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { spawn, execFileSync } from 'node:child_process'
import { pipeline } from 'node:stream'

// Increase this number in every change to this file. A session that brings a higher number makes
// the running daemon exit, and the newest copy starts (rule 9). voice.mjs reads it with a regex.
const DAEMON_VERSION = 15

// The exit codes that a session reads when the daemon that it started cannot bind the port.
const EXIT_IN_USE = 10, EXIT_NOT_AVAIL = 11

const [DATA, ROOT] = process.argv.slice(2)
const SOCK = path.join(DATA, 'daemon.sock'), SESSIONS = path.join(DATA, 'sessions')
const GRACE_MS = Number(process.env.WINGMAN_GRACE_MS) || 10000  // rule 5: much longer than the 100 ms connect retry of a session
const STOP_MS = 5000  // a backend that ignores SIGTERM this long gets SIGKILL, so the port does not stay held
// A backend that ends by itself starts again after these waits; after RESTARTS in RESTART_WINDOW_MS the daemon gives up.
const READY_MS = Number(process.env.WINGMAN_READY_MS) || 2000  // the time between two checks of the ready state
const READY_UP_MS = Number(process.env.WINGMAN_READY_UP_MS) || 30000  // the same, while both backends are up
const BACKOFF_MS = (process.env.WINGMAN_BACKOFF_MS || '2000,10000,30000').split(',').map(Number)
const RESTARTS = 5, RESTART_WINDOW_MS = 5 * 60000
// The longest time that the ASR backend waits for the TTS backend to answer (see ttsFirst).
const TTS_FIRST_MS = Number(process.env.WINGMAN_TTS_FIRST_MS) || 120000

const log = (...a) => console.log(new Date().toISOString(), `[${process.pid}]`, ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const line = o => JSON.stringify(o) + '\n'

let cfg, cert, key
try {
  cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'))
  cert = fs.readFileSync(cfg.tls.cert)
  key = fs.readFileSync(cfg.tls.key)
} catch (e) {
  log(`cannot read the configuration: ${e.message}`)
  process.exit(1)
}

const listen = (server, ...where) => new Promise(resolve => {
  server.once('error', resolve)
  server.listen(...where, () => { server.off('error', resolve); resolve(null) })
})

// --- the HTTPS port

const routes = new Map()  // id -> the Unix socket of the session that registered it

// The sessions of a daemon that ended register again within a moment (rule 4). In that moment a
// 404 would make the page give up (EventSource stops at an HTTP error), so a young daemon waits.
let born = Infinity
async function route(id) {
  for (const end = born + 3000; !routes.has(id) && Date.now() < end;) await sleep(100)
  return routes.get(id)
}

// The id pattern is also the guard that keeps a request path out of the file system.
async function proxy(req, res) {
  const url = new URL(req.url, 'https://x')
  // The same file twice: /ca.crt is for phones, which expect the .crt name and the x509-ca-cert type for a CA.
  const caType = { '/ca.pem': 'application/x-pem-file', '/ca.crt': 'application/x-x509-ca-cert' }[url.pathname]
  if (caType) {
    const ca = cfg.tls.ca
    if (ca && fs.existsSync(ca)) res.writeHead(200, { 'Content-Type': caType }).end(fs.readFileSync(ca))
    else res.writeHead(404).end()
    return
  }
  // A session id has 8 characters; a session of an older plugin version still has 12 when it registers here.
  const m = /^\/([0-9a-f]{8}(?:[0-9a-f]{4})?)(\/.*)?$/.exec(url.pathname)
  if (!m) { res.writeHead(404).end(); return }
  if (!m[2]) { res.writeHead(301, { Location: `/${m[1]}/${url.search}` }).end(); return }  // relative URLs need the slash
  const sock = await route(m[1])
  if (!sock) { res.writeHead(404).end(); return }
  const up = http.request({ socketPath: sock, path: m[2] + url.search, method: req.method, headers: req.headers }, r => {
    res.writeHead(r.statusCode, r.headers)
    pipeline(r, res, () => {})  // when the session ends, its SSE and audio streams end at the page too
  })
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(404).end()
    else res.destroy()
  })
  res.on('close', () => { if (!res.writableFinished) up.destroy() })  // the page left: end the SSE or audio stream
  req.pipe(up)
}

// One bad request must not end the process: every session on the port depends on the daemon.
// A request target that is not a URL is 400; any other throw or rejection is 500.
const guard = fn => async (req, res) => {
  try {
    await fn(req, res)
  } catch (e) {
    if (res.headersSent) res.destroy()
    else res.writeHead(e.code === 'ERR_INVALID_URL' ? 400 : 500).end()
  }
}

// Rule 1: the port first. A daemon that cannot bind it exits at once, and touches no socket file.
const web = https.createServer({ cert, key }, guard(proxy))
const bindErr = await listen(web, cfg.port, cfg.host)
if (bindErr) {
  log(`cannot bind ${cfg.host}:${cfg.port}: ${bindErr.code || bindErr.message}`)
  process.exit({ EADDRINUSE: EXIT_IN_USE, EADDRNOTAVAIL: EXIT_NOT_AVAIL }[bindErr.code] ?? 1)
}

// A session can ask for one more address, for example its Tailscale address (/wingman:start tailnet). While
// the address is open, it serves the page of every session: the token of each session still guards its page.
// It closes when the last session that asked for it leaves. One more address for each session: a new one replaces it.
const extra = new Map()  // address -> { s: its HTTPS server, err: a promise of the listen error or null, users: session ids, waiting: count }
const alsoOf = new Map()  // session id -> the address it asked for
async function serveAlso(id, addr) {
  if (alsoOf.get(id) === addr) return null  // asked again: the pages that use it stay connected
  if (addr === cfg.host) { release(id); return null }
  // The old address stays until the new one listens: a failed switch keeps the URL that the user has.
  if (!net.isIP(addr)) return `wingman cannot also serve "${addr}": it is not an IP address.`
  let e = extra.get(addr)
  if (!e) {  // in the map before the listen ends, so that a second session waits for the same listen
    const s = https.createServer({ cert, key }, guard(proxy))
    extra.set(addr, e = { s, err: listen(s, cfg.port, addr), users: new Set(), waiting: 0 })
  }
  e.waiting++
  const err = await e.err
  e.waiting--
  if (err) {
    if (extra.get(addr) === e) extra.delete(addr)
    return `wingman cannot also serve ${addr}:${cfg.port}: ${err.code || err.message}. The page stays on ${alsoOf.get(id) ?? cfg.host}.`
  }
  if (!routes.has(id)) {  // the session left while the listen ran: a session that still waits keeps the address
    if (!e.users.size && !e.waiting) close(addr, e)
    return null
  }
  release(id)
  if (!e.users.size) log(`also serving ${addr}:${cfg.port}`)
  e.users.add(id)
  alsoOf.set(id, addr)
  return null
}
function release(id) {
  const addr = alsoOf.get(id), e = extra.get(addr)
  alsoOf.delete(id)
  if (e?.users.delete(id) && !e.users.size) close(addr, e)
}
function close(addr, e) {
  extra.delete(addr)
  e.s.closeAllConnections()
  e.s.close()
  log(`stopped serving ${addr}:${cfg.port}`)
}
const served = (id, addr) => addr === cfg.host || alsoOf.get(id) === addr ? addr : null

// --- backends (rules 10 to 12): only the daemon that holds the port starts or stops them.
// A backend is found by its exact command line, so no pid file is needed.

const expand = a => a.replaceAll('${CLAUDE_PLUGIN_ROOT}', ROOT).replaceAll('${CLAUDE_PLUGIN_DATA}', DATA)
const commandLine = name => cfg[name]?.command?.length ? cfg[name].command.map(expand).join(' ') : null

function procs() {
  return execFileSync('ps', ['-ww', '-eo', 'pid=,pgid=,args=']).toString().split('\n')
    .map(l => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(l)).filter(Boolean)
    .map(m => ({ pid: Number(m[1]), pgid: Number(m[2]), args: m[3].trim() }))
}

async function answers(url) {
  try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return true } catch { return false }  // any HTTP status counts
}

// The backends that this daemon started or adopted: name -> { pgid, restarts (times) }. A program
// with a different command line that answers on the URL is not watched: it is not ours to start.
const watched = {}
const watch = (name, pgid) => { watched[name] = { pgid, restarts: watched[name]?.restarts ?? [] } }

// A reload (rules 13 and 14, checked with the TLA+ model tools/wingman/tla/Reload.tla, #125): it waits until each ensure in
// flight ends, and while it runs, a register and a restart timer start no ensure. Without either rule, an ensure
// that read the old command before the switch starts the old backend again, and the new one cannot bind the port.
let reloading = null  // a promise while a reload runs
let inflight = 0, settledWaiters = []
const settled = () => inflight ? new Promise(r => settledWaiters.push(r)) : Promise.resolve()
async function counted(name, owner) {
  inflight++
  try { return await waits(name, () => ensureNow(name, owner)) } finally { if (!--inflight) for (const w of settledWaiters.splice(0)) w() }
}
// The ensures of each backend that run now, with the wait for the TTS backend: the ready state of such a backend
// is off, not failed (see stateOf).
const waiting = { asr: 0, tts: 0, speaker: 0 }
async function waits(name, f) {
  waiting[name]++
  try { return await f() } finally { waiting[name]-- }
}
const ensure = name => waits(name, async () => {
  for (;;) {
    if (name === 'asr') await ttsFirst()  // before rule 14: a reload must not wait for the load of the TTS model
    if (!reloading) return counted(name)
    // Rule 14. Then the TTS check again: the reload can have started another TTS backend that does not answer yet.
    while (reloading) await reloading
  }
})

// The ASR backend starts after the TTS backend answers. A vLLM backend measures the free GPU memory while it
// starts, and stops when a TTS backend that loads on the same GPU takes that memory (measured with asr_qwen.py and
// a TTS backend on vLLM: two failed starts each time). A TTS backend that answers has its model in memory. Its first
// request takes about 0.8 GB more; the ASR backend started three times with that request at the same moment.
// Not for a restart timer: a backend that ended by itself starts again at once (rule 15 is unchanged).
// The ASR backend waits only when the daemon would start it now, and the TTS backend has a command but does not
// answer. A TTS server of its own is not ours to wait for, and an ASR backend that runs has nothing to start.
async function waitsForTts() {
  const asr = commandLine('asr')
  if (!asr || !commandLine('tts')) return false
  if (brokenLinks('asr').length) return false  // nothing will start: the note goes in the reply now, not after the wait
  if (brokenLinks('tts').length) return false  // the daemon starts no TTS backend. Known limit (backends.md): one that already runs and still loads
  if (procs().some(p => p.args === asr) || await answers(cfg.tts.url)) return false
  return !await answers(cfg.asr.url)  // last: an ASR URL that does not answer takes the timeout of answers()
}
async function ttsFirst() {
  const end = Date.now() + TTS_FIRST_MS
  while (!exiting && await waitsForTts()) {
    if (Date.now() >= end) { log(`asr: the TTS backend did not answer in ${TTS_FIRST_MS / 1000} s; the ASR backend starts now`); return }
    await sleep(1000)
  }
}

// A start waits for the TTS backend in the background, so a session does not wait for the load of a model.
// now: how to start the ASR backend at once (inside a reload, counted, because ensure would wait for the reload).
// waits: a check during waitsForTts() shows the ASR as off, not as failed.
const ensureAsr = now => waits('asr', async () => {
  if (!await waitsForTts()) return now('asr')
  ensure('asr').then(n => n && log(n), e => log(`asr: ${e.message}`))
  return `asr: starts when the TTS backend answers. Log: ${path.join(DATA, 'daemon.log')}`
})

// An argument of a backend command that is a link to a missing file, as a list of notes (empty: no such argument).
// A system upgrade can remove the Python that a venv links to (Ubuntu 26.04 removed /usr/bin/python3.12). Then a
// script that gets the python as an argument starts, fails at once, and the restarts hide the cause.
// Synchronous, so that ensureNow() keeps the spawn in the step after its await.
function missingLink(arg) {
  if (!path.isAbsolute(arg) || fs.existsSync(arg)) return []
  try { fs.readlinkSync(arg) } catch { return [] }  // not a link: spawn() reports a missing command
  const venv = path.dirname(path.dirname(arg))
  const note = `${arg} links to ${missingEnd(arg)}, which does not exist.`
  const version = path.basename(arg).startsWith('python') ? venvVersion(venv) : { tag: 'none' }
  if (version.tag === 'none') return [note]
  return [note, `It is the Python of the venv ${venv}, which needs Python ${version.value}. Run \`uv python install ${version.value}\` and \`uv venv --allow-existing --managed-python --python ${version.value} ${venv}\` (README, "A venv lost its Python").`]
}

const brokenLinks = name => (cfg[name]?.command ?? []).map(expand).flatMap(missingLink)

// The first missing file of a chain of links: a venv links python3 to python, and python to the Python.
// The limit stops a loop of links.
function missingEnd(link) {
  let at = link
  for (let hop = 0; hop < 40; hop++) {
    try { at = path.resolve(path.dirname(at), fs.readlinkSync(at)) } catch { return at }
  }
  return at
}

// The minor version of the Python of a venv, from its pyvenv.cfg. none: the directory is not a venv.
function venvVersion(venv) {
  let text
  try { text = fs.readFileSync(path.join(venv, 'pyvenv.cfg'), 'utf8') } catch { return { tag: 'none' } }
  const m = /^version(?:_info)? = (\d+\.\d+)/m.exec(text)  // uv writes version_info, python -m venv writes version
  return m ? { tag: 'some', value: m[1] } : { tag: 'none' }
}

// Everything after the await is synchronous, and spawn() returns only after the exec of the
// child (measured: ps shows the new command line at once). So two sessions that register together
// start a backend once, and the scan of the exit sees every backend that an ensure started.
// owner: the watched object of a restart timer (rule 15, see restart()).
async function ensureNow(name, owner) {
  const args = cfg[name]?.command?.length ? cfg[name].command.map(expand) : null
  if (!args) return null
  const up = await answers(cfg[name].url)
  if (exiting) return null  // rule 10: the exit can have stopped the backends already
  if (owner && watched[name] !== owner) {  // rule 15: after the await, in the same synchronous step as the adopt or the spawn
    log(`${name}: no restart for backend group ${owner.pgid}: it is no longer the watched backend`)
    return null
  }
  const found = procs().find(p => p.args === args.join(' '))
  if (found) {  // rule 11: adopt it
    watch(name, found.pgid)
    return up ? null : `${name}: still loading (pid ${found.pid}).`
  }
  if (up) return null
  const broken = brokenLinks(name)
  if (broken.length) return `${name}: wingman does not start the backend. ${broken.join(' ')}`
  owner?.restarts.push(Date.now())  // rule 15: only a spawn by a restart timer counts
  const logPath = path.join(DATA, `${name}.log`), out = fs.openSync(logPath, 'a')
  const child = spawn(args[0], args.slice(1), { detached: true, stdio: ['ignore', out, out], cwd: DATA })
  fs.closeSync(out)
  child.on('error', () => {})  // a missing command: child.pid is undefined, reported below
  if (!child.pid) return `${name}: could not start ${args[0]}. Run /wingman:init.`
  child.unref()
  watch(name, child.pid)  // detached: its own process group
  log(`${name}: started (pid ${child.pid})`)
  return `${name}: started (pid ${child.pid}). A model can take a minute to load. Log: ${logPath}`
}

const BACKENDS = ['tts', 'speaker', 'asr']  // speaker is optional: no command, nothing to start. tts before asr (ttsFirst)
const ensureAll = () => Promise.all(BACKENDS.map(n => n === 'asr' ? ensureAsr(ensure) : ensure(n))).then(n => n.filter(Boolean), e => [`backends: ${e.message}`])

const alive = pgid => { try { process.kill(-pgid, 0); return true } catch { return false } }

// Rule 12: every process group whose command line matches, also one that a person started by hand.
// The whole group: a launcher such as uv runs the backend as its child.
async function stopBackends(want = BACKENDS.map(commandLine).filter(Boolean)) {
  const all = procs(), own = all.find(p => p.pid === process.pid)?.pgid
  const groups = new Set(all.filter(p => want.includes(p.args)).map(p => p.pgid))
  await Promise.all([...groups].filter(g => g > 1 && g !== own).map(async g => {
    try { process.kill(-g, 'SIGTERM') } catch { return }
    for (const end = Date.now() + STOP_MS; Date.now() < end; await sleep(100)) if (!alive(g)) { log(`backend group ${g}: stopped`); return }
    try { process.kill(-g, 'SIGKILL') } catch {}
    log(`backend group ${g}: killed after ${STOP_MS} ms`)
  }))
}

// A watched backend that ended by itself starts again after a wait. Never in the exit: the exit stops them (rule 12).
function restart(name, w) {
  recheckFresh()  // the page shows the end at once; a check in flight can have seen the backend up
  w.restarts = w.restarts.filter(t => Date.now() - t < RESTART_WINDOW_MS)
  if (w.restarts.length >= RESTARTS) {
    delete watched[name]
    const note = `${name}: the backend ended again after ${RESTARTS} restarts in 5 minutes, so wingman does not start it again. Its log: ${path.join(DATA, `${name}.log`)}`
    log(note)
    for (const c of conns) if (c.registered) c.write(line({ note }))
    return
  }
  const wait = BACKOFF_MS[Math.min(w.restarts.length, BACKOFF_MS.length - 1)]
  log(`${name}: backend group ${w.pgid} ended; start it again in ${wait} ms`)
  w.pending = true
  // Rule 15 (checked with the TLA+ model tools/wingman/tla/Restart.tla, #146): the timer starts nothing when w is no
  // longer watched[name]. Then a reload or a register started or adopted a process after the scan, or a reload deleted
  // watched[name]. A new watched object gets its own timer when its process ends, and it continues the count of w: it
  // shares the restarts array of w, unless a reload changed the command, which starts a new count. Without this rule,
  // two timers start processes, each one counts in its own array, and the limit of RESTARTS does not stop them.
  // ensureNow() does the check after its await of answers(), in the same synchronous step as the spawn: a register can
  // replace w during that await, and a reload during the wait of rule 14. Only a spawn by the timer pushes to
  // w.restarts. An adopt, for example of a process that a person started, and a URL that answers are not counted.
  // If they were counted, the daemon could give up after fewer than RESTARTS starts.
  setTimeout(async () => {
    while (reloading) await reloading  // rule 14
    await counted(name, w).then(n => {
      if (!n) return
      log(n)
      if (brokenLinks(name).length) for (const c of conns) if (c.registered) c.write(line({ note: n }))  // no session asked
    }, e => log(`${name}: ${e.message}`))
    if (watched[name] === w) delete watched[name]  // nothing started or adopted: another program answers, or the exit began
  }, wait)
}
setInterval(() => {
  if (exiting) return
  for (const [name, w] of Object.entries(watched)) if (!w.pending && !alive(w.pgid)) restart(name, w)
}, 1000)

// --- ready state (#176): the page shows whether the ASR and the TTS backend answer.
// Each message gives the full state of both, never a change, so the newest message is always right.
// up: its URL answers. starting: the daemon started or adopted it (watched), and its URL does not answer yet.
// off: an ensure of it runs now (also the wait for the TTS backend), or a reload runs, which starts it.
// failed: none of these: the daemon gave up, the command did not start, or a backend that is not ours ended.
// Both backends have a URL: the session refuses a config without one.
let ready = { asr: { tag: 'off' }, tts: { tag: 'off' } }  // before the first check, nothing is started yet
let checking = { tag: 'idle' }  // or { tag: 'running', done: <promise of the state> }
async function stateOf(name) {
  const url = cfg[name].url
  const up = await answers(url)
  if (cfg[name].url !== url) return stateOf(name)  // a reload changed the URL during the probe: the answer is old
  if (up) return { tag: 'up' }
  if (watched[name]) return { tag: 'starting' }
  if (waiting[name] || reloading) return { tag: 'off' }
  return { tag: 'failed' }
}
function check() {
  if (checking.tag === 'running') return checking.done
  const done = (async () => {
    const [asr, tts] = await Promise.all([stateOf('asr'), stateOf('tts')])
    const next = { asr, tts }
    if (JSON.stringify(next) !== JSON.stringify(ready)) {
      ready = next
      for (const c of conns) if (c.registered) c.write(line({ ready }))
    }
    return ready
  })().finally(() => { checking = { tag: 'idle' }; schedule() })  // the next check follows the state that this one saw
  checking = { tag: 'running', done }
  return done
}
// A check that starts after this call: a check in flight can have read the state before the caller changed it.
async function freshCheck() {
  if (checking.tag === 'running') await checking.done.catch(() => {})
  return check()
}
const recheck = () => { if (!exiting) check().catch(e => log(`ready: ${e.message}`)) }
const recheckFresh = () => { if (!exiting) freshCheck().catch(e => log(`ready: ${e.message}`)) }
// Every READY_MS while a backend is not up, every READY_UP_MS while both are. A check is a GET, and a backend can log
// each one (the access log of vLLM): at 2 s that is about 43,000 lines a day. The end of a watched backend shows at
// once (restart() and reload() check); a backend that is not ours shows its end after up to READY_UP_MS.
// Each check sets the next one from its own result, so a check that sees a backend go down brings the next one forward.
let nextCheck = setTimeout(recheck, READY_MS)  // not at once: the config and the state of the exit are set later in this file
function schedule() {
  clearTimeout(nextCheck)
  if (exiting) return
  const allUp = ready.asr.tag === 'up' && ready.tts.tag === 'up'
  nextCheck = setTimeout(recheck, allUp ? READY_UP_MS : READY_MS)
}

// --- reload (#125): apply a changed config.json while the sessions run

// What a reload changes: the keys that differ, the backends whose command changed, and whether the port, the
// address or the certificate changed. Those need a full restart: this daemon exits, and the next one reads config.json.
function plan(next) {
  const changed = [], keys = new Set([...Object.keys(cfg), ...Object.keys(next)])
  for (const k of [...keys].sort()) {
    const a = cfg[k], b = next[k]
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    const plain = o => o && typeof o === 'object' && !Array.isArray(o)
    if (BACKENDS.includes(k) && plain(a) && plain(b)) {
      for (const sub of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        if (JSON.stringify(a[sub]) !== JSON.stringify(b[sub])) changed.push(`${k}.${sub}`)
      }
    } else changed.push(k)
  }
  const cmdOf = (c, name) => c[name]?.command?.length ? c[name].command.map(expand).join(' ') : null
  const restart = BACKENDS.filter(n => cmdOf(cfg, n) !== cmdOf(next, n))
  const full = ['host', 'port', 'tls'].some(k => JSON.stringify(cfg[k]) !== JSON.stringify(next[k]))
  return { changed, restart, full }
}

async function reload(apply) {
  const read = () => JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'))
  if (!apply) return plan(read())
  while (reloading) await reloading  // one reload at a time
  let done
  reloading = new Promise(r => { done = r })
  try {
    const next = read(), p = plan(next)
    if (p.full) {
      log('reload: full restart')
      return { ...p, applied: true, notes: [] }  // the connection exits the daemon after it wrote this answer
    }
    await settled()  // rule 13
    // An error ends one step, not the apply: the daemon and the sessions keep one config, and the answer names it.
    const notes = [], attempt = async (what, f) => { try { return await f() } catch (e) { notes.push(`${what}: ${e.message}`) } }
    for (const name of p.restart) {
      delete watched[name]  // its end is not a crash
      const old = commandLine(name)
      if (old) await attempt(`${name}: stop`, () => stopBackends([old]))
      recheckFresh()  // its lamp goes off now, not after the stops of the other backends (each can take STOP_MS)
    }
    cfg = next
    recheckFresh()  // a changed URL; a check in flight can have seen the old one
    for (const c of conns) if (c.registered) c.write(line({ cfg }))  // each session follows the new config
    // Every backend, not only the restarted ones: a backend that did not start before starts now, also with no change.
    for (const name of BACKENDS) { const n = await attempt(name, () => name === 'asr' ? ensureAsr(counted) : counted(name)); if (n) notes.push(n) }
    if (p.changed.length) log(`reload: ${p.changed.join(', ')}${p.restart.length ? `; restarted ${p.restart.join(', ')}` : ''}`)
    return { ...p, applied: true, notes }
  } finally {
    reloading = null
    done()
    recheckFresh()  // off was the state of the reload: now starting, up or failed
  }
}

// --- the control socket

const conns = new Set()
let grace, exiting = null

// Rule 3: the grace runs whenever no connection is open, from the first listen on.
// A daemon whose spawner ended before it connected must not run forever.
function idle() {
  clearTimeout(grace)
  if (!conns.size && !exiting) grace = setTimeout(() => { log('no session: exit'); exit() }, GRACE_MS)
}

// Rules 6 and 7: the control server first (close() unlinks daemon.sock by name), then the backends,
// then the port. After the port is released, a next daemon can own the name daemon.sock, so
// nothing after that step may close or unlink it.
function exit() {
  return exiting ??= (async () => {
    clearTimeout(grace)
    ctl.close()
    for (const c of conns) c.destroy()
    await stopBackends().catch(e => log(`stop backends: ${e.message}`))
    const all = [web, ...[...extra.values()].map(e => e.s)]
    for (const s of all) s.closeAllConnections()
    await Promise.all(all.map(s => new Promise(r => s.close(r))))
    log('exit')
    process.exit(0)
  })()
}

// The files of a session that ended: its socket, the url file and the PNG of the QR code (both hold its token), and the
// files of its drop zone.
const forget = id => {
  for (const ext of ['sock', 'url', 'png']) fs.rmSync(path.join(SESSIONS, `${id}.${ext}`), { force: true })
  fs.rmSync(path.join(DATA, 'drops', id), { recursive: true, force: true })
}

function connection(c) {
  if (exiting) { c.destroy(); return }
  conns.add(c)
  clearTimeout(grace)
  const ids = []
  c.on('error', () => {})
  c.write(line({ version: DAEMON_VERSION, pid: process.pid, sessions: routes.size }))
  readline.createInterface({ input: c }).on('error', () => {}).on('line', async text => {
    let m
    try { m = JSON.parse(text) } catch { c.destroy(); return }
    if (m.exit) { log('exit requested'); exit(); return }  // rule 9: a session with a newer version asks
    if (m.serve && ids.length) {  // a running session asks for one more address: /wingman:start tailnet after /wingman:start
      const id = ids[ids.length - 1], err = await serveAlso(id, m.serve)
      if (!c.destroyed) c.write(line({ served: served(id, m.serve), notes: err ? [err] : [] }))
      return
    }
    if (m.reload && ids.length) {  // a running session asks: 'check' or 'apply'
      let answer
      try { answer = await reload(m.reload === 'apply') } catch (e) { answer = { error: e.message } }
      // A full restart: exit only after the answer is out. exit() destroys the connections, also unsent data.
      const full = answer.applied && answer.full
      if (!c.destroyed) c.write(line({ reload: answer }), () => { if (full) exit() })
      else if (full) exit()
      return
    }
    if (!m.register) return
    const { id, sock } = m.register
    if (!/^[0-9a-f]{8}(?:[0-9a-f]{4})?$/.test(id) || sock !== path.join(SESSIONS, `${id}.sock`)) {
      c.write(line({ ok: false, error: `bad register message: ${text}` }))
      return
    }
    routes.set(id, sock)
    ids.push(id)
    log(`session ${id}: registered (version ${m.register.version})`)
    const { also } = m.register, alsoErr = also ? await serveAlso(id, also) : null
    const notes = [...(alsoErr ? [alsoErr] : []), ...await ensureAll()]
    // cert: the certificate that this daemon serves; the file can be newer (init ran while the daemon runs)
    if (!c.destroyed) c.write(line({ ok: true, version: DAEMON_VERSION, cfg, cert: cert.toString(), notes, ready, also: also ? served(id, also) : null }))
    // Only after the reply: the session reads the first line after its register as the reply. A config of a reload
    // or a note that came first would refuse the session. ensureAll waits while a reload runs (rule 14).
    c.registered = true
    // The reply has the last state, so a start never waits for a probe (a URL that does not answer takes 2 s). A check
    // that starts now sees what ensureAll started, and a change reaches this session as a ready message.
    freshCheck().catch(e => log(`ready: ${e.message}`))
  })
  c.on('close', () => {
    conns.delete(c)
    for (const id of ids) {
      routes.delete(id)
      if (!exiting) release(id)
      // The session closed the connection itself: it stopped or ended. A connection that the daemon
      // closed in its exit belongs to a session that registers again with the next daemon.
      if (!exiting) { forget(id); log(`session ${id}: left`) }
    }
    idle()
  })
}

// Rule 2: only now, while it holds the port. A daemon that was killed leaves its socket file.
fs.rmSync(SOCK, { force: true })
const ctl = net.createServer(connection)
const umask = process.umask(0o077)  // the socket is owner only from its first moment: it can end the daemon
const ctlErr = await listen(ctl, SOCK)
process.umask(umask)
if (ctlErr) {
  log(`cannot listen on ${SOCK}: ${ctlErr.message}`)
  process.exit(1)
}
born = Date.now()
log(`version ${DAEMON_VERSION}: serving ${cfg.host}:${cfg.port}`)
idle()

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log(sig); exit() })
// An uninstall deletes the data directory: then nothing can reach this daemon any more.
setInterval(() => { if (!fs.existsSync(DATA)) exit() }, 5000)
