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
import { openStore, drawChange } from './store.mjs'
import { runCode } from './runtime.mjs'
import { makeOps, REFERENCE, some, none } from './ops.mjs'
import { compileTs } from './typecheck.mjs'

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
let runs = Promise.resolve()  // one run at a time in a session: the store has one connection
// graph id -> the open pages of the graph: { res, name, sent, view }. name: the view name that the page follows,
// or null for a page of one view. sent: the id of the last move of the name that the page has. view: the view
// of that move (null when the name has none), or the one view of the page.
const listeners = new Map()
const viewports = new Map()  // graph id -> the last viewport that a page sent: { x, y, zoom, width, height }

const write = (res, event, id) => res.write(`${id == null ? '' : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`)
function send(graph, event) {
  const set = listeners.get(graph)
  for (const p of set ?? []) write(p.res, event)
  return set?.size ?? 0
}
// A page that follows a name gets a "moved" event with the view, and the version of the move as its id
// (ViewNames.tla). The browser sends the last id back when it connects again (Last-Event-ID), so a page
// that was away gets only the newest move. The event carries the change from the view of the last event
// to the new view (ViewDeltas.tla): the page applies it only when it shows "from", and else reads the
// whole view again.
function caughtUp(graph, p) {
  const h = reader().nameHead(graph, p.name)
  if (!h || h.moved <= p.sent) return
  const event = { kind: 'moved', view: h.view, id: h.moved, from: p.view }
  if (p.view != null && h.view != null) {
    const [c, warnings] = change(p.view, h.view)
    event.change = c
    if (warnings.length) event.warnings = warnings
  }
  write(p.res, event, h.moved); p.sent = h.moved; p.view = h.view
}
// The change from view a to view b: the nodes that are new or that changed ([id, label, x, y]), the ids
// of the nodes that went, the edges that are new or that changed ([id, src, tgt, label]), and the ids of
// the edges that went. With the change, the warnings of view b (store.mjs, drawView). View a is drawn only to
// compare, so its check is skipped: the check reads the whole view (plan 024 gives the cost).
const change = (a, b) => { const to = reader().drawView(b); return [drawChange(reader().drawView(a, { check: false }), to), to.warnings] }
// The open pages of a graph in this session, for view.pages.
const pagesOf = graph => [...listeners.get(graph) ?? []].map(p => ({ name: p.name, view: p.view }))

// The commits after the last one sent, of this session or of another one, can move a name of their
// graphs. The reader connection sees the commits of every other connection in PRAGMA data_version, also
// those of this session: it is checked each second while a page is open, and after each run.
let watcher = null, sentSeq = null
function notify() {
  if (sentSeq == null || !listeners.size) return
  const log = reader().logSince(sentSeq), graphs = new Set()
  for (const row of log.rows) for (const g of row.scopes) if (!g.startsWith('hom:')) graphs.add(g)
  for (const g of graphs) for (const p of listeners.get(g) ?? []) if (p.name != null) caughtUp(g, p)
  sentSeq = log.seq
}
function watchCommits() {
  if (watcher) return
  let seen = reader().dataVersion()
  sentSeq = reader().logSince(Infinity).seq
  watcher = setInterval(() => {
    const v = reader().dataVersion()
    if (v !== seen) { seen = v; notify() }
  }, 1000)
  watcher.unref()
}

// The store of this session. Each session has its own connection to the one file of the plugin.
let store = null
const SESSION = crypto.randomBytes(6).toString('hex')
// quiver-2.db: the store with versions (0.3). The first open copies the store of 0.2 (quiver.db), which stays.
const STORE = path.join(DATA, 'quiver-2.db'), OLD_STORE = path.join(DATA, 'quiver.db')
const db = () => store ??= openStore(STORE, { id: SESSION, pid: process.pid }, { from: fs.existsSync(OLD_STORE) ? OLD_STORE : undefined })
// The pages read on a second connection: it sees only committed data (WAL), so a page never draws the
// open task of a run, and it does not wait for the run. It never writes, so it holds no claim.
let readStore = null
const reader = () => readStore ??= (db(), openStore(STORE, { id: `${SESSION}:read`, pid: process.pid }, { migrate: false }))
let starting = null  // the first view call in flight: a second call waits for it

// --- the pages of this session. The app listens only on its Unix socket; the daemon strips the /<id> prefix.

