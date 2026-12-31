#!/usr/bin/env node
// quiver: an MCP server that serves token-gated pages of graphs on the LAN, for each session.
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
import { openStore } from './store.mjs'
import { runCode } from './runtime.mjs'
import { INSTRUCTIONS, NAMESPACE_LIST, NAMESPACES, REFERENCE_DESCRIPTION, RUN_DESCRIPTION, TOPICS } from './reference.mjs'
import { makeOps, some, none, placeOut, pathOf, parseSelection, isBox, isWebSession, WEB_SESSION_WANT, SELECTION_BYTES } from './ops.mjs'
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
// The open event streams of the pages (#190, the model NavPage.tla in the design of #190). The URL of a page is the fact:
// the page shows the view of its URL. The server holds the place of each stream and decides every change of it: a move of
// a name takes the streams of that name at the view that the new view was made from (placeAfter), a new descendant of a view takes the streams with no
// name at their newest view to it, and a cam.go takes the streams of its web session at its place. A stream: { at (its place: a place of
// ops.mjs with a view, so its form is 'nameAt' or 'view'), head (the newest view in the last event, see newestAt), seq (the
// last commit that the server had seen when it placed the stream or looked at its graph), res, vp, vpAt, ping, session
// (the id of the web session) }. at and head are values that do not change: a move of the stream replaces them.
// Selection (#158, the model tools/quiver/tla/Select.tla, with its rule numbers). A web session is one browser tab: the
// page makes its id and gives it with its stream and with each POST. The server holds, in memory only, one selection
// for each web session and graph, and it is the one place of truth.
// R1: a selection is of one web session. Only the POSTs of its page and cam.select set it.
// R2: the server takes a POST only when the web session has a stream at the view of the POST, and it keeps the ids
// that the view has.
// R3: when a stream opens or moves, the server cuts the value of its graph to its view, and keeps the cut value.
// R4: the server sends the value to each stream of the web session and graph after each change, and to a stream after
// each open and move.
// R5: a page shows a click at once, but each selection event replaces what it shows, and after a POST that fails the
// page shows the last value of the stream again.
// R6: cam.select sets the value of the web session that it names, when that web session has a stream at the place or is
// away from it, cut to its view.
// A web session is away from a graph when it has a kept value and no stream for the graph: the page is in the
// background (a phone browser closes the stream), closed, or at another graph. Its page gets the value when its stream
// opens again (R3, R4). Its place is that of its last stream.
// Known limit: a copied tab can have the id of the tab that it was copied from, and then the two share one value.
const streams = new Set()
const NO_SELECTION = Object.freeze({ nodes: [], edges: [] })
const hasItems = items => items.nodes.length + items.edges.length > 0
// web session -> graph -> {items, at}. items is {nodes, edges}; at is the place of the stream that wrote the entry
// last. A change replaces an entry. A web session with no selection has no entry.
const selections = new Map()
const valueOf = (session, graph) => selections.get(session)?.get(graph)?.items ?? NO_SELECTION
function keep({ session, at }, items) {
  const graphs = selections.get(session) ?? new Map()
  if (hasItems(items)) graphs.set(at.graph, { items, at })
  else graphs.delete(at.graph)
  if (graphs.size) selections.set(session, graphs)
  else selections.delete(session)
}
// What the page of a stream shows. A web session can have two streams at two views (two tabs with one id, or a dead
// stream that the server has not closed yet), so the value can have ids that this view does not have.
const shown = st => reader().inView(st.at.view, valueOf(st.session, st.at.graph))
const send = (st, value = shown(st)) => st.res.write(`data: ${JSON.stringify({ kind: 'selection', ...value })}\n\n`)
const tell = st => { for (const o of streams) if (o.session === st.session && o.at.graph === st.at.graph) send(o) }
function setSelection(st, items) {
  keep(st, reader().inView(st.at.view, items))
  tell(st)
}
// R3, for a stream that just opened or moved.
function settle(st) {
  const before = valueOf(st.session, st.at.graph), value = shown(st)
  keep(st, value)
  // A cut drops ids, so a change is a change of a count.
  if (value.nodes.length !== before.nodes.length || value.edges.length !== before.edges.length) tell(st)
  else send(st, value)
}
// The values of a web session with no open stream stay this long, so that a reload, a lost connection or a phone in a
// pocket keeps the selection, and the map does not grow with each tab that ever opened.
const KEEP_MS = Number(process.env.QUIVER_SELECTION_KEEP_MS || 24 * 3600 * 1000)
const drops = new Map()
function stayFor(session) {
  clearTimeout(drops.get(session))
  drops.delete(session)
}
function dropLater(session) {
  if (!selections.has(session) || [...streams].some(st => st.session === session)) return
  drops.set(session, setTimeout(() => { selections.delete(session); drops.delete(session) }, KEEP_MS).unref())
}
const streamsOf = graph => [...streams].filter(st => st.at.graph === graph)
// One record for each web session that is away from the graph, with the fields of a stream that shown and keep read.
function awayOf(graph) {
  const open = new Set(streamsOf(graph).map(st => st.session))
  return [...selections].flatMap(([session, graphs]) => {
    const kept = graphs.get(graph)
    return kept && !open.has(session) ? [{ session, at: kept.at, page: 'away' }] : []
  })
}
// The store gives null for a name with no view, and throws for an id that is not a view: these two reads change that
// into an Option, so that no place, head or event holds a null.
function viewOfName(graph, name, opts) {
  const w = reader().viewOf(graph, name, opts)
  return w == null ? none : some(w)
}
function graphOfView(id) {
  try { return some(reader().view(id).graph) } catch { return none }
}

