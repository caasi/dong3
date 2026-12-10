#!/usr/bin/env node
// quiver: an MCP server that serves one token-gated page per graph on the LAN, for each session.
//
// The server is idle (no socket, no daemon) until the first view call. Then it serves its pages on
// <data>/sessions/<id>.sock, and registers that socket with the quiver daemon (daemon.mjs) over
// <data>/daemon.sock. The daemon holds the port and forwards /<id>/... to that socket. The first
// session that finds no daemon starts one. The daemon exits about 10 s after the last session leaves.
// The daemon and this hand-off are a copy of wingman (plugins/wingman/server/voice.mjs). Its rules
// were checked with TLA+: see daemon.mjs.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { spawn } from 'node:child_process'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.QUIVER_DATA || ''
const CONFIG = path.join(DATA, 'config.json')
const SESSIONS = path.join(DATA, 'sessions')
const DAEMON_DIR = path.join(DATA, 'daemon'), DAEMON_SOCK = path.join(DATA, 'daemon.sock'), DAEMON_LOG = path.join(DATA, 'daemon.log')
const EXIT_IN_USE = 10, EXIT_NOT_AVAIL = 11  // the exit codes of daemon.mjs when it cannot bind the port
const CONNECT_MS = 10000  // rule 5: much shorter than this is the 100 ms retry, much longer is the grace of the daemon
// The id is also a path part of the URL and, later, a key in the store: no slash, no dot.
const GRAPH_ID = /^[A-Za-z0-9_-]{1,64}$/

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const escapeHtml = s => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const listen = (server, ...where) => new Promise(resolve => {
  server.once('error', resolve)
  server.listen(...where, () => { server.off('error', resolve); resolve(null) })
})

const REQUIRED = ['host', 'port', 'tls.cert', 'tls.key']
const missingKeys = cfg => REQUIRED.filter(k => k.split('.').reduce((o, p) => o?.[p], cfg) == null)
const CONFIG_HELP = `${CONFIG} must give host, port and tls.cert, tls.key and tls.ca: the paths of a server certificate, its key and the local CA that signed it. ` +
  'If the user has no local CA, they can make one with the wingman plugin (bin/wingman-tls) or with openssl.'

let running = null   // { id, token, app, sock, ctl, version, cfg, url, also }
let starting = null  // the first view call in flight: a second call waits for it

// --- the pages of this session. The app listens only on its Unix socket; the daemon strips the /<id> prefix.

// The token is the only gate: anyone on the LAN who has it can see the graphs of this session.
function authorized(url) {
  const t = Buffer.from(url.searchParams.get('t') || ''), want = Buffer.from(running.token)
  return t.length === want.length && crypto.timingSafeEqual(t, want)
}

function handle(req, res) {
  if (!running) { res.writeHead(404).end(); return }
  const url = new URL(req.url, 'http://x')
  if (!authorized(url)) { res.writeHead(403).end('forbidden'); return }
  const m = /^\/g\/([^/]+)$/.exec(url.pathname)
  if (req.method !== 'GET' || !m || !GRAPH_ID.test(m[1])) { res.writeHead(404).end(); return }
  // No X-Frame-Options: a later wingman page can show this page in an iframe.
  // no-referrer: the URL holds the token, and a later script or link must not send it to another site.
  const page = fs.readFileSync(path.join(HERE, 'page.html'), 'utf8').replaceAll('{{GRAPH}}', () => escapeHtml(m[1]))
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }).end(page)
}

// One bad request must not end the server. A request target that is not a URL is 400.
const guard = fn => async (req, res) => {
  try {
    await fn(req, res)
  } catch (e) {
    if (res.headersSent) res.destroy()
    else res.writeHead(e.code === 'ERR_INVALID_URL' ? 400 : 500).end()
  }
}

// --- the daemon (a copy of the wingman hand-off)

// Rule 8: the daemon runs from a copy in the data directory, never from this plugin directory.
// A plugin update removes the old plugin directory, and an older session must start the newest code.
function installDaemon() {
  const src = fs.readFileSync(path.join(HERE, 'daemon.mjs'), 'utf8')
  const version = Number(/^const DAEMON_VERSION = (\d+)$/m.exec(src)[1])
  fs.mkdirSync(DAEMON_DIR, { recursive: true })
  const dest = path.join(DAEMON_DIR, `daemon-v${version}.mjs`), tmp = `${dest}.${process.pid}.tmp`
  fs.writeFileSync(tmp, src)
  fs.renameSync(tmp, dest)  // a daemon that starts at this moment reads the whole old file or the whole new one
  return version
}