// The token is the only gate: anyone on the LAN who has it can see the graphs of this session.
function authorized(url) {
  const t = Buffer.from(url.searchParams.get('t') || ''), want = Buffer.from(running.token)
  return t.length === want.length && crypto.timingSafeEqual(t, want)
}

// No X-Frame-Options: a later wingman page can show this page in an iframe.
// no-referrer: the URL holds the token, and a later script or link must not send it to another site.
const HEADERS = { 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }

async function body(req, max) {
  let size = 0
  const chunks = []
  for await (const c of req) { size += c.length; if (size > max) throw new Error('too large'); chunks.push(c) }
  return Buffer.concat(chunks).toString('utf8')
}

async function handle(req, res) {
  if (!running) { res.writeHead(404).end(); return }
  const url = new URL(req.url, 'http://x')
  if (!authorized(url)) { res.writeHead(403).end('forbidden'); return }
  // /g/<graph>/<name> follows a view name. /g/<graph>/v/<view id> shows one view.
  const m = /^\/g\/([^/]+)\/(?:v\/([1-9][0-9]{0,15})|([^/]+))(\/data|\/events|\/viewport)?$/.exec(url.pathname)
  if (!m || !GRAPH_ID.test(m[1]) || (m[3] != null && (!GRAPH_ID.test(m[3]) || m[3] === 'v'))) { res.writeHead(404).end(); return }
  const [, graph, viewText, name = null, sub = ''] = m, route = `${req.method} ${sub}`
  const view = viewText == null ? null : Number(viewText)
  if (view != null) {
    let v = null
    try { v = reader().view(view) } catch {}
    if (v?.graph !== graph) { res.writeHead(404, HEADERS).end(`no view ${view} of graph ${graph}`); return }
  }
  if (route === 'GET ') {
    const page = fs.readFileSync(path.join(HERE, 'page.html'), 'utf8').replaceAll('{{GRAPH}}', () => escapeHtml(graph))
      .replaceAll('{{NAME}}', () => name ?? '').replaceAll('{{VIEW}}', () => String(view ?? 0))
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...HEADERS }).end(page)
  } else if (route === 'GET /data') {
    // A page of a name reads the view of the name, and the version of its last move: its event stream
    // starts from that version.
    let d
    if (view != null) d = { ...reader().drawView(view), moved: 0 }
    else {
      const h = reader().nameHead(graph, name)
      d = h?.view != null ? { ...reader().drawView(h.view), moved: h.moved } : { view: null, graph, nodes: [], edges: [], warnings: [], moved: h?.moved ?? 0 }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ...HEADERS }).end(JSON.stringify(d))
  } else if (route === 'GET /events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', ...HEADERS })
    res.write(': open\n\n')
    if (!listeners.has(graph)) listeners.set(graph, new Set())
    // The move that the page shows: the header when the browser connects again, else the move of its first read.
    const given = req.headers['last-event-id'] ?? url.searchParams.get('since')
    const shown = given == null || given === '' ? NaN : Number(given)
    // With no id, the page is at the head of its name when it connects.
    const sent = Number.isInteger(shown) ? shown : name == null ? 0 : reader().nameHead(graph, name)?.moved ?? 0
    // The view of the move that the page has: the next event carries the change from it.
    const p = { res, name, sent, view: name == null ? view : sent > 0 ? reader().viewOf(graph, name, { version: sent }) : null }
    listeners.get(graph).add(p)
    watchCommits()
    if (name != null) caughtUp(graph, p)
    const ping = setInterval(() => res.write(': ping\n\n'), 15000)
    req.on('close', () => {
      clearInterval(ping)
      const set = listeners.get(graph)
      set?.delete(p)
      // No open page: cam.viewport gives none again (REFERENCE).
      if (!set?.size) { listeners.delete(graph); viewports.delete(graph) }
    })
  } else if (route === 'POST /viewport') {
    const v = JSON.parse(await body(req, 1024))
    // A viewport needs an open page: a late POST after the last page closed must not bring one back.
    if (!listeners.get(graph)?.size) { res.writeHead(409, HEADERS).end('no open page of this graph'); return }
    const bad = ['x', 'y', 'zoom', 'width', 'height'].find(k => typeof v?.[k] !== 'number' || !Number.isFinite(v[k]))
    if (bad) { res.writeHead(400, HEADERS).end(`the field ${bad} of the viewport must be a finite number`); return }
    viewports.set(graph, { x: v.x, y: v.y, zoom: v.zoom, width: v.width, height: v.height })
    res.writeHead(204, HEADERS).end()
  } else res.writeHead(404).end()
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
  clearInterval(watcher)
  watcher = null
  for (const set of listeners.values()) for (const p of set) p.res.end()
  listeners.clear()
  if (!running) return
  const r = running
  running = null
  r.ctl?.destroy()  // the daemon removes the route at once, before the app closes
  r.app.closeAllConnections()
  await new Promise(resolve => r.app.close(resolve))
  fs.rmSync(r.sock, { force: true })
}