// The newest view of the place of a stream: of its name, or for a page with no name the newest descendant of its view (store.mjs).
// The last commit, and the newest view of a place at a commit. A stream keeps the commit that its place and its newest
// view come from (seq). The server reads that commit first, and then reads the name at that commit: a commit of another
// session between two reads then stays after seq, and the next notify applies it.
const lastSeq = () => reader().logSince(Infinity).seq
// It gives a head: { head: 'view', newest } or { head: 'dropped' }, when the name has no view at the commit. A view
// with no name always has a newest descendant: the view itself, when it has no child.
function newestAt(at, seq) {
  if (at.form === 'view') return { head: 'view', newest: reader().newestDescendant(at.view) }
  const w = viewOfName(at.graph, at.name, { version: seq })
  return w.tag === 'none' ? { head: 'dropped' } : { head: 'view', newest: w.value }
}
const isNewest = (at, head) => head.head === 'view' && head.newest === at.view
const sameHead = (a, b) => a.head === b.head && (a.head === 'dropped' || a.newest === b.newest)
// The one event of a place: { kind: 'at' } with the fields of the place and of the head in the same record. The SSE id gives
// the place after the event, and whether it was the newest view: the browser sends it again in Last-Event-ID when the
// stream opens again, and the place of the page comes from it (openPlace). An id is a string, so a place with no name
// has an empty name there.
// head and seq: the reads that placed the stream (notify, openPlace, go), see newestAt.
// The SSE id ends with seq, so that a stream that opens again gets the place that an open stream has (openPlace).
function sendAt(st, at, head, seq) {
  st.at = at
  st.head = head
  st.seq = seq
  const eid = `${at.form === 'view' ? '' : at.name}/${at.view}/${isNewest(at, head) ? 1 : 0}/${seq}`
  st.res.write(`id: ${eid}\ndata: ${JSON.stringify({ kind: 'at', ...at, ...head })}\n\n`)
}
// Each place that has an open stream, for view.pages and behind: the fields of the place and of its head, and pages.
// placeOut in ops.mjs reads such a row.
function placesOf(graph) {
  const rows = new Map()
  for (const st of streamsOf(graph)) {
    const k = pathOf(st.at)
    const row = rows.get(k) ?? { ...st.at, ...st.head, pages: 0 }
    row.pages++
    rows.set(k, row)
  }
  return [...rows.values()]
}