function spawnDaemon() {
  const newest = fs.readdirSync(DAEMON_DIR).map(f => /^daemon-v(\d+)\.mjs$/.exec(f)).filter(Boolean)
    .sort((x, y) => y[1] - x[1])[0][0]
  const out = fs.openSync(DAEMON_LOG, 'a')
  const child = spawn(process.execPath, [path.join(DAEMON_DIR, newest), DATA], { detached: true, stdio: ['ignore', out, out], cwd: DATA })
  fs.closeSync(out)
  child.on('error', () => {})
  child.unref()
  return child
}

// One connect: the socket, a reader of its next line, and the hello of the daemon. null when no daemon answers.
function dial() {
  return new Promise(resolve => {
    const c = net.connect(DAEMON_SOCK), lines = readline.createInterface({ input: c }), queue = [], waiters = []
    lines.on('error', () => {})  // readline repeats the socket error; the socket handler below takes it
    lines.on('line', l => { const w = waiters.shift(); if (w) w.resolve(l); else queue.push(l) })
    c.on('close', () => { for (const w of waiters.splice(0)) w.reject(new Error('the daemon closed the connection')) })
    c.on('error', () => resolve(null))
    const next = () => queue.length ? Promise.resolve(queue.shift())
      : c.destroyed ? Promise.reject(new Error('the daemon closed the connection'))
      : new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }))
    next().then(l => resolve({ c, lines, next: () => next().then(JSON.parse), hello: JSON.parse(l) }), () => resolve(null))
  })
}

// Rule 4: connect in a loop, start a daemon when none answers, and register. Returns the reply
// of the daemon: { ok, version, cfg, cert, notes, also }.
async function link(r) {
  let child = null, spawned = 0
  for (const end = Date.now() + CONNECT_MS; Date.now() < end; await sleep(100)) {
    if (running !== r) throw new Error('quiver was stopped while it started.')
    const d = await dial()
    if (d && d.hello.version < r.version) {
      d.c.end(JSON.stringify({ exit: true }) + '\n')  // rule 9: an older daemon exits; do not register with it
      continue
    }
    if (d) {
      d.c.write(JSON.stringify({ register: { id: r.id, sock: r.sock, version: r.version, ...(r.also && { also: r.also }) } }) + '\n')
      const reply = await d.next().catch(() => null)
      if (running !== r) { d.c.destroy(); throw new Error('quiver was stopped while it started.') }
      if (reply?.ok) {
        r.ctl = d.c  // only now: a serve message before the register reply would be read as that reply
        d.c.on('close', () => { if (running === r) relink(r) })
        d.lines.on('line', l => {
          let m
          try { m = JSON.parse(l) } catch { return }  // a bad line must not end the MCP server
          if ('served' in m) r.onServed?.(m)
        })
        return reply
      }
      d.c.destroy()
      if (reply) throw new Error(`the quiver daemon refused the session: ${reply.error}`)
      continue  // the daemon ended while it answered
    }
    if (child && child.exitCode === null && child.signalCode === null) continue  // still starting
    if (child?.exitCode === EXIT_NOT_AVAIL) throw new Error(`quiver cannot start: ${r.cfg.host} is not an address of this machine now. Change host in ${CONFIG}.`)
    // EADDRINUSE also comes from a daemon in its exit, which holds the port until it closed: try again.
    // Exit 0: a newer session made it exit at once.
    if (child && child.exitCode !== EXIT_IN_USE && child.exitCode !== 0) throw new Error(`the quiver daemon ended (exit code ${child.exitCode ?? child.signalCode}). Its log: ${DAEMON_LOG}`)
    if (Date.now() - spawned >= 1000) { child = spawnDaemon(); spawned = Date.now() }
  }
  if (child?.exitCode === EXIT_IN_USE) {
    throw new Error(`quiver cannot start: port ${r.cfg.port} on ${r.cfg.host} is in use by another program. Stop that program, or set a different port in ${CONFIG}.`)
  }
  throw new Error(`quiver cannot reach its daemon on ${DAEMON_SOCK}. Its log: ${DAEMON_LOG}`)
}

// The daemon ended (killed, or replaced by a newer one): register again with the same id and token,
// so that the URLs of the pages stay valid.
async function relink(r) {
  while (running === r) {
    try { await link(r); return } catch (e) { console.error(`quiver: ${e.message}`); await sleep(1000) }
  }
}

// "tailnet" or "tailscale" is the address in the Tailscale range 100.64.0.0/10; any other word is the
// name of an interface or one of the addresses of this machine.
const TAILNET = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./
function address(on) {
  const ifs = os.networkInterfaces(), all = Object.entries(ifs).flatMap(([name, a]) => a.map(x => ({ name, ...x })))
  const v4 = all.filter(x => x.family === 'IPv4' && !x.internal)
  const tailnet = /^(tailnet|tailscale)$/i.test(on)
  const hit = tailnet ? v4.find(x => TAILNET.test(x.address)) : v4.find(x => x.name === on) ?? all.find(x => x.address === on)
  if (hit) return hit.address
  const why = tailnet ? 'this machine has no Tailscale address (100.64.0.0/10) now. Is Tailscale up?' : 'it is not an interface or an address of this machine.'
  throw new Error(`quiver cannot serve on "${on}": ${why} Interfaces: ${[...new Set(v4.map(x => `${x.name} (${x.address})`))].join(', ')}.`)
}

