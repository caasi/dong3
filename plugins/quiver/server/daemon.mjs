#!/usr/bin/env node
// quiver daemon: holds the LAN HTTPS port for every quiver session of one data directory, and
// forwards /<id>/... to the Unix socket of the session that registered <id>. Sessions connect to <data>/daemon.sock (JSON lines); the first session
// that finds no daemon starts one. The daemon exits GRACE_MS after the last connection closes.
//
// This file is a copy of the wingman daemon (plugins/wingman/server/daemon.mjs) without the
// backends and the reload. The numbered rules are the ones checked with TLA+ for wingman
// (Daemon.tla, RULES.md of the design spike). Rules 1 to 9 are kept here, with their numbers.
// Each one is required: without it a checked property fails. Rules 10 to 14 are about the
// backends and the reload of wingman, so they are not in this copy.
//
// A session runs this file from a copy, <data>/daemon/daemon-v<N>.mjs (rule 8), so it can use
// Node built-ins only: no node_modules, no file next to the plugin.
//
// Usage: node daemon-v<N>.mjs <data dir>
import https from 'node:https'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { pipeline } from 'node:stream'

// Increase this number in every change to this file. A session that brings a higher number makes
// the running daemon exit, and the newest copy starts (rule 9). voice.mjs reads it with a regex.
const DAEMON_VERSION = 2

// The exit codes that a session reads when the daemon that it started cannot bind the port.
const EXIT_IN_USE = 10, EXIT_NOT_AVAIL = 11

const [DATA] = process.argv.slice(2)
const SOCK = path.join(DATA, 'daemon.sock'), SESSIONS = path.join(DATA, 'sessions')
const GRACE_MS = Number(process.env.QUIVER_GRACE_MS) || 10000  // rule 5: much longer than the 100 ms connect retry of a session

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
  const m = /^\/([0-9a-f]{12})(\/.*)?$/.exec(url.pathname)
  if (!m) { res.writeHead(404).end(); return }
  if (!m[2]) { res.writeHead(301, { Location: `/${m[1]}/${url.search}` }).end(); return }  // relative URLs need the slash
  const sock = await route(m[1])
  if (!sock) { res.writeHead(404).end(); return }
  // agent: false gives each request its own connection to the session. With the shared agent, a request can take a kept
  // connection that the session closes at that moment (its keep-alive time ended): the request then fails, and the page gets 404.
  const up = http.request({ socketPath: sock, path: m[2] + url.search, method: req.method, headers: req.headers, agent: false }, r => {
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

// A session can ask for one more address, for example its Tailscale address (view with on: "tailnet"). While
// the address is open, it serves the page of every session: the token of each session still guards its page.
// It closes when the last session that asked for it leaves. One more address for each session: a new one replaces it.
const extra = new Map()  // address -> { s: its HTTPS server, err: a promise of the listen error or null, users: session ids, waiting: count }
const alsoOf = new Map()  // session id -> the address it asked for
async function serveAlso(id, addr) {
  if (alsoOf.get(id) === addr) return null  // asked again: the pages that use it stay connected
  if (addr === cfg.host) { release(id); return null }
  // The old address stays until the new one listens: a failed switch keeps the URL that the user has.
  if (!net.isIP(addr)) return `quiver cannot also serve "${addr}": it is not an IP address.`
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
    return `quiver cannot also serve ${addr}:${cfg.port}: ${err.code || err.message}. The page stays on ${alsoOf.get(id) ?? cfg.host}.`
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

// --- the control socket

const conns = new Set()
let grace, exiting = null

// Rule 3: the grace runs whenever no connection is open, from the first listen on.
// A daemon whose spawner ended before it connected must not run forever.
function idle() {
  clearTimeout(grace)
  if (!conns.size && !exiting) grace = setTimeout(() => { log('no session: exit'); exit() }, GRACE_MS)
}

// Rules 6 and 7: the control server first (close() unlinks daemon.sock by name), then the port.
// After the port is released, a next daemon can own the name daemon.sock, so nothing after that
// step may close or unlink it.
function exit() {
  return exiting ??= (async () => {
    clearTimeout(grace)
    ctl.close()
    for (const c of conns) c.destroy()
    const all = [web, ...[...extra.values()].map(e => e.s)]
    for (const s of all) s.closeAllConnections()
    await Promise.all(all.map(s => new Promise(r => s.close(r))))
    log('exit')
    process.exit(0)
  })()
}

// The socket of a session that ended.
const forget = id => fs.rmSync(path.join(SESSIONS, `${id}.sock`), { force: true })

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
    if (m.serve && ids.length) {  // a running session asks for one more address: a view with on: "tailnet" after a first view
      const id = ids[ids.length - 1], err = await serveAlso(id, m.serve)
      if (!c.destroyed) c.write(line({ served: served(id, m.serve), notes: err ? [err] : [] }))
      return
    }
    if (!m.register) return
    const { id, sock } = m.register
    if (!/^[0-9a-f]{12}$/.test(id) || sock !== path.join(SESSIONS, `${id}.sock`)) {
      c.write(line({ ok: false, error: `bad register message: ${text}` }))
      return
    }
    routes.set(id, sock)
    ids.push(id)
    log(`session ${id}: registered (version ${m.register.version})`)
    const { also } = m.register, alsoErr = also ? await serveAlso(id, also) : null
    const notes = alsoErr ? [alsoErr] : []
    // cert: the certificate that this daemon serves; the file can be newer (init ran while the daemon runs)
    if (!c.destroyed) c.write(line({ ok: true, version: DAEMON_VERSION, cfg, cert: cert.toString(), notes, also: also ? served(id, also) : null }))
    // Only after the reply: the session reads the first line after its register as the reply.
    c.registered = true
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