// The commits after the last one sent, of this session or of another one, can move a name of their graphs, or make a view
// of them. The reader connection sees the commits of every other connection in PRAGMA data_version, also those of this
// session: it is checked each second while a page is open, and after each run. The move of a stream is SrvMove of
// NavPage.tla, and of NavParent.tla for a stream with no name. Every other stream of the graph also gets the new newest
// view, so that its hint is right.
let watcher = null, sentSeq = null
// The view of a stream of a name after the moves of the name since the commit st.seq, one move at a time (nameMoves).
// A write makes a child of the view of its path, so the streams of the name at that view go to the child: for a write
// on the name that is the newest view, and for a write on the name at an older view ('/g/G/main/:12') it is that
// older view. Then a stream at the newest view stays, because the new view was not made from its view. A name that
// moved in another way (view.name) takes the streams at the newest view. A stream that opens again uses the same
// moves (openPlace), so it gets the place that an open stream has.
// Known limit: a task that writes on a view with no name and gives its new view a name is a write from that view.
// at: a place of a name at a view. wasNewest: whether that view was the newest view of the name at the commit seq. After a
// drop the name has no newest view, so no view is the newest one until the next move.
function placeAfter(at, wasNewest, seq, upto) {
  let view = at.view, newest = wasNewest
  for (const m of reader().nameMoves(at.graph, at.name, seq, upto)) {
    if (m.kind === 'drop') { newest = false; continue }
    if (m.kind === 'from' ? view === m.from : newest) view = m.view
    newest = view === m.view
  }
  return view
}
function notify() {
  if (sentSeq == null || !streams.size) return
  const log = reader().logSince(sentSeq), graphs = new Set()
  for (const row of log.rows) for (const g of [...row.scopes, ...row.views]) if (!g.startsWith('hom:')) graphs.add(g)
  for (const g of graphs) for (const st of streamsOf(g)) {
    const { at } = st, head = newestAt(at, log.seq), was = isNewest(at, st.head)
    // A stream with no name at its newest view goes to the newest descendant of its view.
    const view = at.form === 'view' ? (was ? head.newest : at.view) : placeAfter(at, was, st.seq, log.seq)
    if (sameHead(head, st.head) && view === at.view) { st.seq = log.seq; continue }
    sendAt(st, { ...at, view }, head, log.seq)
    if (view !== at.view) settle(st)
  }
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
// 8 letters and digits (about 47.6 bits), as in wingman: the URL stays short enough to type on a phone. Letters and
// digits only, because a Markdown renderer that follows GFM leaves a trailing `_` out of an autolink. Bytes from 248 up
// are drawn again, so that each of the 62 characters has the same chance.
const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
function newToken() {
  let t = ''
  while (t.length < 8) for (const b of crypto.randomBytes(8)) if (b < 248 && t.length < 8) t += TOKEN_CHARS[b % 62]
  return t
}
function authorized(url) {
  const t = Buffer.from(url.searchParams.get('t') || ''), want = Buffer.from(running.token)
  return t.length === want.length && crypto.timingSafeEqual(t, want)
}

// No X-Frame-Options: a later wingman page can show this page in an iframe.
// no-referrer: the URL holds the token, and a later script or link must not send it to another site.
const HEADERS = { 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }

// The body of a POST is a trust boundary: the page sends it, and the browser can be any program that has the token.
// The server reads the body of each POST to its end before it sends any answer, also a 403 or a 404. The daemon is the
// client here: when an answer goes out while the daemon still sends the body, the write of the daemon fails, and the
// page gets a 404 with no text in place of the answer. So no code path answers a POST before readBody() is done.
// readBody() keeps the first `keep` bytes and drops the rest. It stops at dropMax() bytes, so that a body with no end
// does not hold the session: the answer then closes the connection, and the page can get that 404 (a known limit).
const dropMax = () => ANSWER_MAX + (8 << 20)  // the largest body that a route takes, and 8 MiB
const NO_BODY = { kind: 'whole', keep: 0, size: 0, bytes: Buffer.alloc(0) }
/** @returns {Promise<{ kind: 'whole', keep: number, size: number, bytes: Buffer } | { kind: 'cut' }>} cut: over dropMax(), or the client left */
function readBody(req, keep) {
  return new Promise(resolve => {
    let size = 0
    const chunks = []
    const done = body => { req.off('data', data); resolve(body) }
    const data = c => {
      size += c.length
      if (size <= keep) chunks.push(c)
      else chunks.length = 0
      if (size > dropMax()) { req.pause(); done({ kind: 'cut' }) }
    }
    req.on('data', data).once('end', () => done({ kind: 'whole', keep, size, bytes: Buffer.concat(chunks) })).once('close', () => done({ kind: 'cut' }))
  })
}
// ok: a JSON object. bad: anything else (the caller answers 400). too-large: more than max bytes (413).
function readJson(body, max) {
  if (body.kind !== 'whole' || body.size > max || body.keep < max) return { kind: 'too-large' }
  try {
    const value = JSON.parse(body.bytes.toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? { kind: 'ok', value } : { kind: 'bad' }
  } catch { return { kind: 'bad' } }
}
// The answer for a body that is not ok.
function refuseBody(res, j) {
  if (j.kind === 'too-large') { res.writeHead(413, HEADERS).end('the body is too large'); return }
  res.writeHead(400, HEADERS).end('the body must be a JSON object')
}
// Last-Event-ID: "<name>/<view>/<1 if it was the newest view>/<seq>", from sendAt. The browser sends it back, so it is input from
// outside: anything else is ignored, and the stream opens at its URL. The graph comes from the view, not from the URL of the
// stream: the browser opens the stream again at the URL that it first had, and a cam.go can have sent the page to another
// graph since then (the spike model of 0.9, LeiAnyGraph). The token gives every graph of the session, so this gives no access
// that a typed URL does not give.
const LEI = /^([A-Za-z0-9_-]{0,64})\/([1-9][0-9]{0,15})\/([01])\/([0-9]{1,15})$/
// It gives [place, head] at the commit seq. For a page with no name, the newest descendant has no commit to read it at,
// so head is the one read that placed the page: a second read could see a child that a commit made between the two,
// and the stream would then keep an old view with a new newest view, and follow no more.
// header: the text of Last-Event-ID, or undefined when the request has none (the encoding of node:http).
function openPlace(place, header, seq) {
  const withHead = at => [at, newestAt(at, seq)]
  const m = LEI.exec(header ?? '')
  if (!m || m[1] === 'v') return withHead(place)
  const [, name, viewText, flag, seqText] = m, view = Number(viewText), wasNewest = flag === '1'
  const graph = graphOfView(view)
  if (graph.tag === 'none') return withHead(place)
  // A page of a name gets the place that an open stream has: the moves of notify since the seq of its last event.
  if (name !== '') {
    const at = { form: 'nameAt', graph: graph.value, name, view }
    return withHead({ ...at, view: placeAfter(at, wasNewest, Number(seqText), seq) })
  }
  const at = { form: 'view', graph: graph.value, view }
  if (!wasNewest) return withHead(at)
  // A page with no name that was at its newest view goes to the newest view now: a reconnect replays no move (NavParent.tla, LeiAt).
  const head = newestAt(at, seq)
  return [{ ...at, view: head.newest }, head]
}
// The bytes of a POST body that each route takes. A request with no token, and an answer that no request waits for,
// keep nothing in memory.
const keepOf = url => !running || !authorized(url) ? 0
  : url.pathname.endsWith('/viewport') ? 1024
    : url.pathname.endsWith('/selection') ? SELECTION_BYTES + 1024
      : url.pathname.endsWith('/answer') && asked ? ANSWER_MAX : 0
async function handle(req, res) {
  const url = new URL(req.url, 'http://x')
  const body = req.method === 'POST' ? await readBody(req, keepOf(url)) : NO_BODY
  // After a cut, the client can still send: the connection must not take another request.
  if (body.kind === 'cut') res.setHeader('Connection', 'close')
  if (!running) { res.writeHead(404).end(); return }
  if (!authorized(url)) { res.writeHead(403).end('forbidden'); return }
  // /g/<graph>/<name>/:<id>, /g/<graph>/:<id>, the bare name /g/<graph>/<name> (302 to its newest view), and
  // /g/<graph>/v/<id>, the form before 0.8 (301). A name cannot have a colon, so ":12" is never a name; an encoded
  // colon (%3A) is a 404 (a known limit).
  const m = /^\/g\/([^/]+)\/(?:v\/([1-9][0-9]{0,15})|(?:([^/:]+)\/)?:([1-9][0-9]{0,15})|([^/:]+))(\/data|\/events|\/viewport|\/answer|\/selection|\/node|\/edge)?$/.exec(url.pathname)
  // A group of the pattern that did not match is undefined (the encoding of a RegExp): the route reads which groups matched.
  const badName = n => n !== undefined && (!GRAPH_ID.test(n) || n === 'v')
  if (!m || !GRAPH_ID.test(m[1]) || badName(m[3]) || badName(m[5])) { res.writeHead(404).end(); return }
  const [, graph, oldText, pageName, viewText = oldText, bare, sub = ''] = m, route = `${req.method} ${sub}`
  // The daemon strips /<session id> from the path, so a location has it again.
  const at = seg => `/${running.id}/g/${graph}/${seg}${url.search}`
  if (bare !== undefined) {
    if (route !== 'GET ') { res.writeHead(404, HEADERS).end(''); return }
    const w = viewOfName(graph, bare)
    if (w.tag === 'none') { res.writeHead(404, HEADERS).end(`no view named ${bare} in graph ${graph}`); return }
    res.writeHead(302, { ...HEADERS, Location: at(`${bare}/:${w.value}`) }).end()
    return
  }
  const view = Number(viewText), owner = graphOfView(view)
  if (owner.tag === 'none' || owner.value !== graph) { res.writeHead(404, HEADERS).end(`no view ${view} of graph ${graph}`); return }
  if (oldText !== undefined) { res.writeHead(301, { ...HEADERS, Location: at(`:${view}${sub}`) }).end(); return }
  const place = pageName === undefined ? { form: 'view', graph, view } : { form: 'nameAt', graph, name: pageName, view }
  if (route === 'GET ') {
    const page = fs.readFileSync(path.join(HERE, 'page.html'), 'utf8').replaceAll('{{GRAPH}}', () => escapeHtml(graph))
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...HEADERS }).end(page)
  } else if (route === 'GET /data') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...HEADERS }).end(JSON.stringify(reader().drawView(view)))
  } else if (route === 'GET /events') {
    // The id of the web session is input from outside. A stream with none is a web session of its own.
    const session = url.searchParams.get('s') ?? crypto.randomUUID()
    if (!isWebSession(session)) { res.writeHead(400, HEADERS).end(`s ${WEB_SESSION_WANT}`); return }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', ...HEADERS })
    // The watcher starts before the stream reads its commit: a commit between the two is then after the commit of the
    // watcher too, and the next notify looks at its graph.
    watchCommits()
    const seq = lastSeq(), [opened, head] = openPlace(place, req.headers['last-event-id'], seq)
    const st = { at: opened, head, seq, page: 'open', res, vp: none, vpAt: 0, session, ping: setInterval(() => res.write(': ping\n\n'), 15000) }
    stayFor(session)
    streams.add(st)
    sendAt(st, opened, head, seq)
    settle(st)
    req.on('close', () => { clearInterval(st.ping); streams.delete(st); keep(st, valueOf(st.session, st.at.graph)); dropLater(session); if (asked?.sts.delete(st) && !asked.sts.size) asked.end({ kind: 'closed' }) })
  } else if (route === 'POST /viewport') {
    const j = readJson(body, 1024)
    if (j.kind !== 'ok') { refuseBody(res, j); return }
    const b = j.value
    const bad = ['x', 'y', 'zoom', 'width', 'height'].find(k => typeof b?.[k] !== 'number' || !Number.isFinite(b[k]))
    if (bad) { res.writeHead(400, HEADERS).end(`the field ${bad} of the viewport must be a finite number`); return }
    if (!isWebSession(b.session)) { res.writeHead(400, HEADERS).end(`session ${WEB_SESSION_WANT}`); return }
    const here = pagesOf(place, b.session)
    if (!here.length) { res.writeHead(409, HEADERS).end('this web session has no open page at this place'); return }
    const vp = some({ x: b.x, y: b.y, zoom: b.zoom, width: b.width, height: b.height }), n = ++vpSeq
    for (const st of here) { st.vp = vp; st.vpAt = n }
    res.writeHead(204, HEADERS).end()
  } else if (route === 'POST /selection') {
    const j = readJson(body, SELECTION_BYTES + 1024)
    if (j.kind !== 'ok') { refuseBody(res, j); return }
    const sel = parseSelection(j.value)
    if (sel.kind !== 'ok') { res.writeHead(400, HEADERS).end(sel.error); return }
    const { session } = j.value
    if (!isWebSession(session)) { res.writeHead(400, HEADERS).end(`session ${WEB_SESSION_WANT}`); return }
    // R2. The view is of the graph of the URL, so a stream at the view shows that graph.
    const st = [...streams].find(o => o.session === session && o.at.view === view)
    if (!st) { res.writeHead(409, HEADERS).end('this web session has no open page at this view'); return }
    setSelection(st, sel.value)
    res.writeHead(204, HEADERS).end()
  } else if (route === 'GET /node' || route === 'GET /edge') {
    const id = url.searchParams.get('id') ?? ''
    // A length that the store refuses is an id that no view has.
    const detail = id && id.length <= 1024 ? detailOf(view, route === 'GET /node' ? 'node' : 'edge', id) : { kind: 'missing' }
    if (detail.kind === 'missing') { res.writeHead(404, HEADERS).end('the view does not have this item'); return }
    res.writeHead(200, { 'Content-Type': 'application/json', ...HEADERS }).end(JSON.stringify(detail))
  } else if (route === 'POST /answer') {
    // Only the request that waits takes an answer (Ask.tla, Match): a late answer, or one with another id, is dropped.
    // With no request when the body came, the body was not kept (keepOf).
    const late = () => res.writeHead(409, HEADERS).end('no request waits for this answer')
    if (!asked || body.kind === 'whole' && body.keep < ANSWER_MAX) { late(); return }
    const j = readJson(body, ANSWER_MAX)
    if (j.kind !== 'ok') { refuseBody(res, j); return }
    if (!asked || j.value.id !== asked.id) { late(); return }
    const shot = parseShot(j.value, asked)
    if (shot.kind === 'error') { res.writeHead(400, HEADERS).end(shot.error); return }
    asked.end(shot)
    res.writeHead(204, HEADERS).end()
  } else res.writeHead(404).end()
}
let vpSeq = 0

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
  const r = running = { id, token: newToken(), app, sock, ctl: null, version, cfg, also }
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
  for (const st of streams) { clearInterval(st.ping); st.res.end() }
  streams.clear()
  asked?.end({ kind: 'closed' })
  if (!running) return
  const r = running
  // The pictures of cam.snapshot and cam.render are files of the session. A process that ends with no stop leaves them (a known limit).
  fs.rmSync(path.join(DATA, 'snapshots', r.id), { recursive: true, force: true })
  running = null
  r.ctl?.destroy()  // the daemon removes the route at once, before the app closes
  r.app.closeAllConnections()
  await new Promise(resolve => r.app.close(resolve))
  fs.rmSync(r.sock, { force: true })
}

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
    where = `:${id}`; about = `view ${id} of graph ${graph}`
  } else {
    name ??= 'main'
    where = name; about = `graph ${graph}, view name ${name} (the page follows the name)`
    if (viewOfName(graph, name).tag === 'none') about += `. No view has this name yet: the URL answers 404 until the agent runs view.show, view.add or view.name on the name`
  }
  // start() sets running before the daemon answers, so a call in that window must wait for the start too.
  let notes = []
  if (starting || !running) notes = await (starting ??= start(on).finally(() => { starting = null }))
  if (on) notes = [...notes, ...await serveMore(running, on)]
  const r = running, addr = r.also || r.cfg.host
  if (addr !== r.cfg.host && !r.x509.checkIP(addr)) notes.push(`The server certificate does not cover ${addr}: the browser will warn.`)
  return [`The page of ${about}: ${urlOf(r, graph, where)}`, 'The URL holds the token of this session: show it only to the user.', ...notes].join('\n')
}