// where: the view name, or v/<view id>.
function urlOf(r, graph, where) {
  const addr = r.also || r.cfg.host, host = addr.includes(':') ? `[${addr}]` : addr
  return `https://${host}:${r.cfg.port}/${r.id}/g/${graph}/${where}?t=${r.token}`
}

// The view tool reads on the reader connection, as the pages do: it does not wait in the chain of runs, and
// a read on the connection of a run would flush the kept writes of a task that the run has open.
async function view({ graph, name, view: id, on }) {
  if (typeof graph !== 'string' || !GRAPH_ID.test(graph)) throw new Error('graph must be 1 to 64 letters, digits, "_" or "-".')
  if (name != null && id != null) throw new Error('give name or view, not both')
  let where, about
  if (id != null) {
    const v = reader().view(id)
    if (v.graph !== graph) throw new Error(`view ${id} is a view of graph ${v.graph}, not of ${graph}`)
    where = `v/${id}`; about = `view ${id} of graph ${graph}`
  } else {
    name ??= 'main'
    const w = reader().viewOf(graph, name)
    where = name; about = `graph ${graph}, view name ${name} (the page follows the name)`
    if (w == null) about += `. No view has this name yet: the page shows nothing until the agent runs view.show or view.add on the name`
  }
  // start() sets running before the daemon answers, so a call in that window must wait for the start too.
  let notes = []
  if (starting || !running) notes = await (starting ??= start(on).finally(() => { starting = null }))
  if (on) notes = [...notes, ...await serveMore(running, on)]
  const r = running, addr = r.also || r.cfg.host
  if (addr !== r.cfg.host && !r.x509.checkIP(addr)) notes.push(`The server certificate does not cover ${addr}: the browser will warn.`)
  return [`The page of ${about}: ${urlOf(r, graph, where)}`, 'The URL holds the token of this session: show it only to the user.', ...notes].join('\n')
}

// --- the camera of the pages, for the cam.* ops

// With {node}, each page looks up the node in its own view: the pages of a graph can show different views.
function fly(graph, target = {}) {
  const { node, x, y, zoom } = target
  if (node != null ? typeof node !== 'string' : !Number.isFinite(x) || !Number.isFinite(y)) throw new Error('cam.fly needs {node} or {x, y}')
  // The page interpolates the zoom on a log scale: 0 or less leaves it with no view.
  if (zoom != null && !(Number.isFinite(zoom) && zoom > 0)) throw new Error('cam.fly: zoom must be a number above 0')
  const pages = send(graph, node != null ? { kind: 'fly', node, zoom: zoom ?? null } : { kind: 'fly', x, y, zoom: zoom ?? null })
  return { pages }
}

// --- the run tool

const RESULT_MAX = 20000
const RUN_MS = 120000  // the deadline of a run: the sandbox and the host ops that loop (view.layout)

// A failed run has the same keys each time. They come before logs, because a long result is cut at its end.
// warnings: only when a read found a view that does not match its graph (ops.mjs, checkView). They come before
// logs, and in a successful run also before result: the run that reads a large broken view has a long result.
// The error is cut before the JSON: a long error (a long key, a long id) must not push committed out of the cut.
const ERROR_MAX = 2000
const cut = e => e.length > ERROR_MAX ? `${e.slice(0, ERROR_MAX)} ... (cut at ${ERROR_MAX} characters)` : e
const warned = warnings => warnings.length ? { warnings } : {}
const failed = (error, committed = [], rolledBack = [], logs = [], warnings = []) => ({ error: cut(error), committed, rolledBack, ...warned(warnings), logs })