async function serveMore(r, on) {
  const also = address(on)
  if (r.also === also) return []
  const m = await Promise.race([
    new Promise(done => { r.onServed = done; r.ctl.write(JSON.stringify({ serve: also }) + '\n') }),
    sleep(5000).then(() => null),
  ]).finally(() => { r.onServed = null })
  if (!m) throw new Error('the quiver daemon did not answer.')
  if (!m.served) throw new Error(m.notes.join(' '))
  r.also = m.served
  return []
}

async function start(on) {
  if (!DATA) throw new Error('quiver has no data directory (QUIVER_DATA is empty).')
  let cfg
  try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')) } catch (e) { throw new Error(`quiver is not configured: cannot read ${CONFIG} (${e.message}). ${CONFIG_HELP}`) }
  const missing = missingKeys(cfg)
  if (missing.length) throw new Error(`quiver is not configured: ${missing.join(', ')} missing. ${CONFIG_HELP}`)
  const also = on ? address(on) : null
  const version = installDaemon()
  fs.mkdirSync(SESSIONS, { recursive: true })
  fs.chmodSync(SESSIONS, 0o700)  // mkdir sets no mode on a directory that exists
  const id = crypto.randomBytes(6).toString('hex')  // not a secret: the token is
  const sock = path.join(SESSIONS, `${id}.sock`)
  const app = http.createServer(guard(handle))
  const err = await listen(app, sock)
  if (err) throw err
  const r = running = { id, token: crypto.randomBytes(16).toString('hex'), app, sock, ctl: null, version, cfg, also }
  let reply
  try { reply = await link(r) } catch (e) { await stop(); throw e }
  r.cfg = reply.cfg  // the daemon read config.json when it started: its host and port apply
  r.also = reply.also
  r.x509 = new crypto.X509Certificate(reply.cert)
  return reply.notes
}

async function stop() {
  if (!running) return
  const r = running
  running = null
  r.ctl?.destroy()  // the daemon removes the route at once, before the app closes
  r.app.closeAllConnections()
  await new Promise(resolve => r.app.close(resolve))
  fs.rmSync(r.sock, { force: true })
}

function urlOf(r, graph) {
  const addr = r.also || r.cfg.host, host = addr.includes(':') ? `[${addr}]` : addr
  return `https://${host}:${r.cfg.port}/${r.id}/g/${graph}?t=${r.token}`
}

async function view({ graph, on }) {
  if (typeof graph !== 'string' || !GRAPH_ID.test(graph)) throw new Error('graph must be 1 to 64 letters, digits, "_" or "-".')
  // start() sets running before the daemon answers, so a call in that window must wait for the start too.
  let notes = []
  if (starting || !running) notes = await (starting ??= start(on).finally(() => { starting = null }))
  if (on) notes = [...notes, ...await serveMore(running, on)]
  const r = running, addr = r.also || r.cfg.host
  if (addr !== r.cfg.host && !r.x509.checkIP(addr)) notes.push(`The server certificate does not cover ${addr}: the browser will warn.`)
  return [`The page of graph ${graph}: ${urlOf(r, graph)}`, 'The URL holds the token of this session: show it only to the user.', ...notes].join('\n')
}

// --- MCP

const mcp = new Server({ name: 'quiver', version: '0.1.0' }, { capabilities: { tools: {} } })

const TOOLS = [{
  name: 'view',
  description: 'Give the URL of the page that shows a graph. The first call starts the page server of this session.',
  inputSchema: {
    type: 'object',
    properties: {
      graph: { type: 'string', description: 'The id of the graph: 1 to 64 letters, digits, "_" or "-".' },
      on: { type: 'string', description: 'Optional. Also serve the pages on another network of this machine: "tailnet" for its Tailscale address, an interface name, or an address. Give it only when the user names a network.' },
    },
    required: ['graph'],
  },
}]

const text = t => ({ content: [{ type: 'text', text: t }] })
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
mcp.setRequestHandler(CallToolRequestSchema, async req => {
  try {
    if (req.params.name === 'view') return text(await view(req.params.arguments ?? {}))
    throw new Error(`unknown tool: ${req.params.name}`)
  } catch (e) {
    return { ...text(e.message), isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
// Claude Code can end this server without a tool call: MCP over stdio closes stdin first, then sends
// SIGTERM. Stop, so that the socket and the token do not outlive the session. Once only.
let ending
const shutdown = () => ending ??= stop().catch(() => {}).finally(() => process.exit(0))
process.stdin.on('end', shutdown)
mcp.onclose = shutdown
for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(sig, shutdown)