// The place of a cam op (the record that parsePlace in ops.mjs gives for its path) selects streams: /g/G/main (each stream of main, at any view), /g/G/main/:12
// (the streams of main at 12) or /g/G/:12 (the streams at 12 with no name). The code is not a trust boundary, but a view id that is
// not a view of the graph (of another graph, or of none) must be said. A name with no stream selects none.
function ownView(graph, id) {
  const owner = graphOfView(id)
  if (owner.tag === 'none' || owner.value !== graph) throw new Error(`view ${id} is not a view of graph ${graph}`)
  return id
}
// Whether a stream, or the record of a web session that is away, is at the place p. The caller gives the records of the graph of p.
const isAt = p => ({ at }) => {
  switch (p.form) {
    case 'name': return at.form === 'nameAt' && at.name === p.name
    case 'nameAt': return at.form === 'nameAt' && at.name === p.name && at.view === p.view
    case 'view': return at.form === 'view' && at.view === p.view
    default: throw new Error(`not the form of a place: ${JSON.stringify(p.form)}`)
  }
}
const selected = p => {
  if (p.form !== 'name') ownView(p.graph, p.view)
  return streamsOf(p.graph).filter(isAt(p))
}
// The selection also has the web sessions that are away. The camera ops have open pages only.
const tabsAt = p => [...selected(p), ...awayOf(p.graph).filter(isAt(p))]
// The camera and the selection belong to a web session. An op for one page names the web session: the server does not
// choose a page. A copied tab has the web session of the first tab, so a web session can have two streams at one place.
const isOf = session => st => st.session === session
const pagesOf = (p, session) => selected(p).filter(isOf(session))