async function run(code, lang) {
  // The type check comes before the store: a type error must leave no trace.
  let js
  if (lang === 'ts') try { js = await compileTs(code) } catch (e) { return { text: JSON.stringify(failed(e.message), null, 1), error: true } }
  // The open can fail: the file is locked for longer than the busy timeout (the migration waits for the lock), or not a store.
  let s
  try { s = db() } catch (e) { return { text: JSON.stringify(failed(`the store did not open (the run did not start): ${e.message}`), null, 1), error: true } }
  const warnings = []
  const ops = makeOps(s, { fly, pages: pagesOf, viewport: graph => viewports.has(graph) ? some(viewports.get(graph)) : none }, { until: Date.now() + RUN_MS, warn: w => warnings.push(w) })
  const abort = () => { const names = []; while (s.openTasks()) { names.push(`task ${s.openTasks()}`); s.rollback() } return names }
  const since = s.lastCommit()
  // runCode can throw after the run: QuickJS aborted at dispose when the code changed a built-in prototype.
  let ran
  try { ran = await runCode(js ?? code, ops, abort, { totalMs: RUN_MS, wrapped: js !== undefined }) }
  catch (e) { ran = { error: `the sandbox failed: ${e.message}`, logs: [], rolledBack: abort() } }
  // A task that committed before the error stays: say so, or a run again writes it twice.
  const out = 'error' in ran ? failed(ran.error, s.commitsSince(since), ran.rolledBack, ran.logs, warnings) : { ...warned(warnings), result: ran.result, logs: ran.logs }
  notify()
  let text = JSON.stringify(out, null, 1)
  if (text.length > RESULT_MAX) text = `${text.slice(0, RESULT_MAX)}\n... (cut at ${RESULT_MAX} characters: read less, with limit and offset)`
  return { text, error: 'error' in out }
}

// --- MCP

// The version of the package, so that the MCP server and the plugin cannot disagree.
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version
const mcp = new Server({ name: 'quiver', version: VERSION }, { capabilities: { tools: {} } })

const TOOLS = [{
  name: 'run',
  description: `Run eDSL code on the graphs of quiver (a property graph store with pages on the LAN). ${REFERENCE}`,
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'The body of a generator function, as in: yield* task(\'add\', function* () { yield* g.addGraph(\'G\') })' },
      lang: { type: 'string', enum: ['js', 'ts'], description: 'Optional. "ts": the code is TypeScript, and the host checks its types before the run. The default is "js".' },
    },
    required: ['code'],
  },
}, {
  name: 'view',
  description: 'Give the URL of a page that shows a view of a graph: the view that a name points to (the page follows the name), or one view by its id. The first call starts the page server of this session.',
  inputSchema: {
    type: 'object',
    properties: {
      graph: { type: 'string', description: 'The id of the graph: 1 to 64 letters, digits, "_" or "-".' },
      name: { type: 'string', description: 'Optional. The view name that the page follows. The default is "main".' },
      view: { type: 'integer', description: 'Optional. The id of one view to show, in place of a name.' },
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
    if (req.params.name === 'run') {
      const { code, lang = 'js' } = req.params.arguments ?? {}
      // A refused argument is a failed run too: the agent reads one shape for each failure.
      const bad = typeof code !== 'string' ? 'code must be a string' : lang !== 'js' && lang !== 'ts' ? `lang must be "js" or "ts": ${JSON.stringify(lang)}` : null
      if (bad) return { ...text(JSON.stringify(failed(`${bad} (the run did not start)`), null, 1)), isError: true }
      const r = await (runs = runs.then(() => run(code, lang), () => run(code, lang)))
      return r.error ? { ...text(r.text), isError: true } : text(r.text)
    }
    throw new Error(`unknown tool: ${req.params.name}`)
  } catch (e) {
    return { ...text(e.message), isError: true }
  }
})

await mcp.connect(new StdioServerTransport())
// Claude Code can end this server without a tool call: MCP over stdio closes stdin first, then sends
// SIGTERM. Stop, so that the socket and the token do not outlive the session. Once only.
let ending
const shutdown = () => ending ??= stop().catch(() => {}).finally(() => { try { store?.close() } catch {} try { readStore?.close() } catch {} process.exit(0) })
process.stdin.on('end', shutdown)
mcp.onclose = shutdown
for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(sig, shutdown)