// The time of a fly when the code gives none. Each fly event has its time, so the page has no default of its own.
const FLY_MS = 700
// With {node}, the page looks up the node in its own view, which can be behind.
function fly(p, target) {
  // The keys of the target are its case in the eDSL (ops.mjs, flyTo): a key that the code did not give is undefined. The
  // event gives the case a tag: { to: 'box', box }, { to: 'node', node, zoom } or { to: 'point', x, y, zoom }.
  const { session, node, x, y, zoom, ms = FLY_MS, box } = target, hit = pagesOf(p, session)
  let to
  if (box !== undefined) to = { to: 'box', box }
  else {
    if (node !== undefined ? typeof node !== 'string' : !Number.isFinite(x) || !Number.isFinite(y)) throw new Error('cam.fly needs {node}, {x, y} or {box}')
    // The page interpolates the zoom on a log scale: 0 or less leaves it with no view.
    if (!(Number.isFinite(zoom) && zoom > 0)) throw new Error('cam.fly: zoom must be a number above 0')
    to = node !== undefined ? { to: 'node', node, zoom } : { to: 'point', x, y, zoom }
  }
  // ms: the time of the fly on the page (the shape refuses a number below 0). The page plays the flies one after another.
  const event = { kind: 'fly', ...to, ms }
  for (const st of hit) st.res.write(`data: ${JSON.stringify(event)}\n\n`)
  return { pages: hit.length }
}

function viewport(p, { session }) {
  const best = pagesOf(p, session).filter(st => st.vp.tag === 'some').sort((a, b) => b.vpAt - a.vpAt)[0]
  return best ? best.vp : none
}

const rowOf = st => ({ session: st.session, view: st.at.view, page: st.page, ...shown(st) })
const selection = p => tabsAt(p).map(rowOf)
// R6.
function select(p, { session, items }) {
  const hit = tabsAt(p).filter(isOf(session))
  for (const st of hit) setSelection(st, items)
  return hit.map(rowOf)
}

// The most edges of a node that the details give. The panel says how many are over this limit.
const DETAIL_EDGES = 200
const titleOf = (look, id) => new Map(look).get('title') ?? id
const labelOf = l => l == null ? none : some(l)
function detailOf(view, kind, id) {
  if (kind === 'edge') {
    const e = reader().edgeAt(view, id)
    if (!e) return { kind: 'missing' }
    const ends = [{ id: e.src, title: titleOf(e.srcLook, e.src) }, { id: e.tgt, title: titleOf(e.tgtLook, e.tgt) }]
    return { kind: 'edge', id: e.id, title: titleOf(e.look, e.label ?? e.id), label: labelOf(e.label), props: e.props, direction: { kind: e.sort }, ends }
  }
  const n = reader().nodeAt(view, id)
  if (!n) return { kind: 'missing' }
  const inView = n.edges.filter(e => e.inView)
  const edges = inView.slice(0, DETAIL_EDGES).map(e => {
    const far = e.src === id ? e.tgt : e.src
    return { id: e.id, label: labelOf(e.label), direction: { kind: e.sort === 'undirected' ? 'undirected' : e.src === id ? 'out' : 'in' }, other: { id: far, title: titleOf(e.farLook, far) } }
  })
  return { kind: 'node', id: n.id, title: titleOf(n.look, n.id), labels: n.labels, props: n.props, edges, more: inView.length - edges.length, outside: n.edges.length - inView.length }
}

// --- cam.snapshot and cam.render: one page draws a picture, and posts it (#193, #230). The model is tools/quiver/tla/Ask.tla.
// asked: the request that waits, or null. It is { id, sts, end } and what the page draws:
//   { shot: 'screen', scale, max }: what the page shows (snapshot);
//   { shot: 'render', px, area: 'whole' } or { shot: 'render', px, area: 'box', box }: a drawing for a camera of its own (render).
// A session runs one op at a time, so one request waits at most.
// sts: the streams that got the request and are open, each with the view that its request names. Each request ends one
// time: with the first answer of a page, at its time limit, or when the last of its streams closes.
let asked = null, shots = 0
const ASK_MS = 5000
// The scale of a snapshot when the code gives none: on a real graph in a window of 1920 by 1080 px, the selection, the
// groups and the colors still show at it (the spike of #230).
const SHOT_SCALE = 0.25
// The longer side of a picture in px (a request for a screen gives SHOT_MAX to the page, as max). ANSWER_MAX: the body of
// an answer, a PNG in base64 in JSON. It holds the largest picture: SHOT_MAX px square with no two equal pixels is
// about 16 MiB as a PNG, and 4 / 3 of that in base64. A view of 5,000 nodes and 10,000 edges at 2000 by 1500 px was
// 4,845,627 bytes as a PNG (the field test of #193).
const SHOT_PX = 600, SHOT_MIN = 16, SHOT_MAX = 2000, ANSWER_MAX = 24 << 20
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_END = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
const SHOT_BOX = 'box must be {x0, y0, x1, y1} with x0 < x1 and y0 < y1'
const hasArea = b => isBox(b) && b.x0 < b.x1 && b.y0 < b.y1
const boxOf = b => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 })
// The page computes the same size (page.html, renderShot): parseShot refuses a picture of another size.
const shotSize = (b, px) => { const bw = b.x1 - b.x0, bh = b.y1 - b.y0, zoom = px / Math.max(bw, bh); return { zoom, w: Math.max(1, Math.round(bw * zoom)), h: Math.max(1, Math.round(bh * zoom)) } }
// The answer of the page is input from outside: this gives the record of a picture, or the reason why it is not one. The
// zoom of a render comes from the request, and its box too when the request has one: the box of a whole view comes from
// the page. For a screen, only the page knows its window: the PNG must have the size of the box at the zoom, and the scale
// must be above 0 and at most the scale of the request. The scale is not compared with the size of the PNG. The PNG is
// not decoded: the page is the browser of the user, behind the token, and the file goes only to the agent of that user.
function parseShot(b, asks) {
  const bad = error => ({ kind: 'error', error })
  const side = n => n >= 1 && n <= SHOT_MAX
  const view = [...asks.sts.values()].find(v => v === b.view)
  if (view === undefined) return bad('the field view must be the view of the request')
  if (b.kind !== 'ok') return bad('the field kind is not an answer to this request')
  if (typeof b.png !== 'string') return bad('the field png must be a string')
  const png = Buffer.from(b.png, 'base64')
  // A PNG file starts with its signature and the IHDR chunk, and ends with the IEND chunk: the size of the picture
  // comes from IHDR, not from the page.
  if (png.length < 24 + PNG_END.length || !png.subarray(0, 8).equals(PNG_MAGIC) || png.toString('latin1', 12, 16) !== 'IHDR' || !png.subarray(-PNG_END.length).equals(PNG_END)) return bad('the field png must be a PNG file in base64')
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  if (!hasArea(b.box)) return bad(`the field ${SHOT_BOX}`)
  let size
  switch (asks.shot) {
    case 'render': {
      const box = asks.area === 'box' ? asks.box : boxOf(b.box), { zoom, w, h } = shotSize(box, asks.px)
      if (!side(width) || !side(height) || width !== w || height !== h) return bad(`the picture must be ${w} by ${h} px`)
      size = { box, zoom }
      break
    }
    case 'screen': {
      const box = boxOf(b.box), { scale, zoom } = b
      if (!(Number.isFinite(scale) && scale > 0 && scale <= asks.scale)) return bad('the field scale must be a number above 0, and at most the scale of the request')
      if (!(Number.isFinite(zoom) && zoom > 0)) return bad('the field zoom must be a number above 0')
      // The page rounds each side of its window, and the corners of the box have the rounding of a number.
      const near = (n, world) => Math.abs(n - Math.max(1, world * zoom)) < 1
      if (!side(width) || !side(height) || !near(width, box.x1 - box.x0) || !near(height, box.y1 - box.y0)) return bad(`the picture must have the size of its box at its zoom, and at most ${SHOT_MAX} px on a side`)
      size = { box, zoom, scale }
      break
    }
    default: throw new Error(`a request for an unknown picture: ${JSON.stringify(asks.shot)}`)
  }
  if (!Number.isInteger(b.marks) || b.marks < 0) return bad('the field marks must be an integer from 0')
  if (!['drawn', 'tooMany', 'tooLarge'].includes(b.names?.kind)) return bad('the field names must be {kind: "drawn"}, {kind: "tooMany"} or {kind: "tooLarge"}')
  return { kind: 'ok', png, width, height, ...size, view, names: { kind: b.names.kind }, marks: b.marks }
}
// Asks the pages of sts (stream -> the view that its request names) for a picture, and gives the first answer, with the
// PNG as a file. what: what the page draws (see asked). until: the deadline of the run. The file
// stays until the session stops (stop).
async function ask(graph, sts, what, until) {
  const id = crypto.randomBytes(8).toString('hex')
  const got = await new Promise(resolve => {
    const timer = setTimeout(() => asked.end({ kind: 'timeout' }), Math.max(0, Math.min(ASK_MS, until - Date.now())))
    asked = { id, ...what, sts, end: r => { clearTimeout(timer); asked = null; resolve(r) } }
    for (const [st, view] of sts) st.res.write(`data: ${JSON.stringify({ kind: 'snapshot', id, view, ...what })}\n\n`)
  })
  if (got.kind !== 'ok') return got
  const { kind, png, ...rest } = got
  const dir = path.join(DATA, 'snapshots', running.id), file = path.join(dir, `${graph}-${++shots}.png`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, png, { mode: 0o600 })
  return { kind, path: file, ...rest }
}
// The page of one web session, as it shows its view: each stream of the web session at the place gets the request, for
// the view that it is at, so a page that is behind answers too.
async function snapshot(p, { session, scale = SHOT_SCALE }, until = Infinity) {
  if (!(Number.isFinite(scale) && scale > 0 && scale <= 1)) throw new Error('cam.snapshot: scale must be a number above 0 and at most 1')
  const hit = pagesOf(p, session)
  if (!hit.length) return { kind: 'noPage', session }
  const got = await ask(p.graph, new Map(hit.map(st => [st, st.at.view])), { shot: 'screen', scale, max: SHOT_MAX }, until)
  return { session, ...got }
}
// A picture of one view: the view of the place, or the newest view of its name. A view does not change, so each page
// that shows it draws the same picture of a box. Each page of the place that is at that view gets the request, and the
// first answer is the picture: a page in the background can answer late or not at all, and a page that is behind is
// not asked.
async function render(p, { px = SHOT_PX, box } = {}, until = Infinity) {
  if (!(Number.isInteger(px) && px >= SHOT_MIN && px <= SHOT_MAX)) throw new Error(`cam.render: px must be an integer from ${SHOT_MIN} to ${SHOT_MAX}`)
  if (box !== undefined && !(hasArea(box) && Number.isFinite(shotSize(box, px).zoom))) throw new Error(`cam.render: ${SHOT_BOX}`)
  // Each commit of the run sent its at before this request (committed: notify), so a page that follows the name is at
  // the newest view here, and it answers when it has drawn it (page.html, answer).
  // A name with no view has no page.
  const w = p.form === 'name' ? viewOfName(p.graph, p.name) : some(p.view)
  const hit = w.tag === 'some' ? selected(p).filter(st => st.at.view === w.value) : []
  if (!hit.length) return { kind: 'noPage' }
  return ask(p.graph, new Map(hit.map(st => [st, st.at.view])), { shot: 'render', px, ...box === undefined ? { area: 'whole' } : { area: 'box', box } }, until)
}

// to: a place (/g/H/main is its newest view), in the graph of from or in another graph. The server sets the place of each
// stream, its graph too, when it sends the event, and does not wait for the page (NavPage.tla, SrvGo). A move of a name then
// reaches the stream by the graph that it holds, not by the graph of its URL (the spike model of 0.9, NotifyByStream). A stream
// that is down is not counted. The camera stays: a page fits a view only at its first draw, and when it shows no node.
function go(from, to, { session }) {
  const hit = pagesOf(from, session), seq = lastSeq()
  let at = to
  if (to.form === 'name') {
    const w = viewOfName(to.graph, to.name, { version: seq })
    if (w.tag === 'none') throw new Error(`no view named ${to.name} in graph ${to.graph}`)
    at = { form: 'nameAt', graph: to.graph, name: to.name, view: w.value }
  } else ownView(to.graph, to.view)
  const head = newestAt(at, seq)
  for (const st of hit) {
    sendAt(st, at, head, seq)
    settle(st)
  }
  return { pages: hit.length }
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
  const used = new Set()
  const ops = makeOps(s, { fly, pages: placesOf, viewport, go, snapshot, render, selection, select }, { until: Date.now() + RUN_MS, warn: w => warnings.push(w), used: g => used.add(g), committed: notify })
  const abort = () => { const names = []; while (s.openTasks()) { names.push(`task ${s.openTasks()}`); s.rollback() } return names }
  const since = s.lastCommit()
  // runCode can throw after the run: QuickJS aborted at dispose when the code changed a built-in prototype.
  let ran
  try { ran = await runCode(js ?? code, ops, abort, { totalMs: RUN_MS, wrapped: js !== undefined }) }
  catch (e) { ran = { error: `the sandbox failed: ${e.message}`, logs: [], rolledBack: abort() } }
  // A task that committed before the error stays: say so, or a run again writes it twice.
  notify()
  // An op that names no graph (g.undo()) still writes graphs: the scopes of the commits of this run count as used.
  for (const row of s.logSince(since).rows) if (row.owner === SESSION) for (const g of row.scopes) if (!g.startsWith('hom:')) used.add(g)
  // behind: the places of the graphs that the run used where a page is not at the newest view. The rows come from the
  // places that the server holds, so they need no state of their own. With no such page, the result has no behind key.
  const behind = [...used].flatMap(g => placesOf(g).filter(p => !isNewest(p, p)).map(p => ({ graph: g, ...placeOut(p) })))
  const late = behind.length ? { behind } : {}
  // selection gives the counts, not the ids: each run of a graph has this key while a page has a selection, and a
  // selection holds up to SELECTION_MAX ids. cam.selection gives the ids to the code that asks for them.
  const picked = [...used].flatMap(g => [...streamsOf(g), ...awayOf(g)].map(st => ({ path: pathOf(st.at), ...rowOf(st) })).filter(hasItems))
    .map(r => ({ ...r, nodes: r.nodes.length, edges: r.edges.length }))
  const chosen = picked.length ? { selection: picked } : {}
  const out = 'error' in ran ? { ...failed(ran.error, s.commitsSince(since), ran.rolledBack, ran.logs, warnings), ...late, ...chosen } : { ...warned(warnings), ...late, result: ran.result, logs: ran.logs, ...chosen }
  let text = JSON.stringify(out, null, 1)
  if (text.length > RESULT_MAX) text = `${text.slice(0, RESULT_MAX)}\n... (cut at ${RESULT_MAX} characters: read less, with limit and offset)`
  return { text, error: 'error' in out }
}

// --- MCP

// The version of the package, so that the MCP server and the plugin cannot disagree.
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version
const mcp = new Server({ name: 'quiver', version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })

const TOOLS = [{
  name: 'run',
  description: RUN_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'The body of a generator function, as in: yield* task(\'add\', function* () { yield* g.addGraph(\'/g/G\') })' },
      lang: { type: 'string', enum: ['js', 'ts'], description: 'Optional. "ts": the code is TypeScript, and the host checks its types before the run. The default is "js".' },
    },
    required: ['code'],
  },
}, {
  name: 'reference',
  description: REFERENCE_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: { topic: { type: 'string', enum: NAMESPACES, description: `The namespace: ${NAMESPACE_LIST}.` } },
    required: ['topic'],
  },
}, {
  name: 'view',
  description: 'Give the URL of a page that shows a view of a graph: the view that a name points to (the page follows the name), or one view by its id (while the page is at the newest view, it follows the views that writes make from it). The first call starts the page server of this session.',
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
    if (req.params.name === 'reference') {
      const topic = TOPICS.get((req.params.arguments ?? {}).topic)
      return topic === undefined ? { ...text(`topic must be one of: ${NAMESPACES.join(', ')}`), isError: true } : text(topic)
    }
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
