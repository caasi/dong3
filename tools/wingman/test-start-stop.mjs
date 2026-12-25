#!/usr/bin/env node
// Checks the start and stop of wingman sessions and of the wingman daemon that holds the port:
// - idle until the start tool (an enabled plugin's MCP server runs in every session);
// - the start result and the qr tool give a QR code of the URL of the session, as text or as a PNG;
// - one URL per session, each gated by its own token, events only to their own session;
// - two sessions share one daemon; the daemon starts each backend once, and adopts a backend that runs;
// - a daemon killed with SIGKILL: the sessions start a new one and register again, so the URLs stay valid;
// - a session with a newer daemon replaces an older running daemon;
// - the daemon exits after the grace when the last session left, and stops the backends that run its commands.
// - the speaker check: the WAV and the ASR text go to it, a dropped utterance stays out of the session,
//   a failed check lets the utterance through, push-to-talk is marked;
// Fake ASR, TTS and speaker backends (small Node servers) stand in for the real ones.
// Usage: node tools/wingman/test-start-stop.mjs   (needs npm ci in plugins/wingman, bash and openssl)
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import zlib from 'node:zlib'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN = path.join(REPO, 'plugins/wingman')
// uqr comes from the plugin, as the server loads it: the test has no node_modules of its own.
const { renderUnicodeCompact, encode } = await import(createRequire(path.join(PLUGIN, 'package.json')).resolve('uqr'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-test-'))
const DATA = path.join(tmp, 'data'), TLS = path.join(DATA, 'tls')
execFileSync('bash', [path.join(PLUGIN, 'bin/wingman-tls'), TLS, '127.0.0.1'], { stdio: 'ignore' })
const CA = fs.readFileSync(path.join(TLS, 'ca.pem'))

const GRACE = 1500  // the grace of the daemon in this test (10 s by default)
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const [port, asrPort, ttsPort, speakerPort] = [await freePort(), await freePort(), await freePort(), await freePort()]
const listening = p => new Promise(resolve => {
  const c = net.connect(p, '127.0.0.1')
  c.on('connect', () => { c.destroy(); resolve(true) }).on('error', () => resolve(false))
})
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return
  assert.fail(`timed out: ${what}`)
}

// The fake backends: ASR answers every POST with "hello"; TTS records each /say and /audio, and holds /audio open.
// POST /mode?s=<id>&audio=die makes the next /audio of that session send a little, then break; audio=500 makes it fail.
// A third argument delays the listen (a model that loads). SIGTERM ends it after 1500 ms (a backend that takes time to stop).
const FAKE = path.join(tmp, 'fake.mjs')
fs.writeFileSync(FAKE, `
import http from 'node:http'
const [mode, port, delay = '0'] = process.argv.slice(2), said = [], audio = [], modes = {}, calls = [], streams = {}, glossaries = []
let cut = 0  // the /say answers with a body that does not end, whose connection the client closed
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  // The streaming contract (#169): a stream id that ends in eeee fails each /stream; one that ends in dddd loses a piece;
  // one that ends in cccc takes back its guess at the second piece (empty text); one that ends in ffff answers /stream with 204.
  if (mode === 'asr') { const chunks = []; req.on('data', c => chunks.push(c)).on('end', () => {
    const b = Buffer.concat(chunks), id = u.searchParams.get('id') || ''
    if (u.pathname === '/calls') { res.end(JSON.stringify(calls)); return }
    if (u.pathname === '/glossaries') { res.end(JSON.stringify(glossaries)); return }
    glossaries.push([u.pathname, req.headers['x-wingman-glossary'] ?? null])
    if (u.pathname !== '/') calls.push([u.pathname.slice(1), id, b.length])
    if (u.pathname === '/stream') { if (id.endsWith('eeee')) { res.writeHead(500).end(); return } if (id.endsWith('ffff')) { res.writeHead(204).end(); return } const s = streams[id] ??= { n: 0 }; s.n++; res.end(id.endsWith('cccc') && s.n === 2 ? '' : ' part' + s.n + ' '); return }
    if (u.pathname === '/finish') { const n = streams[id]?.n ?? 0; delete streams[id]; res.end(JSON.stringify({ text: ' streamed ', pieces: id.endsWith('dddd') ? n - 1 : n })); return }
    if (u.pathname === '/cancel') { delete streams[id]; res.writeHead(204).end(); return }
    b.toString() === 'FAIL' ? res.writeHead(500).end() : res.end(req.method === 'POST' ? 'hello' : '') }); return }
  if (u.pathname === '/say') { let b = ''; req.on('data', c => b += c).on('end', () => { if (b === 'SAY-500') { res.writeHead(500); const t = setInterval(() => res.write('x'), 100); res.on('close', () => { clearInterval(t); cut++ }); return } said.push({ s: u.searchParams.get('s'), text: b }); res.writeHead(204).end() }); return }
  if (u.pathname === '/log') { res.end(JSON.stringify({ said, audio, cut })); return }
  if (u.pathname === '/voices') { res.end(JSON.stringify({ voices: [{ name: 'fake', languages: ['English'] }] })); return }
  if (u.pathname === '/mode') { modes[u.searchParams.get('s')] = u.searchParams.get('audio'); res.writeHead(204).end(); return }
  if (u.pathname === '/audio') {
    const s = u.searchParams.get('s'), m = modes[s]; delete modes[s]
    audio.push(s)
    if (m === '500') { res.writeHead(500).end('TTS error text, not audio'); return }
    if (m === 'die') { res.writeHead(200); res.write('\\x01\\x00'); setTimeout(() => res.socket.destroy(), 300); return }
    res.writeHead(200); return
  }
  res.writeHead(404).end()
})
server.on('error', () => process.exit(1))
setTimeout(() => server.listen(Number(port), '127.0.0.1'), Number(delay))
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500))
`)
// The fake speaker backend runs in this process, with no command: the daemon does not start it.
// It drops 0.5 s of audio, fails on 0.25 s, answers {} on 0.125 s, never answers on 0.0625 s, and passes the rest.
// checked: each request.
const checked = []
http.createServer((req, res) => {
  let bytes = 0
  req.on('data', c => bytes += c.length).on('end', () => {
    const u = new URL(req.url, 'http://x')
    checked.push({ text: u.searchParams.get('text'), ptt: u.searchParams.get('ptt'), bytes, header: req.headers['x-wingman-speaker'] })
    if (bytes === 44 + 8000) { res.writeHead(500).end(); return }
    if (bytes === 44 + 4000) { res.end('{}'); return }
    if (bytes === 44 + 2000) return  // a stuck backend
    res.end(JSON.stringify(bytes === 44 + 16000 ? { accept: false, score: 0.12, state: 'checking' } : { accept: true, score: 0.8, state: 'checking' }))
  })
}).listen(speakerPort, '127.0.0.1').unref()
const backend = (mode, p, ...more) => [process.execPath, FAKE, mode, String(p), ...more]
const asrCmd = backend('asr', asrPort, '1500'), ttsCmd = backend('tts', ttsPort)
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  host: '127.0.0.1', port, language: 'English',
  tls: { cert: path.join(TLS, 'server.pem'), key: path.join(TLS, 'server-key.pem'), ca: path.join(TLS, 'ca.pem') },
  asr: { url: `http://127.0.0.1:${asrPort}/`, command: asrCmd, stream: {} },
  tts: { url: `http://127.0.0.1:${ttsPort}`, command: ttsCmd },
  speaker: { url: `http://127.0.0.1:${speakerPort}/` },
}))

// HTTPS client that trusts only the test CA.
function request(url, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, ca: CA }, res => {
      let data = ''
      res.on('data', c => data += c).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject).end(body)
  })
}
const status = url => request(url).then(r => r.status, () => 0)
// Raw bytes over TLS, for requests that a normal client refuses to send. Resolves with the status line,
// or '' when cut: it sends the text, then drops the connection.
function raw(text, { cut = false } = {}) {
  return new Promise(resolve => {
    let data = ''
    const s = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
      s.write(text)
      if (cut) setTimeout(() => { s.destroy(); resolve('') }, 300)
    })
    s.on('data', d => data += d).on('close', () => resolve(data.split('\r\n')[0])).on('error', () => {})
  })
}
// A stream that the test watches: `closed` turns true when it ends or breaks.
function stream(url) {
  const st = { closed: false, status: 0 }
  st.req = https.get(url, { ca: CA }, res => { st.status = res.statusCode; res.resume().on('close', () => st.closed = true) })
  st.req.on('error', () => st.closed = true)
  return st
}
function sse(url) {
  // complete events only: the part after the last blank line can still be arriving
  // data(): the history and live events; a page also gets the session title at connect and on each change: titles(),
  // and the ready state of the backends: readies()
  const all = () => ev.text.split('\n\n').slice(0, -1).filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
  const ev = { text: '', data: () => all().filter(e => e.kind !== 'title' && e.kind !== 'ready'), readies: () => all().filter(e => e.kind === 'ready'), titles: () => all().filter(e => e.kind === 'title').map(e => e.title) }
  ev.req = https.get(url, { ca: CA }, res => res.on('data', c => ev.text += c))
  ev.req.on('error', () => {})
  return ev
}

// A minimal MCP client over stdio.
// title: the session title in a fake transcript. The test's own Claude Code session and tmux pane must not leak in.
// more: environment variables for this session, and for a daemon that it starts.
function session(cwd, server = path.join(PLUGIN, 'server/voice.mjs'), title, more = {}) {
  fs.mkdirSync(cwd, { recursive: true })
  const env = { ...process.env, WINGMAN_DATA: DATA, WINGMAN_GRACE_MS: String(GRACE), WINGMAN_BACKOFF_MS: '200', WINGMAN_RELINK_MS: '4000', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), ...more }
  delete env.CLAUDE_CODE_SESSION_ID; delete env.TMUX_PANE; delete env.TMUX
  if (title) {
    env.CLAUDE_CODE_SESSION_ID = `sid-${path.basename(cwd)}`
    const dir = path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'p')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${env.CLAUDE_CODE_SESSION_ID}.jsonl`), JSON.stringify({ type: 'custom-title', customTitle: title }) + '\n')
  }
  const child = spawn(process.execPath, [server], { cwd, stdio: ['pipe', 'pipe', 'inherit'], env })
  let buf = '', id = 0
  const waiting = new Map(), channel = []  // channel: the params of each notifications/claude/channel
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
      if (msg.method === 'notifications/claude/channel') channel.push(msg.params)
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id)
    }
  })
  const rpc = (method, params = {}) => new Promise(resolve => {
    waiting.set(++id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return {
    child, channel,
    async init() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    },
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
  }
}
const SESSIONS = path.join(DATA, 'sessions')
const sessionFiles = () => { try { return fs.readdirSync(SESSIONS) } catch { return [] } }
const sockets = () => sessionFiles().filter(f => f.endsWith('.sock'))
const procs = () => execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n')
  .map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), args: m[2].trim() }))
const daemons = () => procs().filter(p => p.args.startsWith(`${process.execPath} ${path.join(DATA, 'daemon')}/daemon-v`)).map(p => p.pid)
const asrs = () => procs().filter(p => p.args === asrCmd.join(' ')).map(p => p.pid)
// The first line that the daemon sends on daemon.sock, or null when no daemon answers.
const hello = () => new Promise(resolve => {
  const c = net.connect(path.join(DATA, 'daemon.sock'))
  let t = ''
  c.on('data', d => { t += d; if (t.includes('\n')) { c.destroy(); resolve(JSON.parse(t.split('\n')[0])) } }).on('error', () => resolve(null))
})
// hello() counts a session when the daemon adds its route. The session can send a reload only after the daemon answered its
// register, and that answer waits for the start of the backends (ensureAll). A reload before it gets "starting again" (#149).
const registered = (...ss) => until('each session has the answer to its register', async () => {
  for (const s of ss) if (/starting again/.test((await s.call('reload')).content[0].text)) return false
  return true
})
const daemonGone = what => until(`${what}: the daemon exits`, async () => !daemons().length && !(await hello()), GRACE + 8000)
// The last session ended without the stop tool: the same cleanup as stop, then exit 0; the daemon follows after the grace.
async function endsClean(s, what) {
  await until(`${what}: the server exits`, () => s.child.exitCode !== null || s.child.signalCode !== null)
  assert.equal(s.child.exitCode, 0, `${what}: exit 0 after the cleanup`)
  assert.deepEqual(sessionFiles(), [], `${what}: socket and url file removed`)
  await daemonGone(what)
  assert.equal(await listening(port), false, `${what}: port released`)
  assert.deepEqual(asrs(), [], `${what}: the daemon stopped the ASR backend`)
}
const WINGMAN_DAEMON = path.join(PLUGIN, 'bin/wingman-daemon')
const daemonLog = () => { try { return fs.readFileSync(path.join(DATA, 'daemon.log'), 'utf8') } catch { return '' } }
const MARK = /^const DAEMON_VERSION = (\d+)$/m
const VERSION = Number(MARK.exec(fs.readFileSync(path.join(PLUGIN, 'server/daemon.mjs'), 'utf8'))[1])

// started by the test, not by wingman, with a command line that is not the configured one: wingman must not stop it.
// Its own process group, like a backend that wingman starts, so a wrong group kill would reach it.
const tts = spawn(process.execPath, backend('tts', ttsPort, '0').slice(1), { stdio: 'ignore', detached: true })
const a = session(path.join(tmp, 'proj-alpha')), b = session(path.join(tmp, 'proj-beta'), undefined, 'beta <b>', { WINGMAN_STREAM_IDLE_MS: '2000' }), c = session(path.join(tmp, 'proj-gamma'), undefined, "a$'b$&c")
const d = session(path.join(tmp, 'proj-delta')), e = session(path.join(tmp, 'proj-epsilon'))
const all = [a, b, c, d, e]
let byHand
try {
  await until('fake TTS listens', () => listening(ttsPort))
  for (const s of all) await s.init()

  assert.equal(await listening(port), false, 'port must be closed before start')
  assert.deepEqual(sockets(), [], 'no socket before start')
  assert.equal((await a.call('reply', { text: 'x', speech: 'x' })).isError, true, 'reply must fail before start')
  assert.equal((await a.call('qr')).isError, true, 'qr must fail before start')
  assert.equal(await listening(asrPort), false, 'no backend started before start')
  assert.deepEqual(daemons(), [], 'no daemon before start')
  console.log('ok: idle before start')

  // Two sessions start at the same time: each finds no daemon and starts one. One binds the port; the other exits.
  fs.mkdirSync(SESSIONS, { mode: 0o755 })  // made by someone else, with a wider mode
  const URL_RE = new RegExp(`https://127\\.0\\.0\\.1:${port}/([0-9a-f]{8})/\\?t=([A-Za-z0-9]{8})(?![A-Za-z0-9_-])`)
  const [sa, sb] = await Promise.all([a.call('start'), b.call('start')])
  assert.ok(!sa.isError, sa.content[0].text)
  assert.ok(!sb.isError, sb.content[0].text)
  const started = [sa, sb].filter(s => /asr: started/.test(s.content[0].text)).length
  assert.ok(started <= 1, 'the ASR backend is started once')
  assert.doesNotMatch(sa.content[0].text + sb.content[0].text, /tts: /, 'a backend that answers is not started')
  assert.doesNotMatch(sa.content[0].text, /expires|changed/, 'no expiry note for a new certificate, no config note')
  assert.match(sa.content[0].text, /^Refer to yourself as: I \(the plain first person\)\.$/m, 'without self, the plain first person')
  await until('one daemon', () => daemons().length === 1)
  const [d1] = daemons()
  assert.deepEqual(asrs().length, 1, 'one ASR backend for two sessions')
  assert.deepEqual(fs.readdirSync(path.join(DATA, 'daemon')), [`daemon-v${VERSION}.mjs`], 'the daemon runs from its copy in the data directory')
  assert.equal(fs.readdirSync(DATA).filter(f => f.endsWith('.pid')).length, 0, 'no pid files')
  assert.equal(fs.statSync(path.join(DATA, 'daemon.sock')).mode & 0o077, 0, 'the control socket is owner only')
  const [urlA, idA, tokA] = URL_RE.exec(sa.content[0].text), [urlB, idB, tokB] = URL_RE.exec(sb.content[0].text)
  // The start result has a QR code of the URL of its own session, at level L; the qr tool gives the same code again.
  const qrOf = t => /\n```\n([█▀▄ \n]+)\n```(?:\n|$)/.exec(t)?.[1]
  assert.equal(qrOf(sa.content[0].text), renderUnicodeCompact(urlA, { ecc: 'L', border: 2 }), 'start shows the QR code of its URL')
  assert.equal(qrOf(sb.content[0].text), renderUnicodeCompact(urlB, { ecc: 'L', border: 2 }), 'each session shows its own QR code')
  const again = (await a.call('qr')).content[0].text
  assert.ok(again.includes(urlA), 'qr gives the URL again')
  assert.equal(qrOf(again), qrOf(sa.content[0].text), 'qr gives the same QR code again')
  assert.equal(qrOf((await a.call('start')).content[0].text), qrOf(sa.content[0].text), 'start on a running page gives the QR code again')
  // start with a network on a running page (serveMore): the address of the test is the host, so the URL stays.
  const more = (await a.call('start', { on: '127.0.0.1' })).content[0].text
  assert.ok(more.includes(urlA), more)
  assert.equal(qrOf(more), qrOf(sa.content[0].text), 'start with a network gives the QR code of the URL')
  // The light form draws the dark cells: read the text back into cells and compare them with the code of uqr.
  const { data: cellsA } = encode(urlA, { ecc: 'L', border: 2 })
  const lightRows = qrOf((await a.call('qr', { form: 'light' })).content[0].text).split('\n')
    .flatMap(l => [[...l].map(c => c === '█' || c === '▀'), [...l].map(c => c === '█' || c === '▄')])
  assert.deepEqual(lightRows.slice(0, cellsA.length), cellsA, 'the light form draws the dark cells of the code of the URL')
  assert.ok(lightRows.slice(cellsA.length).every(r => r.every(v => !v)), 'the row under the code is background')
  assert.equal((await a.call('qr', { form: 'poster' })).isError, true, 'an unknown form is an error')
  // CRC-32 as PNG defines it. Not zlib.crc32: older Node versions, which the plugin supports, do not have it.
  const crc32 = buf => {
    let c = ~0
    for (const v of buf) { c ^= v; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1 }
    return ~c >>> 0
  }
  assert.equal(crc32(Buffer.from('IEND')), 0xae426082, 'the CRC of the test is the CRC of PNG')
  // The image form writes a PNG that only the user reads: 8 px for each cell, black for a dark cell, valid CRCs.
  const pngText = (await b.call('qr', { form: 'image' })).content[0].text
  const pngFile = path.join(SESSIONS, `${idB}.png`)
  assert.ok(pngText.includes(pngFile), pngText)
  assert.equal(fs.statSync(pngFile).mode & 0o077, 0, 'only the user reads the PNG')
  const png = fs.readFileSync(pngFile), idat = []
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  for (let o = 8; o < png.length;) {
    const len = png.readUInt32BE(o), type = png.toString('latin1', o + 4, o + 8)
    assert.equal(png.readUInt32BE(o + 8 + len), crc32(png.subarray(o + 4, o + 8 + len)), `the CRC of ${type}`)
    if (type === 'IDAT') idat.push(png.subarray(o + 8, o + 8 + len))
    o += len + 12
  }
  const { data: cellsB } = encode(urlB, { ecc: 'L', border: 4 }), side = cellsB.length * 8, pixels = zlib.inflateSync(Buffer.concat(idat))
  assert.equal(png.readUInt32BE(16), side, 'the PNG has 8 px for each cell')
  const wrong = cellsB.flatMap((r, y) => r.filter((dark, x) => pixels[(y * 8 + 4) * (side + 1) + 1 + x * 8 + 4] !== (dark ? 0 : 255)))
  assert.equal(wrong.length, 0, 'each cell of the PNG has the color of its cell in the code')
  console.log('ok: two sessions that start together share one daemon, which starts the ASR backend once')

  // SIGKILL the daemon while the ASR backend still loads. The sessions start a new daemon and register again;
  // the new daemon finds the ASR backend by its command line and adopts it.
  // B is paused, so it registers late: a request for B that comes first must wait, not get a 404 (the page would give up).
  const asr1 = asrs()[0]
  b.child.kill('SIGSTOP')
  process.kill(d1, 'SIGKILL')
  await until('the killed daemon is gone', () => !daemons().includes(d1))
  await until('a new daemon holds the port', () => listening(port))
  const early = status(urlB)
  await sleep(500)
  b.child.kill('SIGCONT')
  assert.equal(await early, 200, 'a request for B before B registers again waits for B')
  assert.equal(await status(urlA), 200, 'the URL of A works with the new daemon')
  assert.deepEqual(asrs(), [asr1], 'the new daemon adopts the ASR backend that still loads: no second copy')
  assert.equal(daemons().length, 1, 'one daemon')
  assert.equal((await hello()).sessions, 2, 'both sessions registered again')
  console.log('ok: after a SIGKILL of the daemon, the sessions register again, the URLs work, the backend is adopted')

  assert.notEqual(idA, idB, 'each session has its own id')
  assert.equal(sockets().length, 2, 'one socket per session')
  assert.equal(fs.statSync(path.join(SESSIONS, `${idA}.url`)).mode & 0o777, 0o600, 'url file holds the token: owner only')
  assert.equal(fs.statSync(SESSIONS).mode & 0o777, 0o700, 'the sessions directory is owner only, also when it existed')

  const pageA = await request(urlA), pageB = await request(urlB)
  assert.equal(pageA.status, 200, 'page A with its token')
  assert.equal(pageB.status, 200, 'page B with its token')
  assert.match(pageA.body, /<title>proj-alpha - wingman<\/title>/, 'default name: the base name of the working directory')
  assert.match(pageB.body, /<title>beta &#60;b&#62; - wingman<\/title>/, 'the session title from the transcript, HTML-escaped')
  const base = `https://127.0.0.1:${port}`
  assert.equal(await status(`${base}/${idA}/?t=${tokB}`), 403, "the other session's token is refused")
  assert.equal(await status(`${base}/${idB}/?t=${tokA}`), 403, "the other session's token is refused")
  assert.equal(await status(`${base}/${idA}/?t=${'A'.repeat(8)}`), 403, 'a wrong token is refused')
  assert.equal(await status(`${base}/${idA}/`), 403, 'no token is refused')
  assert.equal(await status(`${base}/000000000000/?t=${tokA}`), 404, 'an unknown id is 404')
  assert.equal(await status(`${base}/00000000/?t=${tokA}`), 404, 'an unknown id of 8 characters is 404')
  assert.equal((await request(`${base}/${idA}?t=${tokA}`)).headers.location, `/${idA}/?t=${tokA}`, 'the bare id gets the slash')
  assert.equal(await status(`${base}/${idA}/lib/marked.js`), 200, 'the page libraries work under the prefix')
  assert.equal((await request(`${base}/ca.pem`)).body, CA.toString(), 'the daemon serves the CA certificate')
  const crt = await request(`${base}/ca.crt`)
  assert.equal(crt.body, CA.toString(), 'the daemon serves the CA certificate for phones')
  assert.equal(crt.headers['content-type'], 'application/x-x509-ca-cert', 'the type that phones install as a CA certificate')
  console.log('ok: one URL per session, each with its own token; name shown; CA served')

  // A bad request must not end a process: all sessions on the port depend on the daemon.
  const head = target => `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`
  assert.match(await raw(head('//[')), / 400 /, 'a request target that is not a URL is 400 at the daemon')
  assert.match(await raw(head(`/${idB}//[?t=${tokB}`)), / 400 /, 'a request target that is not a URL is 400 at the app')
  await raw(`POST /${idB}/utt?t=${tokB} HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\nRIFF`, { cut: true })
  await sleep(500)
  for (const [s, url] of [[a, urlA], [b, urlB]]) {
    assert.equal(s.child.exitCode, null, 'the server process still runs')
    assert.equal(await status(url), 200, 'the server still serves its URL')
  }
  assert.equal(daemons().length, 1, 'the daemon still runs')
  console.log('ok: bad and cut-off requests do not end a process')

  const evA = sse(`${base}/${idA}/events?t=${tokA}`), evB = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('both event streams open', () => evA.text.includes(': open') && evB.text.includes(': open'))
  // A page is one that has its event stream open, not its audio stream: the audio stream of the /say contract breaks
  // while the TTS backend loads or starts again, and a reply of that time must still be spoken (#145).
  assert.equal((await a.call('reply', { text: 'only-for-A', speech: 'spoken-for-A' })).content[0].text, 'sent')
  await until('reply reaches A', () => evA.text.includes('only-for-A'))
  await sleep(500)
  assert.ok(!evB.text.includes('only-for-A'), 'a reply must not reach the other session')
  const ttsLog = () => fetch(`http://127.0.0.1:${ttsPort}/log`).then(r => r.json())
  assert.deepEqual((await ttsLog()).said, [{ s: idA, text: 'spoken-for-A' }], 'the speech goes to TTS with the session id, with no audio stream open')

  await until('the ASR backend listens', () => listening(asrPort))
  // One second of audio: a 44-byte WAV header, then 16 kHz of 16-bit samples.
  const utt = await request(`${base}/${idB}/utt?t=${tokB}&end=700`, { method: 'POST', body: Buffer.alloc(44 + 32000) })
  assert.equal(utt.status, 204)
  assert.equal(utt.headers['server-timing'], undefined, 'the timing goes only to timing.jsonl, not to the page')
  const timingFile = path.join(DATA, 'timing.jsonl')
  await until('the timing line is written', () => fs.existsSync(timingFile) && fs.readFileSync(timingFile, 'utf8').endsWith('\n'))
  const timing = fs.readFileSync(timingFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(timing.map(t => [t.session, t.audio_s, t.end_ms, t.chars, t.error, ...['recv_ms', 'asr_ms', 'deliver_ms'].map(k => typeof t[k])]),
    [[idB, 1, 700, 5, undefined, 'number', 'number', 'number']], 'one timing line for the utterance, with the length of the audio and of the text')
  await until('the ASR text reaches B', () => evB.text.includes('"kind":"user","text":"hello"'))
  // A failed utterance is timed and logged too: the slow and failed ones are part of the wait.
  const failed = await request(`${base}/${idB}/utt?t=${tokB}`, { method: 'POST', body: 'FAIL' })
  assert.equal(failed.status, 502)
  // The page shows this line and adds none of its own for a 502: it is the only sign of the failure.
  await until('the error line of the failure reaches B', () => evB.text.includes('"kind":"error","text":"ASR: HTTP 500"'))
  await until('the timing line of the failure is written', () => fs.readFileSync(timingFile, 'utf8').trim().split('\n').length === 2)
  const fail = JSON.parse(fs.readFileSync(timingFile, 'utf8').trim().split('\n')[1])
  assert.deepEqual([fail.chars, fail.error, typeof fail.asr_ms, 'deliver_ms' in fail, 'end_ms' in fail], [0, 'HTTP 500', 'number', false, false], 'the failure line names the error; a request without end has no end_ms')
  assert.ok(!evA.text.includes('hello'), 'the utterance of B must not reach A')
  assert.equal((await request(`${base}/${idA}/msg?t=${tokA}`, { method: 'POST', body: 'typed for A' })).status, 204)
  await until('the channel messages reach their sessions', () => a.channel.length && b.channel.length)
  assert.deepEqual(b.channel, [{ content: 'hello', meta: { via: 'voice', lock: 'off' } }], 'the ASR text goes into session B only')
  assert.deepEqual(a.channel, [{ content: 'typed for A', meta: { via: 'text', lock: 'off' } }], 'the /msg text goes into session A only')
  assert.deepEqual(checked, [{ text: 'hello', ptt: null, bytes: 44 + 32000, header: '1' }], 'the speaker backend gets the WAV, the ASR text and the header; a failed ASR is not checked')
  assert.deepEqual([timing[0].speaker, timing[0].score, timing[0].accept, typeof timing[0].speaker_ms], ['checking', 0.8, true, 'number'], 'the timing line has the check')
  const say = (secs, more = '') => request(`${base}/${idB}/utt?t=${tokB}&end=0${more}`, { method: 'POST', body: Buffer.alloc(44 + 32000 * secs) })
  assert.equal((await say(1, '&ptt=1&dev=0123456789ab&mic=Headset%20(BT)')).status, 204)
  await until('the push-to-talk utterance reaches B', () => b.channel.length === 2)
  assert.deepEqual(b.channel[1], { content: 'hello', meta: { via: 'voice', lock: 'off', ptt: 'true' } }, 'push-to-talk is marked for the session')
  assert.equal(checked.at(-1).ptt, '1', 'and for the speaker backend')
  const dropped = await say(0.5)
  assert.deepEqual([dropped.status, dropped.body], [200, 'dropped'], 'the page learns of a drop, to play its own sound')
  await until('the dropped utterance is shown', () => evB.text.includes('"kind":"drop","score":0.12,"text":"hello"'))
  assert.equal((await say(0.25)).status, 204)
  await until('the failed check is shown', () => evB.text.includes('Speaker check: HTTP 500. The utterance was not checked.'))
  await until('the unchecked utterance reaches B', () => b.channel.length === 3)
  await sleep(300)
  assert.equal(b.channel.length, 3, 'the dropped utterance does not reach the session')
  await until('the timing lines of the checks are written', () => fs.readFileSync(timingFile, 'utf8').trim().split('\n').length === 5)
  const checks = fs.readFileSync(timingFile, 'utf8').trim().split('\n').slice(2).map(l => JSON.parse(l))
  assert.deepEqual(checks.map(t => [t.accept, t.score, t.chars]), [[true, 0.8, 5], [false, 0.12, 5], [undefined, undefined, 5]], 'a dropped utterance is logged with its score; a failed check without one')
  // A malformed answer and a stuck backend fail open, as a failed status does.
  assert.equal((await say(0.125)).status, 204)
  await until('the malformed answer is shown', () => evB.text.includes('Speaker check: no accept in the answer.'))
  await until('the unchecked utterance reaches B', () => b.channel.length === 4)
  const t0 = Date.now()
  assert.equal((await say(0.0625)).status, 204)
  assert.ok(Date.now() - t0 < 5000, 'a stuck check ends after its timeout')
  await until('the timeout is shown', () => evB.text.includes('Speaker check: no answer in 2 s.'))
  assert.equal(b.channel.length, 5, 'the utterance of a stuck check reaches the session')
  assert.deepEqual([checks[0].dev, checks[0].mic, 'dev' in checks[1]], ['0123456789ab', 'Headset (BT)', false], 'the device id and the name of the microphone go to timing.jsonl when the page sends them')
  // The switch for a guest: with check=0 the backend is not asked, so nothing is dropped and nothing is learned.
  const asked = checked.length
  assert.equal((await say(0.5, '&check=0&ptt=1')).status, 204, 'an utterance that the check would drop passes')
  await until('the unchecked utterance reaches B', () => b.channel.length === 6)
  assert.equal(checked.length, asked, 'the speaker backend is not asked, so it learns nothing')
  assert.deepEqual(b.channel[5].meta, { via: 'voice', lock: 'off', ptt: 'true', speaker: 'off' }, 'the session learns that a guest can be speaking')
  await until('its timing line is written', () => fs.readFileSync(timingFile, 'utf8').trim().split('\n').length === 8)
  assert.equal(JSON.parse(fs.readFileSync(timingFile, 'utf8').trim().split('\n').at(-1)).speaker, 'off', 'timing.jsonl records that the check was off')
  // LOCK (#170): each message says whether the page that sent it is in the mode, and a change of the mode is a notice.
  // The server keeps no state for it: the query of the utterance and the notice carry it.
  assert.equal((await say(1, '&lock=1')).status, 204)
  await until('the utterance of a locked page reaches B', () => b.channel.length === 7)
  assert.deepEqual(b.channel[6].meta, { via: 'voice', lock: 'on' }, 'the session learns that the user cannot see the page')
  for (const on of ['1', '0']) assert.equal((await request(`${base}/${idB}/lock?t=${tokB}&on=${on}`, { method: 'POST' })).status, 204)
  await until('the two notices reach B', () => b.channel.length === 9)
  assert.deepEqual(b.channel.slice(7).map(m => m.meta), [{ via: 'page', lock: 'on' }, { via: 'page', lock: 'off' }], 'a change of the mode is a notice from the page')
  assert.ok(/cannot see the page/.test(b.channel[7].content) && /can see the page/.test(b.channel[8].content), 'the notice says what the state means')
  assert.equal((await request(`${base}/${idB}/lock?t=${tokB}&on=yes`, { method: 'POST' })).status, 400, 'a state that is not 1 or 0 is refused')
  assert.equal(b.channel.length, 9, 'and gives no notice')
  assert.equal((await say(1)).status, 204)
  await until('the next utterance reaches B', () => b.channel.length === 10)
  assert.equal(b.channel[9].meta.lock, 'off', 'the server keeps no state: the message after a notice gives the state of its own page')
  // The events of this session are in order, so the line of a notice would be there before the ping below comes back.
  assert.equal((await request(`${base}/${idB}/msg?t=${tokB}`, { method: 'POST', body: 'after the notices' })).status, 204)
  await until('the next line reaches the page', () => evB.text.includes('after the notices'))
  assert.ok(!evB.text.includes('LOCK is'), 'a notice is not a message of the user: the page shows no line for it')
  // Streaming ASR (#169): pieces of raw PCM, one request at a time; partial text only to the page; the final text from /finish.
  const asrCalls = async id => (await (await fetch(`http://127.0.0.1:${asrPort}/calls`)).json()).filter(c => c[1] === `${idB}-${id}`).map(c => c.slice(0, 1).concat(c[2]))
  const piece = (id, seq, bytes, more = '') => request(`${base}/${idB}/piece?t=${tokB}&id=${id}&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(bytes) })
  const timingLines = () => fs.readFileSync(timingFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const events = () => evB.text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
  const ok = 'aaaa0000aaaa0000'
  for (const seq of [0, 1, 2]) assert.equal((await piece(ok, seq, 9600)).status, 204, `piece ${seq} is taken`)
  const before = b.channel.length, asked2 = checked.length
  assert.equal((await piece(ok, 3, 1000, '&last=1&end=700')).status, 204, 'the last piece answers as /utt does')
  await until('the streamed text reaches B', () => b.channel.length === before + 1)
  assert.deepEqual(b.channel.at(-1), { content: 'streamed', meta: { via: 'voice', lock: 'off' } }, 'the session gets the final text of /finish, trimmed')
  assert.deepEqual(await asrCalls(ok), [['stream', 9600], ['stream', 9600], ['stream', 9600], ['finish', 1000]], 'three pieces stream, the last one goes with /finish; no whole WAV')
  assert.deepEqual(events().filter(e => e.id === ok).map(e => [e.kind, e.text]), [['partial', 'part1'], ['partial', 'part2'], ['partial', 'part3'], ['partial-end', undefined]],
    'each piece gives partial text, and the end removes it')
  const finalAt = events().findIndex(e => e.kind === 'user' && e.text === 'streamed'), clearAt = events().findIndex(e => e.id === ok && e.kind === 'partial-end')
  assert.ok(finalAt >= 0 && finalAt < clearAt, 'the final text comes before the partial line goes: no gap on the page')
  assert.equal(checked[asked2]?.bytes, 44 + 3 * 9600 + 1000, 'the speaker check gets a WAV of all the pieces')
  await until('the stream timing line is written', () => timingLines().length === 11)
  assert.deepEqual([timingLines().at(-1).stream, timingLines().at(-1).end_ms], [{ tag: 'streamed', pieces: 3 }, 700], 'timing.jsonl has the pieces of the stream')
  assert.deepEqual(timingLines()[0].stream, { tag: 'whole' }, 'an utterance of /utt is a whole WAV in timing.jsonl')
  const replay = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('the replay arrives', () => replay.text.includes('"replay":true'))
  assert.ok(!/"kind":"partial(-end)?"/.test(replay.text), 'partial text and its end are not in the history')
  replay.req.destroy()
  console.log('ok: a stream gives partial text to the page and the final text of /finish to the session')

  // A failed /stream, and a backend that lost a piece: the server sends the whole WAV of the pieces to the ASR.
  const failing = 'aaaa0000aaaaeeee', lost = 'aaaa0000aaaadddd'
  for (const id of [failing, lost]) {
    for (const seq of [0, 1]) assert.equal((await piece(id, seq, 9600)).status, 204, 'a failed backend step is not an error for the page')
    assert.equal((await piece(id, 2, 1000, '&last=1')).status, 204)
  }
  await until('both fallbacks reach B', () => b.channel.length === before + 3)
  assert.deepEqual(b.channel.slice(-2).map(m => m.content), ['hello', 'hello'], 'the fallback text comes from the whole WAV')
  assert.deepEqual(await asrCalls(failing), [['stream', 9600]], 'after a failed step, no more steps and no finish')
  assert.deepEqual(await asrCalls(lost), [['stream', 9600], ['stream', 9600], ['finish', 1000]], 'a short piece count is found at the finish')
  await until('the fallback timing lines are written', () => timingLines().length === 13)
  assert.deepEqual(timingLines().slice(-2).map(t => [t.stream, t.audio_s]),
    [[{ tag: 'fallback', pieces: 0, why: 'stream: HTTP 500' }, 0.63], [{ tag: 'fallback', pieces: 2, why: 'the backend had 1 of 2 pieces' }, 0.63]],
    'timing.jsonl names the reason of each fallback')

  // A piece out of place, a cancel, and a bad id.
  assert.equal((await piece('bbbb0000bbbb0000', 1, 100)).status, 409, 'an unknown stream that does not start at 0')
  const gap = 'cccc0000cccc0000'
  assert.equal((await piece(gap, 0, 9600)).status, 204)
  assert.equal((await piece(gap, 2, 9600)).status, 409, 'a gap in the pieces')
  assert.equal((await piece(gap, 0, 0, '&cancel=1')).status, 204, 'a cancel')
  assert.deepEqual(await asrCalls(gap), [['stream', 9600], ['cancel', 0]], 'the cancel reaches the backend')
  assert.equal((await piece(gap, 1, 9600)).status, 409, 'a piece after the cancel')
  await until('the cancel removes the partial line', () => events().filter(e => e.id === gap).at(-1)?.kind === 'partial-end')
  assert.equal((await piece('NOT-AN-ID', 0, 100)).status, 404, 'a bad id')
  assert.equal(b.channel.length, before + 3, 'a cancelled stream sends nothing to the session')
  console.log('ok: a failed stream falls back to the whole WAV; a gap is 409; a cancel reaches the backend')

  // LOCK (#170) on the streamed path: the state comes from the query of the last piece, as for /utt.
  const locked = 'aaaa0000aaaa7777', beforeLocked = b.channel.length
  for (const seq of [0, 1]) assert.equal((await piece(locked, seq, 9600)).status, 204)
  assert.equal((await piece(locked, 2, 1000, '&last=1&lock=1')).status, 204)
  await until('the streamed utterance of a locked page reaches B', () => b.channel.length === beforeLocked + 1)
  assert.deepEqual(b.channel.at(-1).meta, { via: 'voice', lock: 'on' }, 'a streamed utterance gives the state of its page too')
  // The contract says 200 for /stream: another status, also a 2xx, is a failed step.
  const noText = 'aaaa0000aaaaffff'
  for (const seq of [0, 1]) assert.equal((await piece(noText, seq, 9600)).status, 204)
  assert.equal((await piece(noText, 2, 1000, '&last=1')).status, 204)
  await until('the fallback of the 204 stream is written', () => timingLines().at(-1).stream?.why === 'stream: HTTP 204')
  assert.deepEqual(await asrCalls(noText), [['stream', 9600]], 'a 204 of /stream is a failed step: no more steps and no finish')
  console.log('ok: a /stream answer that is not 200 falls back to the whole WAV')

  // An empty guess of the backend reaches the page as empty text: only partial-end removes the line.
  const blank = 'aaaa0000aaaacccc'
  for (const seq of [0, 1]) assert.equal((await piece(blank, seq, 9600)).status, 204)
  assert.equal((await piece(blank, 2, 0, '&cancel=1')).status, 204)
  await until('the cancel of the blank stream reaches the page', () => events().some(e => e.id === blank && e.kind === 'partial-end'))
  assert.deepEqual(events().filter(e => e.id === blank).map(e => [e.kind, e.text]), [['partial', 'part1'], ['partial', ''], ['partial-end', undefined]],
    'an empty guess is sent as empty text')
  // A stream whose page went away: its own timer drops it, with no other request (WINGMAN_STREAM_IDLE_MS is 2 s for B only).
  const idle = 'aaaa0000aaaa1111'
  assert.equal((await piece(idle, 0, 9600)).status, 204)
  await until('an idle stream is dropped with no other request', () => events().some(e => e.id === idle && e.kind === 'partial-end'), 5000)
  assert.deepEqual(await asrCalls(idle), [['stream', 9600], ['cancel', 0]], 'the drop of an idle stream reaches the backend')
  assert.equal((await piece(idle, 1, 9600)).status, 409, 'a piece after the drop')
  console.log('ok: an empty guess reaches the page; an idle stream is dropped by its own timer')
  const html = (await request(`${base}/${idB}/?t=${tokB}`)).body
  assert.match(html, /const STREAM=\{"tag":"on","pieceMs":1000\};/, 'the page gets the stream setting, with the default piece length')
  assert.match(html, /const READY=\{"asr":\{"tag":"(off|starting|up|failed)"\},"tts":\{"tag":"(off|starting|up|failed)"\}\};/, 'the page gets the ready state of now (#176)')
  assert.match(html, /<button type=button id=check aria-pressed=true title="[^"]*">CHECK</, 'the page shows the CHECK key, on, when a speaker check is configured')
  const au = https.get(`${base}/${idB}/audio?t=${tokB}`, { ca: CA }).on('error', () => {})
  await until('the audio stream reaches TTS with the session id', async () => (await ttsLog()).audio.includes(idB))
  au.destroy()
  evA.req.destroy(); evB.req.destroy()
  console.log('ok: events, channel messages, speech and audio stay in their session')

  // A page that connects later (a reload, or a second page) gets the history of its session first, marked as replay.
  const reA = sse(`${base}/${idA}/events?t=${tokA}`)
  await until('the history of A arrives', () => reA.data().length >= 2)
  const liveAt = evA.data().find(e => e.text === 'only-for-A')?.at
  assert.equal(typeof liveAt, 'number', 'each event carries the time the server sent it')
  assert.equal(reA.data()[0].at, liveAt, 'a replayed event keeps its original time')
  assert.deepEqual(reA.data().map(({ at, ...e }) => e), [
    { kind: 'reply', text: 'only-for-A', speech: 'spoken-for-A', replay: true },
    { kind: 'user', text: 'typed for A', replay: true },
  ], 'the history of A, in order, marked as replay')
  assert.deepEqual(reA.titles(), ['proj-alpha'], 'a page gets the session title when it connects; no transcript, no tmux: the working directory')
  assert.ok(!(await a.call('reply', { text: 'live-for-A', speech: 'x' })).isError)
  await until('a live reply after the history', () => reA.data().length === 3)
  assert.equal(reA.data()[2].replay, undefined, 'a live event is not a replay')
  assert.ok(reA.data()[2].at >= liveAt, 'a live event has its own, later time')
  reA.req.destroy()
  // An error reply carries its level, live and in the history.
  const evE = sse(`${base}/${idA}/events?t=${tokA}`)
  await until('the history of A', () => evE.data().length === 3)
  assert.ok(!(await a.call('reply', { text: 'build failed', speech: 'x', level: 'error' })).isError)
  await until('the error reply', () => evE.data().length === 4)
  assert.deepEqual((({ at, ...e }) => e)(evE.data()[3]), { kind: 'reply', text: 'build failed', speech: 'x', level: 'error' }, 'a live error reply has its level')
  evE.req.destroy()
  const reE = sse(`${base}/${idA}/events?t=${tokA}`)
  await until('the history with the error reply', () => reE.data().length === 4)
  assert.equal(reE.data()[3].level, 'error', 'a replayed error reply keeps its level')
  reE.req.destroy()
  for (let i = 0; i < 101; i++) await request(`${base}/${idA}/msg?t=${tokA}`, { method: 'POST', body: `m${i}` })
  const pages = [sse(`${base}/${idA}/events?t=${tokA}`), sse(`${base}/${idA}/events?t=${tokA}`)]
  await until('two pages get the history', () => pages.every(p => p.data().length === 100))
  for (const p of pages) {
    const texts = p.data().map(e => e.text)
    assert.equal(texts[0], 'm1', 'at most 100 messages: the oldest are dropped')
    assert.equal(texts[99], 'm100')
    assert.ok(p.data().every(e => e.replay === true))
    p.req.destroy()
  }
  console.log('ok: a page that connects gets the last 100 messages of its session as replay')

  // Images in a reply: read from files by the session, sent as data URIs, kept in the history. The text goes out also when an image fails.
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const img = (name, bytes) => { const f = path.join(tmp, name); fs.writeFileSync(f, bytes); return f }
  const small = img('small.png', Buffer.concat([PNG, Buffer.from('tiny')])), svg = img('d.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
  const evI = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('the events of B open', () => evI.text.includes(': open'))
  assert.ok(!(await b.call('reply', { text: 'with images', speech: 'x', images: [small, svg] })).isError)
  await until('the reply with images arrives', () => evI.data().some(e => e.text === 'with images'))
  assert.deepEqual(evI.data().find(e => e.text === 'with images').images,
    [`data:image/png;base64,${fs.readFileSync(small).toString('base64')}`, `data:image/svg+xml;base64,${fs.readFileSync(svg).toString('base64')}`],
    'each image arrives as a data URI of its type')
  const big = img('big.png', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)])), notImg = img('notes.txt', 'plain text')
  const refused = await b.call('reply', { text: 'some refused', speech: 'x', images: [big, notImg, path.join(tmp, 'missing.png'), small] })
  assert.equal(refused.isError, true, 'a refused image is a tool error')
  for (const f of [big, notImg, 'missing.png']) assert.match(refused.content[0].text, new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `the error names ${f}`)
  await until('the text goes out anyway', () => evI.data().some(e => e.text === 'some refused'))
  assert.equal(evI.data().find(e => e.text === 'some refused').images.length, 1, 'the image that is good goes with the text')
  evI.req.destroy()
  // The history keeps at most 20 MB: 9 images of 1.9 MB (about 2.5 MB each as base64) are more than that.
  const heavy = img('heavy.png', Buffer.concat([PNG, Buffer.alloc(1.9 * 1024 * 1024)]))
  for (let i = 0; i < 9; i++) assert.ok(!(await b.call('reply', { text: `heavy ${i}`, speech: '', images: [heavy] })).isError)
  const reI = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('the history of B arrives', () => reI.data().some(e => e.text === 'heavy 8'), 15000)
  const kept = reI.data()
  reI.req.destroy()
  assert.ok(JSON.stringify(kept).length <= 20 * 1024 * 1024, 'the history holds at most 20 MB')
  assert.ok(!kept.some(e => e.text === 'heavy 0'), 'the oldest messages are dropped first')
  assert.ok(kept.find(e => e.text === 'heavy 8').images, 'a replayed reply keeps its images')
  console.log('ok: images in a reply arrive as data URIs; a refused image names its file; the history holds at most 20 MB')

  // Files in the drop zone: stored in a folder of the session under a safe name, never run, listed by read_paste.
  const DROPS = path.join(DATA, 'drops'), drop = (id, tok, name, body) =>
    request(`${base}/${id}/drop?t=${tok}&name=${encodeURIComponent(name)}`, { method: 'POST', body })
  const shot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])
  assert.equal((await drop(idA, tokA, 'shot.png', shot)).status, 200, 'a file upload is accepted')
  assert.equal((await drop(idA, tokA, 'shot.png', 'second')).status, 200, 'the same name again is accepted')
  const evil = await drop(idA, tokA, '../../evil.txt', 'x')
  assert.equal(evil.status, 200)
  assert.equal(JSON.parse(evil.body).name, 'evil.txt', 'only the base name of a path is kept')
  assert.equal((await drop(idA, tokA, '..', 'y')).status, 200, 'a name that is only dots is renamed')
  assert.equal((await request(`${base}/${idA}/drop?t=${'0'.repeat(32)}&name=x`, { method: 'POST', body: 'x' })).status, 403, 'an upload needs the token')
  assert.equal((await drop(idA, tokA, 'big.bin', Buffer.alloc(20 * 1024 * 1024 + 1))).status, 413, 'a file over 20 MB is refused')
  await request(`${base}/${idA}/paste?t=${tokA}`, { method: 'POST', body: 'some text' })
  const pasted = (await a.call('read_paste')).content[0].text
  const files = pasted.split('\n').filter(l => l.startsWith('/'))
  assert.equal(files.length, 4, `read_paste lists the four stored files: ${pasted}`)
  assert.ok(pasted.startsWith('some text'), 'read_paste still returns the text')
  for (const f of files) assert.equal(path.dirname(f), path.join(DROPS, idA), `each file is in the folder of the session: ${f}`)
  assert.deepEqual(fs.readFileSync(files[0]), shot, 'the stored bytes are the uploaded bytes')
  assert.notEqual(files[0], files[1], 'a name that exists gets a different name')
  assert.equal(fs.statSync(files[0]).mode & 0o777, 0o600, 'a stored file is owner only, and not executable')
  assert.equal((await a.call('read_paste')).content[0].text, '(the drop zone is empty)', 'read_paste clears the text and the list')
  assert.ok(fs.existsSync(files[0]), 'the files stay until the session stops')
  console.log('ok: files in the drop zone: stored under a safe name, listed once by read_paste, 413 over 20 MB')

  assert.ok(!(await a.call('qr', { form: 'image' })).isError)  // a PNG holds the token too
  a.child.kill('SIGKILL')  // a session dies without stop
  await until('the URL of the dead session is 404', async () => await status(urlA) === 404)
  assert.equal(await status(urlB), 200, 'the other session still works')
  assert.ok(!sessionFiles().some(f => f.startsWith(idA)), 'the daemon removes the socket, the url file and the PNG of the dead session')
  assert.equal(fs.existsSync(path.join(DROPS, idA)), false, 'the daemon removes the drop folder of the dead session')
  console.log('ok: a session that dies: its URL is 404 and its files are removed; the other session works')

  const sc = await c.call('start')
  assert.ok(!sc.isError, sc.content[0].text)
  const urlC = URL_RE.exec(sc.content[0].text)[0]
  assert.ok((await request(urlC)).body.includes('<title>a$&#39;b$&#38;c - wingman</title>'), 'a $ in the title is plain text')
  assert.equal((await drop(idB, tokB, 'note.txt', 'b')).status, 200)
  const stoppedB = await b.call('stop')
  assert.ok(!stoppedB.isError, stoppedB.content[0].text)
  assert.equal(fs.existsSync(path.join(DROPS, idB)), false, 'stop removes the drop folder of the session')
  assert.equal(fs.existsSync(path.join(SESSIONS, `${idB}.png`)), false, 'stop removes the PNG of the QR code')
  assert.equal(await status(urlB), 404, 'a stopped session is 404')
  await sleep(GRACE + 1000)
  assert.equal(await listening(asrPort), true, 'backends keep running while another session runs')
  assert.equal(await status(urlC), 200, 'the other session still works')
  console.log('ok: a stop with another session running keeps the daemon and the backends')

  // A session from a newer plugin brings a newer daemon: the running daemon exits, the newer copy starts,
  // and the session that runs registers again with it.
  const V2 = path.join(tmp, 'plugin-v2')
  fs.mkdirSync(path.join(V2, 'server'), { recursive: true })
  fs.symlinkSync(path.join(PLUGIN, 'node_modules'), path.join(V2, 'node_modules'))
  for (const f of ['voice.mjs', 'speech.mjs', 'page.html']) fs.copyFileSync(path.join(PLUGIN, 'server', f), path.join(V2, 'server', f))
  fs.writeFileSync(path.join(V2, 'server/daemon.mjs'),
    fs.readFileSync(path.join(PLUGIN, 'server/daemon.mjs'), 'utf8').replace(MARK, `const DAEMON_VERSION = ${VERSION + 1}`))
  const f = session(path.join(tmp, 'proj-phi'), path.join(V2, 'server/voice.mjs'))
  all.push(f)
  await f.init()
  const [old] = daemons()
  const sf = await f.call('start')
  assert.ok(!sf.isError, sf.content[0].text)
  assert.equal((await hello()).version, VERSION + 1, 'the newer daemon runs')
  assert.match(execFileSync(process.execPath, [WINGMAN_DAEMON, 'status', DATA]).toString(), new RegExp(`running, pid \\d+, version ${VERSION + 1}`), 'wingman-daemon status')
  await until('C registers again with the newer daemon', async () => (await hello()).sessions === 2)
  assert.equal(await status(urlC), 200, 'the URL of the older session works with the newer daemon')
  assert.equal(await status(URL_RE.exec(sf.content[0].text)[0]), 200, 'the URL of the newer session works')
  assert.ok(!daemons().includes(old), 'the older daemon exited')
  const [newer] = daemons()
  await sleep(1500)
  assert.deepEqual(daemons(), [newer], 'one daemon, and it stays: an older session starts the newest copy too')
  await until('the ASR backend runs again', async () => asrs().length === 1 && await listening(asrPort))
  assert.ok(!(await f.call('stop')).isError)
  console.log('ok: a session with a newer daemon replaces the older daemon; the older session registers again')

  // A backend that a person started with the exact configured command line: the daemon adopts it and stops it.
  // The TTS backend of the test has a different command line: it keeps running.
  assert.ok(!(await c.call('stop')).isError)
  await daemonGone('the last stop')
  assert.deepEqual(asrs(), [], 'the daemon stopped the ASR backend')
  byHand = spawn(asrCmd[0], asrCmd.slice(1), { stdio: 'ignore', detached: true })
  await until('the hand-started ASR backend listens', () => listening(asrPort))
  const stoppedAt = Date.now()
  assert.ok(!(await c.call('start')).isError)
  assert.ok(!(await c.call('stop')).isError)
  assert.deepEqual(sessionFiles(), [], 'sockets and url files removed, also those of the killed session')
  await daemonGone('the last stop')
  assert.ok(Date.now() - stoppedAt < GRACE + 3000, 'the daemon exits within the grace and the backend stop')
  assert.equal(await listening(port), false, 'port released')
  assert.equal(fs.existsSync(path.join(DATA, 'daemon.sock')), false, 'the control socket is removed')
  await until('the adopted ASR backend is stopped', async () => byHand.exitCode !== null || byHand.signalCode !== null)
  assert.equal(await listening(ttsPort), true, 'a backend with a different command line keeps running')
  console.log('ok: after the last stop and the grace, the daemon exits and stops the backends that run its commands')

  assert.ok(!(await c.call('start')).isError)
  await until('the daemon starts the ASR backend', () => listening(asrPort))
  c.child.stdin.end()  // Claude Code ends the server without the stop tool
  await endsClean(c, 'stdin end')
  console.log('ok: the server stops and exits when its client goes away')

  // No daemon runs, and a different program holds the port: its URL would reach that program.
  const other = net.createServer(s => s.destroy())
  await new Promise(resolve => other.listen(port, '127.0.0.1', resolve))
  const taken = await b.call('start')
  other.close()
  assert.equal(taken.isError, true, 'start fails when a different program holds the port')
  assert.match(taken.content[0].text, new RegExp(`port ${port} .*in use by another program`), 'the error names the port')
  assert.doesNotMatch(taken.content[0].text, /not wingman/, 'the holder can be wingman from another install')
  assert.deepEqual(sessionFiles(), [], 'a failed start leaves no files')
  assert.deepEqual(daemons(), [], 'no daemon stays')
  console.log('ok: start fails when a different program holds the port')

  // The port comes free a moment later, as when a daemon is in its exit: start binds it on a later try.
  const brief = net.createServer(s => s.destroy())
  await new Promise(resolve => brief.listen(port, '127.0.0.1', resolve))
  setTimeout(() => brief.close(), 200)
  const late = await b.call('start')
  assert.ok(!late.isError, late.content[0].text)
  assert.equal(await status(URL_RE.exec(late.content[0].text)[0]), 200, 'the page works after the later try')
  assert.ok(!(await b.call('stop')).isError)
  console.log('ok: start tries the port again before it fails')

  // A daemon in its exit has closed daemon.sock and still stops its backends, so it holds the port.
  // A session that starts now must get the next daemon, and the old daemon must not remove the socket of the next one.
  // A connect would restart the grace, so watch the socket file: the exit removes it first.
  await until('the daemon starts its exit', () => daemons().length === 1 && !fs.existsSync(path.join(DATA, 'daemon.sock')), GRACE + 3000)
  const next = await b.call('start')
  assert.ok(!next.isError, next.content[0].text)
  await sleep(1500)  // the old daemon ends its exit
  assert.equal(daemons().length, 1, 'one daemon')
  assert.ok(await hello(), 'the next daemon still answers on daemon.sock')
  const sd = await d.call('start')
  assert.ok(!sd.isError, sd.content[0].text)
  assert.equal((await hello()).sessions, 2, 'a further session registers with the next daemon')
  assert.ok(!(await d.call('stop')).isError)
  assert.ok(!(await b.call('stop')).isError)
  console.log('ok: a session that starts while a daemon exits gets the next daemon; its socket stays')

  // Two start calls at the same time: one session, and both calls get its URL.
  const [s1, s2] = await Promise.all([b.call('start'), b.call('start')])
  assert.ok(!s1.isError, s1.content[0].text)
  assert.equal(s2.content[0].text, s1.content[0].text, 'the second call gets the result of the first')
  assert.equal(sockets().length, 1, 'one socket')
  assert.ok(!(await b.call('stop')).isError)
  console.log('ok: two start calls at the same time make one session')

  // The daemon reads config.json when it starts: each check below that changes it waits for the daemon to exit.
  await daemonGone('before a config change')
  // A stop while start waits for a backend: the stop waits for the start, then ends the session, so no url file stays.
  // The TTS URL accepts connections and never answers, so the backend check waits for its 2 s timeout.
  const silent = net.createServer(() => {})
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve))
  const cfg0 = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')), cfgText0 = JSON.stringify(cfg0)
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ ...cfg0, tts: { ...cfg0.tts, url: `http://127.0.0.1:${silent.address().port}` } }))
  const starting = b.call('start')
  await sleep(1200)
  const stopping = b.call('stop')
  // The daemon exits while its check of the TTS URL still waits; the ASR backend makes its exit last past that wait.
  assert.match(execFileSync(process.execPath, [WINGMAN_DAEMON, 'stop', DATA]).toString(), /stopped/, 'wingman-daemon stop')
  const [cut, stopped] = await Promise.all([starting, stopping])
  fs.writeFileSync(path.join(DATA, 'config.json'), cfgText0)
  assert.ok(!cut.isError, `the start ends before the stop: ${cut.content[0].text}`)
  assert.ok(!stopped.isError, stopped.content[0].text)
  assert.deepEqual(sessionFiles(), [], 'no url file for a stopped session')
  await daemonGone('after the stop during start')
  silent.close()
  // The start registers again with the next daemon, which may start the backend: look only at the daemon that exited.
  const exiting = [...daemonLog().matchAll(/\[(\d+)\] exit requested/g)].at(-1)[1]
  assert.doesNotMatch(daemonLog(), new RegExp(`\\[${exiting}\\] tts: started`), 'a daemon in its exit starts no backend')
  assert.deepEqual(asrs(), [], 'no backend after the exit')
  console.log('ok: a stop during start leaves no url file; a daemon in its exit starts no backend')

  // The configured host is no longer an address of this machine (192.0.2.1 is for documentation only).
  const cfgText1 = fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ ...JSON.parse(cfgText1), host: '192.0.2.1' }))
  const gone = await b.call('start')
  fs.writeFileSync(path.join(DATA, 'config.json'), cfgText1)
  assert.equal(gone.isError, true, 'start fails when the host is not an address of this machine')
  assert.match(gone.content[0].text, /192\.0\.2\.1.*\/wingman:init/, 'the error names the host and points to /wingman:init')
  assert.deepEqual(sessionFiles(), [], 'a failed start leaves no files')
  assert.deepEqual(daemons(), [], 'no daemon stays')
  console.log('ok: start explains a host that is not an address of this machine')

  // A server certificate that expires within 30 days: start says so and points to /wingman:init.
  const cfgPath = path.join(DATA, 'config.json'), cfgText = fs.readFileSync(cfgPath, 'utf8'), short = path.join(tmp, 'short')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=short',
    '-keyout', `${short}-key.pem`, '-out', `${short}.pem`], { stdio: 'ignore' })
  const cfg = JSON.parse(cfgText)
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tls: { ...cfg.tls, cert: `${short}.pem`, key: `${short}-key.pem` } }))
  const expiring = await b.call('start')
  fs.writeFileSync(cfgPath, cfgText)
  assert.ok(!expiring.isError, expiring.content[0].text)
  assert.match(expiring.content[0].text, /certificate expires .*\/wingman:init/, 'start reports a certificate that expires soon')
  // config.json changed back while this daemon runs: a session that starts now is told.
  const changed = await d.call('start')
  assert.match(changed.content[0].text, /changed after the wingman daemon started/, 'start reports a config change that the daemon does not use yet')
  assert.ok(!(await d.call('stop')).isError)
  assert.ok(!(await b.call('stop')).isError)
  await daemonGone('after the short certificate')
  console.log('ok: start reports a server certificate that expires soon, and a config change')

  // config.json `self`: how the session refers to itself. The session reads it at each start.
  for (const [self, want] of [['model', 'your model name (for example Opus or Sonnet)'], ['Wingman', 'Wingman']]) {
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, self }))
    const r = await d.call('start')
    fs.writeFileSync(cfgPath, cfgText)
    assert.ok(r.content[0].text.split('\n').includes(`Refer to yourself as: ${want}.`), `self ${self}: ${r.content[0].text}`)
    assert.ok(!(await d.call('stop')).isError)
  }
  console.log('ok: start gives how the session refers to itself')

  // A stream through the daemon ends when its upstream ends: the page learns that the session or the TTS stream is gone.
  assert.ok(!(await b.call('start')).isError)
  const [, idD, tokD] = URL_RE.exec((await d.call('start')).content[0].text)
  const evD = stream(`${base}/${idD}/events?t=${tokD}`)
  await until('the events of D open through the daemon', () => evD.status === 200)
  await fetch(`http://127.0.0.1:${ttsPort}/mode?s=${idD}&audio=die`, { method: 'POST' })
  const auD = stream(`${base}/${idD}/audio?t=${tokD}`)
  await until('the TTS stream breaks: the audio stream of the page ends', () => auD.closed, 3000)
  await fetch(`http://127.0.0.1:${ttsPort}/mode?s=${idD}&audio=500`, { method: 'POST' })
  assert.equal(await status(`${base}/${idD}/audio?t=${tokD}`), 502, 'a TTS error is an error status, not audio')
  assert.ok(!(await d.call('stop')).isError)
  await until('D stops: its events stream through the daemon ends', () => evD.closed, 3000)
  assert.ok(!(await b.call('stop')).isError)
  console.log('ok: a stream through the daemon ends when its upstream ends')

  // A backend that ends by itself: the daemon starts it again. After 6 ends in 5 minutes it gives up, and the page shows an error.
  const [, idR, tokR] = URL_RE.exec((await d.call('start')).content[0].text)
  await until('the ASR backend listens', () => listening(asrPort))
  // First a new daemon, which adopts the running ASR backend: an adopted backend is watched too.
  const [dOld] = daemons()
  process.kill(dOld, 'SIGKILL')
  await until('a new daemon, and the session registered again', async () => daemons().length === 1 && !daemons().includes(dOld) && (await hello())?.sessions === 1)
  await sleep(500)  // the check of the backends after the register
  const evR = sse(`${base}/${idR}/events?t=${tokR}`)
  let pid = asrs()[0]
  process.kill(pid, 'SIGKILL')
  await until('the daemon starts the ASR backend again', async () => asrs().length === 1 && asrs()[0] !== pid && await listening(asrPort))
  assert.equal((await request(`${base}/${idR}/utt?t=${tokR}`, { method: 'POST', body: 'RIFF' })).status, 204, '/utt works again')
  for (let i = 2; i <= 6; i++) {
    pid = asrs()[0]
    process.kill(pid, 'SIGKILL')
    if (i < 6) await until(`start ${i} of the ASR backend`, () => asrs().length === 1 && asrs()[0] !== pid)
  }
  await until('the page gets an error', () => evR.data().some(e => e.kind === 'error' && /^asr: the backend ended again after 5 restarts in 5 minutes, /.test(e.text)))
  await sleep(2500)
  assert.deepEqual(asrs(), [], 'the daemon does not start the backend again after it gave up')
  evR.req.destroy()
  assert.ok(!(await d.call('stop')).isError)
  await daemonGone('after the restarts')
  // The backend that the exit stops is not started again.
  assert.ok(!(await d.call('start')).isError)
  await until('the ASR backend runs', () => asrs().length === 1)
  assert.ok(!(await d.call('stop')).isError)
  await daemonGone('after the stop')
  await sleep(1500)
  assert.deepEqual(asrs(), [], 'no backend starts again after the exit of the daemon')
  console.log('ok: the daemon starts a backend again that ended by itself, and gives up after 6 ends')

  // Rule 15 of daemon.mjs (tools/wingman/tla/Restart.tla, #146): a restart timer whose watched object was replaced starts
  // nothing. The ASR backend here ends 500 ms after its start without a listen, as a backend that cannot bind its port.
  // The daemon of this test waits 3 s before each restart. So the reload apply below, with no change, starts its own
  // process about 3 s before the first timer fires. That process also ends. Without rule 15, the first timer then starts
  // one more process, in a second restart chain (measured: this test fails with the daemon.mjs of version 8).
  const dieCmd = [process.execPath, '-e', 'setTimeout(() => process.exit(1), 500)', tmp]  // tmp: the cleanup finds it
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { ...cfg.asr, command: dieCmd } }))
  const h = session(path.join(tmp, 'proj-eta'), undefined, undefined, { WINGMAN_BACKOFF_MS: '3000' })
  all.push(h)
  await h.init()
  const logFrom = daemonLog().length, logNow = () => daemonLog().slice(logFrom)
  assert.ok(!(await h.call('start')).isError)
  await until('the first restart timer waits', () => /asr: backend group \d+ ended; start it again in 3000 ms/.test(logNow()), 5000)
  const [, groupA] = /asr: backend group (\d+) ended; start it again/.exec(logNow())
  const chained = await h.call('reload', { apply: true })
  assert.ok(!chained.isError, chained.content[0].text)
  const starts = () => [...new Set([...logNow().matchAll(/asr: started \(pid (\d+)\)/g)].map(m => m[1]))]  // a timer logs each start twice
  assert.equal(starts().length, 2, `the apply starts the ASR backend: ${logNow()}`)
  const stale = `asr: no restart for backend group ${groupA}: it is no longer the watched backend`
  await until('the first timer fires', () => logNow().includes(stale) || starts().length > 2, 6000)
  assert.ok(logNow().includes(stale) && starts().length === 2, `the first timer starts nothing:\n${logNow()}`)
  // The one chain that is left still restarts: the timer of the apply's object starts the backend again.
  await until('the timer of the new object starts the backend again', () => starts().length === 3, 8000)
  fs.writeFileSync(cfgPath, cfgText)
  assert.ok(!(await h.call('reload', { apply: true })).isError)
  assert.ok(!(await h.call('stop')).isError)
  await daemonGone('after the restart chain')
  console.log('ok: a restart timer whose backend a reload started again starts nothing: one restart chain')

  // The ASR backend starts after the TTS backend answers (ttsFirst in daemon.mjs): a vLLM ASR backend that measures the
  // free GPU memory while a TTS model loads stops. The start does not wait for it; a reload that starts both does the same.
  const [asrPortT, ttsPortT] = [await freePort(), await freePort()]
  const asrCmdT = backend('asr', asrPortT), ttsCmdT = backend('tts', ttsPortT, '3000')
  const procsOf = cmd => procs().filter(p => p.args === cmd.join(' ')).map(p => p.pid)
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${asrPortT}/`, command: asrCmdT }, tts: { url: `http://127.0.0.1:${ttsPortT}`, command: ttsCmdT } }))
  const t = session(path.join(tmp, 'proj-tau'), undefined, undefined, { WINGMAN_TTS_FIRST_MS: '6000' })
  all.push(t)
  await t.init()
  const tStart = await t.call('start')
  assert.ok(!tStart.isError, tStart.content[0].text)
  assert.match(tStart.content[0].text, /tts: started/, 'the start starts the TTS backend')
  assert.match(tStart.content[0].text, /asr: starts when the TTS backend answers/, 'the start does not wait for the TTS model')
  assert.deepEqual(procsOf(asrCmdT), [], 'no ASR backend while the TTS backend loads')
  await until('the ASR backend starts', () => procsOf(asrCmdT).length === 1, 10000)
  assert.ok(await listening(ttsPortT), 'the ASR backend starts after the TTS backend answers')
  // A reload that starts both: the new TTS backend loads for 3 s, and the reload answers before it.
  const ttsCmdT2 = backend('tts', ttsPortT, '3000', 'second'), asrCmdT2 = backend('asr', asrPortT, '0', 'second')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${asrPortT}/`, command: asrCmdT2 }, tts: { url: `http://127.0.0.1:${ttsPortT}`, command: ttsCmdT2 } }))
  const tReload = await t.call('reload', { apply: true })
  assert.ok(!tReload.isError, tReload.content[0].text)
  assert.match(tReload.content[0].text, /asr: starts when the TTS backend answers/, 'the reload does not wait for the TTS model')
  assert.deepEqual(procsOf(asrCmdT2), [], 'no new ASR backend while the new TTS backend loads')
  await until('the new ASR backend starts', () => procsOf(asrCmdT2).length === 1, 15000)
  assert.ok(await listening(ttsPortT), 'the new ASR backend starts after the new TTS backend answers')
  // A reload that changes only the TTS backend: the ASR backend runs, so no note says that it starts later.
  const ttsCmdT3 = backend('tts', ttsPortT, '3000', 'third'), withTts = tts => JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${asrPortT}/`, command: asrCmdT2 }, tts: { url: `http://127.0.0.1:${ttsPortT}`, command: tts } })
  fs.writeFileSync(cfgPath, withTts(ttsCmdT3))
  const onlyTts = await t.call('reload', { apply: true })
  assert.ok(!onlyTts.isError, onlyTts.content[0].text)
  assert.doesNotMatch(onlyTts.content[0].text, /asr: starts when/, 'the ASR backend runs: no note that it starts later')
  assert.equal(procsOf(asrCmdT2).length, 1, 'the ASR backend keeps running')
  // A TTS backend that never answers: the ASR backend starts at the limit of the wait (WINGMAN_TTS_FIRST_MS, 6 s here).
  const ttsNever = backend('tts', ttsPortT, '600000', 'never'), asrCmdT3 = backend('asr', asrPortT, '0', 'third')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${asrPortT}/`, command: asrCmdT3 }, tts: { url: `http://127.0.0.1:${ttsPortT}`, command: ttsNever } }))
  const neverFrom = daemonLog().length, never = await t.call('reload', { apply: true })
  assert.match(never.content[0].text, /asr: starts when the TTS backend answers/, never.content[0].text)
  const tNever = Date.now()
  await until('the ASR backend starts at the limit of the wait', () => procsOf(asrCmdT3).length === 1, 15000)
  assert.ok(Date.now() - tNever > 3000, `the ASR backend waited ${Date.now() - tNever} ms, not the limit`)
  assert.match(daemonLog().slice(neverFrom), /asr: the TTS backend did not answer in 6 s/)
  // No ASR command (an ASR server of its own): a start does not wait for the TTS backend. The TTS backend never
  // answers, so a start that waits writes "did not answer" before it answers: no timing in this check.
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${asrPortT}/` }, tts: { url: `http://127.0.0.1:${ttsPortT}`, command: backend('tts', ttsPortT, '600000', 'fifth') } }))
  assert.ok(!(await t.call('reload', { apply: true })).isError)
  const u = session(path.join(tmp, 'proj-upsilon'))
  all.push(u)
  await u.init()
  const uFrom = daemonLog().length, uStart = await u.call('start')
  assert.ok(!uStart.isError, uStart.content[0].text)
  assert.doesNotMatch(daemonLog().slice(uFrom), /the TTS backend did not answer/, 'a start with no ASR command does not wait for the TTS backend')
  assert.doesNotMatch(uStart.content[0].text, /asr: starts when/, uStart.content[0].text)
  assert.ok(!(await u.call('stop')).isError)
  fs.writeFileSync(cfgPath, cfgText)
  assert.ok(!(await t.call('stop')).isError)
  await daemonGone('after the TTS-first start')
  console.log('ok: the ASR backend starts after the TTS backend answers, at a start and at a reload, and neither waits for it; not when it runs or has no command; at the limit when the TTS backend never answers')

  // The ready state (#176): the daemon sends the full state of the ASR and the TTS backend, and the session gives it to
  // the page as the SSE event ready. Not in the history: a new /events connection gets the state of now, one event.
  const [asrPortR, ttsPortR, asrPortG, asrPortF] = [await freePort(), await freePort(), await freePort(), await freePort()]
  const urlOf = p => `http://127.0.0.1:${p}`
  const READY_ENV = { WINGMAN_READY_MS: '500', WINGMAN_READY_UP_MS: '1000' }  // the defaults are 2 s and 30 s
  const readyOf = ev => ev.readies()
  const tagsOf = (ev, name) => readyOf(ev).map(e => e[name]?.tag).filter((t, i, all) => t !== all[i - 1])
  const withCfg = (asr, tts) => fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr, tts }))
  withCfg({ url: urlOf(asrPortR), command: backend('asr', asrPortR, '2500') }, { url: urlOf(ttsPortR), command: backend('tts', ttsPortR, '1500') })
  // A long interval while both are up: a lamp that changes back within it comes from a check that a change started.
  const r1 = session(path.join(tmp, 'proj-rho'), undefined, undefined, { ...READY_ENV, WINGMAN_READY_UP_MS: '60000' })
  all.push(r1)
  await r1.init()
  const [, idR1, tokR1] = URL_RE.exec((await r1.call('start')).content[0].text)
  const evR1 = sse(`${base}/${idR1}/events?t=${tokR1}`)
  await until('both backends are up in the ready event', () => readyOf(evR1).at(-1)?.asr?.tag === 'up' && readyOf(evR1).at(-1)?.tts?.tag === 'up', 15000)
  assert.deepEqual(readyOf(evR1)[0].asr, { tag: 'off' }, 'the register reply gives the state: the ASR waits for the TTS backend')
  assert.deepEqual(tagsOf(evR1, 'asr'), ['off', 'starting', 'up'], 'the ASR goes off, starting, up')
  assert.ok(tagsOf(evR1, 'tts').at(-1) === 'up' && !tagsOf(evR1, 'tts').includes('failed'), `the TTS backend goes starting, up: ${tagsOf(evR1, 'tts')}`)
  const evR2 = sse(`${base}/${idR1}/events?t=${tokR1}`)
  await until('a new connection gets the ready event', () => readyOf(evR2).length >= 1)
  await sleep(300)
  assert.deepEqual(readyOf(evR2).map(({ kind, asr, tts }) => ({ kind, asr, tts })), [{ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'up' } }], 'one event with the state of now, not the history of states')
  evR2.req.destroy()
  // A watched backend ends while both are up: the end shows, and the restarted backend shows up again before the next
  // slow check. The check that sees the end sets the next one to the short interval.
  const fromE = readyOf(evR1).length
  process.kill(procs().find(p => p.args === backend('asr', asrPortR, '2500').join(' ')).pid, 'SIGKILL')
  await until('the restarted ASR is up again', () => readyOf(evR1).length > fromE + 1 && readyOf(evR1).at(-1).asr.tag === 'up', 20000)
  assert.ok(readyOf(evR1).slice(fromE).some(e => e.asr.tag === 'starting'), `the end of the ASR shows: ${tagsOf(evR1, 'asr')}`)
  // A reload that restarts the TTS backend: its lamp leaves up at once, and comes back.
  const fromT = readyOf(evR1).length
  withCfg({ url: urlOf(asrPortR), command: backend('asr', asrPortR, '2500') }, { url: urlOf(ttsPortR), command: backend('tts', ttsPortR, '1600') })
  assert.ok(!(await r1.call('reload', { apply: true })).isError)
  await until('the restarted TTS backend leaves up', () => readyOf(evR1).slice(fromT).some(e => e.tts.tag !== 'up'), 3000)
  await until('the restarted TTS backend is up again', () => readyOf(evR1).at(-1).tts.tag === 'up', 20000)
  // A backend that the daemon did not start or adopt (another command line) answers, then ends. Nothing restarts it: failed.
  const foreignAsr = spawn(process.execPath, backend('asr', asrPortF, '0', 'foreign').slice(1), { stdio: 'ignore', detached: true })
  await until('the foreign ASR backend listens', () => listening(asrPortF))
  assert.ok(!(await r1.call('stop')).isError)
  evR1.req.destroy()
  await daemonGone('before the foreign backend')
  withCfg({ url: urlOf(asrPortF), command: backend('asr', asrPortF, '0') }, { url: urlOf(ttsPort) })
  const r2 = session(path.join(tmp, 'proj-sigma'), undefined, undefined, READY_ENV)
  all.push(r2)
  await r2.init()
  const [, idR2, tokR2] = URL_RE.exec((await r2.call('start')).content[0].text)
  const evF = sse(`${base}/${idR2}/events?t=${tokR2}`)
  await until('the foreign backend is up', () => readyOf(evF).at(-1)?.asr?.tag === 'up')
  assert.deepEqual(asrs(), [], 'the daemon did not start or adopt it')
  process.kill(-foreignAsr.pid, 'SIGKILL')
  await until('the ended backend that nobody restarts is failed', () => readyOf(evF).at(-1)?.asr?.tag === 'failed', 8000)
  assert.equal(readyOf(evF).at(-1).tts.tag, 'up', 'the other backend is still up')
  assert.ok(!(await r2.call('stop')).isError)
  evF.req.destroy()
  await daemonGone('after the foreign backend')
  // The give-up: a backend that ends at once, over and over. After the restarts the state is failed, not starting.
  withCfg({ url: urlOf(asrPortG), command: [process.execPath, '-e', 'setTimeout(() => process.exit(1), 100)', tmp] }, { url: urlOf(ttsPort) })
  const r3 = session(path.join(tmp, 'proj-phi'), undefined, undefined, READY_ENV)
  all.push(r3)
  await r3.init()
  const [, idR3, tokR3] = URL_RE.exec((await r3.call('start')).content[0].text)
  const evG = sse(`${base}/${idR3}/events?t=${tokR3}`)
  await until('the ASR is failed after the give-up', () => readyOf(evG).at(-1)?.asr?.tag === 'failed', 15000)
  assert.ok(tagsOf(evG, 'asr').includes('starting') || tagsOf(evG, 'asr')[0] === 'failed', `the ASR was starting before it failed: ${tagsOf(evG, 'asr')}`)
  assert.match(daemonLog(), /asr: the backend ended again after 5 restarts/)
  assert.ok(!(await r3.call('stop')).isError)
  evG.req.destroy()
  await daemonGone('after the give-up')
  // A command that does not start: failed, not off.
  withCfg({ url: urlOf(asrPortG), command: [path.join(tmp, 'no-such-command')] }, { url: urlOf(ttsPort) })
  const r4 = session(path.join(tmp, 'proj-chi'), undefined, undefined, READY_ENV)
  all.push(r4)
  await r4.init()
  const [, idR4, tokR4] = URL_RE.exec((await r4.call('start')).content[0].text)
  const evN = sse(`${base}/${idR4}/events?t=${tokR4}`)
  await until('the ASR is failed when its command does not start', () => readyOf(evN).at(-1)?.asr?.tag === 'failed', 5000)
  assert.ok(!(await r4.call('stop')).isError)
  evN.req.destroy()
  await daemonGone('after the command that does not start')
  // A venv whose python links to a removed Python: no spawn, and the note names the link and the version.
  const lostVenv = path.join(tmp, 'lost-venv')
  fs.mkdirSync(path.join(lostVenv, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(lostVenv, 'pyvenv.cfg'), 'home = /usr/bin\nversion = 3.12.3\n')  // as python -m venv writes it
  const lostPy = path.join(lostVenv, 'bin', 'python'), lostTarget = path.join(tmp, 'removed-python3.12')
  fs.symlinkSync(lostTarget, lostPy)
  fs.symlinkSync('python', path.join(lostVenv, 'bin', 'python3'))  // a chain: the note names its missing end
  const lostCmd = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', path.join(lostVenv, 'bin', 'python3')]
  withCfg({ url: urlOf(asrPortG), command: lostCmd }, { url: urlOf(ttsPort) })
  const r5 = session(path.join(tmp, 'proj-psi'), undefined, undefined, READY_ENV)
  all.push(r5)
  await r5.init()
  const startLost = (await r5.call('start')).content[0].text
  const [, idR5, tokR5] = URL_RE.exec(startLost)
  const evV = sse(`${base}/${idR5}/events?t=${tokR5}`)
  await until('the ASR is failed when an argument links to a missing file', () => readyOf(evV).at(-1)?.asr?.tag === 'failed', 5000)
  const lostNote = `asr: wingman does not start the backend. ${path.join(lostVenv, 'bin', 'python3')} links to ${lostTarget}, which does not exist. It is the Python of the venv ${lostVenv}, which needs Python 3.12. Run \`uv python install 3.12\` and \`uv venv --allow-existing --managed-python --python 3.12 ${lostVenv}\``
  assert.ok(startLost.includes(lostNote), `the start reply names the link, the version and the repair:\n${startLost}`)
  assert.ok(!procs().some(p => p.args === lostCmd.join(' ')), 'no backend process with the broken link')
  assert.ok(!(await r5.call('stop')).isError)
  evV.req.destroy()
  await daemonGone('after the broken link')
  // The incident: the TTS backend never answers, so the ASR would wait 120 s for it. A broken link does not wait.
  fs.writeFileSync(path.join(lostVenv, 'pyvenv.cfg'), 'home = /usr/bin\nversion_info = 3.12.3\n')  // as uv writes it
  const ttsSilent = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', 'silent-tts']
  const directCmd = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', lostPy]
  withCfg({ url: urlOf(asrPortG), command: directCmd }, { url: urlOf(await freePort()), command: ttsSilent })
  const r6 = session(path.join(tmp, 'proj-omega'), undefined, undefined, { ...READY_ENV, WINGMAN_TTS_FIRST_MS: '60000' })
  all.push(r6)
  await r6.init()
  const waitFrom = Date.now()
  const startWait = (await r6.call('start')).content[0].text
  const directNote = lostNote.replace(`${path.join(lostVenv, 'bin', 'python3')} links`, `${lostPy} links`)
  assert.ok(startWait.includes(directNote), `with a TTS backend that does not answer, the start reply still names the broken link:\n${startWait}`)
  assert.ok(Date.now() - waitFrom < 15000, `the start reply does not wait for the TTS backend: ${Date.now() - waitFrom} ms`)
  assert.ok(!(await r6.call('stop')).isError)
  await daemonGone('after the broken ASR link with a silent TTS backend')
  // The two commands exchanged: the TTS backend cannot start, so the ASR backend does not wait for it.
  const asrPortL = await freePort(), asrCmdL = backend('asr', asrPortL, '0', 'broken-tts')
  withCfg({ url: `${urlOf(asrPortL)}/`, command: asrCmdL }, { url: urlOf(await freePort()), command: directCmd })
  const r7 = session(path.join(tmp, 'proj-alpha2'), undefined, undefined, { ...READY_ENV, WINGMAN_TTS_FIRST_MS: '60000' })
  all.push(r7)
  await r7.init()
  const startTtsLost = (await r7.call('start')).content[0].text
  assert.ok(startTtsLost.includes(directNote.replace('asr:', 'tts:')), `the start reply names the broken link of the TTS command:\n${startTtsLost}`)
  assert.doesNotMatch(startTtsLost, /asr: starts when the TTS backend answers/, 'the ASR backend does not wait for a TTS backend that cannot start')
  await until('the ASR backend starts with a broken TTS link', () => procsOf(asrCmdL).length === 1, 10000)
  assert.ok(!(await r7.call('stop')).isError)
  fs.writeFileSync(cfgPath, cfgText)
  await daemonGone('after the ready tests')
  console.log('ok: the ready state: in the register reply and in /events of a new page, off to starting to up, back to up soon after an end or a reload, failed for a backend that nobody restarts, failed after the give-up, failed for a command that does not start, failed with no spawn for a venv whose python link is broken, its note in the start reply also when the TTS backend does not answer, and an ASR backend that starts at once when the TTS command has the broken link')

  // Rule 15, the register race (Restart.tla with Regs = 1): a session that registers during the await of answers() in
  // the ensure of a restart timer. The ASR URL here goes to a server that accepts each connection and never answers,
  // so each answers() takes its 2 s timeout. The first timer fires 3 s after its log line, at T. The second session
  // registers so that its own ensure spawns at about T + 0.85 s, and the test fails if the spawn is not between T and
  // T + 1.5 s. That process ends 300 ms after its start, plus the startup of Node. The first timer resumes at T + 2 s.
  // With the check before the await (daemon.mjs version 9), it then starts a third process. A later spawn by the
  // register could still run at T + 2 s: a version 9 timer would then adopt it and pass this test.
  const hole = net.createServer(() => {}).listen(0, '127.0.0.1')
  await new Promise(r => hole.once('listening', r))
  const quickDie = [process.execPath, '-e', 'setTimeout(() => process.exit(1), 300)', tmp]
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { url: `http://127.0.0.1:${hole.address().port}/`, command: quickDie } }))
  const k = session(path.join(tmp, 'proj-kappa'))
  all.push(k)
  await k.init()
  const regFrom = daemonLog().length, regLog = () => daemonLog().slice(regFrom)
  assert.ok(!(await h.call('start')).isError)
  await until('the first restart timer waits', () => /asr: backend group \d+ ended; start it again in 3000 ms/.test(regLog()), 8000)
  const [, setAt, groupR] = /^(\S+) \[\d+\] asr: backend group (\d+) ended; start it again/m.exec(regLog())
  const fireAt = Date.parse(setAt) + 3000
  await sleep(fireAt - 1150 - Date.now())  // the register's answers() ends about 0.85 s after T
  const joinedK = k.call('start')
  const regStarts = () => [...regLog().matchAll(/^(\S+) \[\d+\] asr: started \(pid (\d+)\)$/gm)].map(m => ({ at: Date.parse(m[1]), pid: m[2] }))
  const skipped = `asr: no restart for backend group ${groupR}: it is no longer the watched backend`
  await until('the first timer resumes', () => regLog().includes(skipped) || regStarts().length > 2, 8000)
  assert.ok(!(await joinedK).isError)
  const [, byReg] = regStarts()
  assert.ok(byReg && byReg.at > fireAt && byReg.at < fireAt + 1500, `the register starts the backend inside the window of the race:\n${regLog()}`)
  assert.ok(regLog().includes(skipped) && regStarts().length === 2, `the first timer starts nothing:\n${regLog()}`)
  // With rule 15, the timer logs the skip after its 2 s answers(). A check when the timer fires logs it at T.
  // 50 ms: the rounding of the timers. Limit: the test sees only the time that the timer was set for, not when its
  // callback starts. If the callback starts more than about 2 s late, a check when the timer fires also passes this
  // assert. Restart.tla (Guard "fire") covers that case.
  const skippedAt = Date.parse(regLog().split('\n').find(l => l.endsWith(skipped)).split(' ')[0])
  assert.ok(skippedAt >= fireAt + 2000 - 50, `the timer checks after its answers(), not when it fires:\n${regLog()}`)
  await until('the timer of the register\'s object starts the backend again', () => regStarts().length === 3, 10000)
  fs.writeFileSync(cfgPath, cfgText)
  assert.ok(!(await h.call('reload', { apply: true })).isError)
  for (const s of [h, k]) assert.ok(!(await s.call('stop')).isError)
  hole.close()
  await daemonGone('after the register race')
  console.log('ok: a restart timer whose backend a register started again during its await starts nothing')

  // Rule 15 counts only a spawn by a restart timer. Here the timer adopts a process that a person started while the
  // timer waited. The count shows in the wait of the next restart: 1500 ms when it is 0, 6000 ms when it is 1.
  const m = session(path.join(tmp, 'proj-mu'), undefined, undefined, { WINGMAN_BACKOFF_MS: '1500,6000' })
  all.push(m)
  await m.init()
  const adoptFrom = daemonLog().length, adoptLog = () => daemonLog().slice(adoptFrom)
  assert.ok(!(await m.call('start')).isError)
  await until('the ASR backend runs', async () => asrs().length === 1 && await listening(asrPort))
  process.kill(asrs()[0], 'SIGKILL')
  await until('the restart timer waits', () => /asr: backend group \d+ ended; start it again in 1500 ms/.test(adoptLog()))
  const hand = spawn(asrCmd[0], asrCmd.slice(1), { stdio: 'ignore', detached: true })
  await sleep(2500)  // the timer fires 1500 ms after its log line and adopts the process
  assert.deepEqual(asrs(), [hand.pid], `the daemon starts no process of its own:\n${adoptLog()}`)
  assert.equal([...adoptLog().matchAll(/asr: started \(pid \d+\)$/gm)].length, 1, `only the start of the session spawned:\n${adoptLog()}`)
  hand.kill('SIGKILL')
  await until('the adopted process is restarted', () => new RegExp(`asr: backend group ${hand.pid} ended; start it again in \\d+ ms`).test(adoptLog()))
  assert.match(adoptLog(), new RegExp(`asr: backend group ${hand.pid} ended; start it again in 1500 ms`), `an adopt is not counted:\n${adoptLog()}`)
  assert.ok(!(await m.call('stop')).isError)
  await daemonGone('after the adopt')
  console.log('ok: a restart timer that adopts a process started by hand does not count it')

  // tts.api "openai": the session talks to the speech server itself. The speech of a reply goes to POST /v1/audio/speech,
  // the page gets its PCM with the rate in a header, and a barge-in closes the open request.
  const speechReqs = []
  const speechServer = http.createServer((req, res) => {
    if (req.url === '/v1/audio/voices') { res.end(JSON.stringify({ voices: ['default'], uploaded_voices: [{ name: 'up1' }] })); return }
    if (req.method !== 'POST') { res.writeHead(404).end(); return }  // the daemon checks the URL of the TTS backend with a GET (#176)
    let raw = ''
    req.on('data', c => raw += c).on('end', () => {
      const rec = { path: req.url, body: JSON.parse(raw), closed: false }
      speechReqs.push(rec)
      res.writeHead(200)
      if (rec.body.input === 'slow') { const i = setInterval(() => res.write(Buffer.alloc(200, 1)), 50); res.on('close', () => { clearInterval(i); rec.closed = true }); return }
      res.end(Buffer.from([1, 2, 3, 4]))
    })
  })
  await new Promise(resolve => speechServer.listen(0, '127.0.0.1', resolve))
  const speechUrl = `http://127.0.0.1:${speechServer.address().port}`
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { api: 'nope', url: speechUrl } }))
  const nope = await d.call('start')
  assert.equal(nope.isError, true, 'start refuses an unknown tts.api')
  assert.match(nope.content[0].text, /tts\.api/, 'the error names tts.api')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { api: 'openai', url: speechUrl, rate: 22050, request: { voice: 'v' } } }))
  const [, idO, tokO] = URL_RE.exec((await d.call('start')).content[0].text)
  const capsO = (await d.call('reload')).content[0].text
  assert.match(capsO, /^TTS voices on the server: up1\. Built-in names: default\.$/m, capsO)
  assert.match(capsO, /^TTS languages: not given/m, capsO)
  fs.writeFileSync(cfgPath, cfgText)
  // No page is open yet: no request goes to the speech server (#145).
  const unheardO = await d.call('reply', { text: 'x', speech: 'nobody' })
  assert.match(unheardO.content[0].text, /^sent\nTTS: no page listens/, 'the reply result says that the speech was not made')
  await sleep(500)
  assert.equal(speechReqs.length, 0, 'with no page, the speech does not go to the speech server')
  const evO = sse(`${base}/${idO}/events?t=${tokO}`)
  await until('the event stream of the page opens', () => evO.text.includes(': open'))
  const auO = { headers: null, bytes: [] }
  auO.req = https.get(`${base}/${idO}/audio?t=${tokO}`, { ca: CA }, res => { auO.headers = res.headers; res.on('data', c => auO.bytes.push(...c)) })
  auO.req.on('error', () => {})
  await until('the audio stream of the page opens', () => auO.headers)
  assert.equal(auO.headers['x-wingman-rate'], '22050', 'the page gets the rate of the speech server')
  assert.ok(!(await d.call('reply', { text: 'x', speech: 'hello' })).isError)
  await until('the speech reaches the page', () => auO.bytes.join(',').includes('1,2,3,4'))
  assert.deepEqual(speechReqs.map(r => [r.path, r.body.input, r.body.voice, r.body.response_format]), [['/v1/audio/speech', 'hello', 'v', 'pcm']])
  assert.ok(!(await d.call('reply', { text: 'x', speech: 'slow' })).isError)
  await until('the slow speech starts', () => speechReqs.length === 2)
  // A reload that does not change tts keeps the speech client: the speech goes on.
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'Japanese', tts: { api: 'openai', url: speechUrl, rate: 22050, request: { voice: 'v' } } }))
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  fs.writeFileSync(cfgPath, cfgText)
  await sleep(500)
  assert.equal(speechReqs[1].closed, false, 'a reload of the language does not end the speech')
  assert.equal((await request(`${base}/${idO}/stop?t=${tokO}`, { method: 'POST' })).status, 204)
  await until('the barge-in closes the open request', () => speechReqs[1].closed, 3000)
  auO.req.destroy()
  // The daemon starts again and reads config.json again: tts.api is gone now. The session follows the config of
  // the new daemon, so its page gets the stream of the /say contract, and a reply no longer reaches the speech server.
  const [dO] = daemons()
  process.kill(dO, 'SIGKILL')
  await until('the killed daemon is gone', () => !daemons().includes(dO))
  await until('the session registers again', async () => listening(port) && (await hello())?.sessions === 1)
  const auS = https.get(`${base}/${idO}/audio?t=${tokO}`, { ca: CA }).on('error', () => {})
  await until('after the daemon restart, the audio stream of the page comes from the /say server', async () => (await ttsLog()).audio.includes(idO))
  // The event stream of the page broke with the daemon: a page connects again.
  const evS = sse(`${base}/${idO}/events?t=${tokO}`)
  await until('the event stream of the page opens again', () => evS.text.includes(': open'))
  assert.equal((await d.call('reply', { text: 'x', speech: 'after' })).content[0].text, 'sent')
  const saidO = async () => (await ttsLog()).said.filter(x => x.s === idO).map(x => x.text)
  await until('with a page, the speech goes to the /say server', async () => (await saidO()).length)
  assert.deepEqual(await saidO(), ['after'])
  assert.equal(speechReqs.length, 2, 'after the daemon restart, a reply does not go to the speech server')
  // A /say answer that is not 2xx (#184): the page gets an error line, and later speech still goes out.
  assert.equal((await d.call('reply', { text: 'x', speech: 'SAY-500' })).content[0].text, 'sent')
  await until('the page gets an error line for the failed /say', () => evS.data().some(e => e.kind === 'error' && e.text === 'TTS: /say answered 500'))
  // The body of that answer does not end: the status is the whole answer, so the session closes the connection.
  await until('the session closes the /say connection', async () => (await ttsLog()).cut === 1, 4000)
  // Speech that is not text is refused, and the server lives: req.end() throws for it, and an unhandled rejection ends Node.
  const notText = await d.call('reply', { text: 'x', speech: 42 })
  assert.equal(notText.isError, true, 'a number as speech is refused')
  assert.match(notText.content[0].text, /speech is not text/)
  assert.equal((await d.call('reply', { text: 'x', speech: 'still here' })).content[0].text, 'sent')
  await until('the speech after a refused reply goes to the /say server', async () => (await saidO()).includes('still here'))
  // A URL that http.request refuses: start and a reload refuse it, but a daemon that starts again gives it to the
  // session with no check. The request throws, the page gets an error line, and the server lives.
  const cfgSay = fs.readFileSync(cfgPath, 'utf8')
  const relinked = async what => {
    const [pid] = daemons()
    process.kill(pid, 'SIGKILL')
    await until(`the killed daemon is gone (${what})`, () => !daemons().includes(pid))
    await until(`the session registers again (${what})`, async () => listening(port) && (await hello())?.sessions === 1)
    const ev = sse(`${base}/${idO}/events?t=${tokO}`)
    await until(`the event stream of the page opens again (${what})`, () => ev.text.includes(': open'))
    return ev
  }
  fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(cfgSay), tts: { ...JSON.parse(cfgSay).tts, url: 'https://127.0.0.1:1' } }))
  const evT = await relinked('an https URL')
  assert.equal((await d.call('reply', { text: 'x', speech: 'thrown' })).content[0].text, 'sent')
  await until('the page gets an error line for the request that throws', () => evT.data().some(e => e.kind === 'error' && /^TTS: Protocol "https:" not supported/.test(e.text)))
  fs.writeFileSync(cfgPath, cfgSay)
  const evU = await relinked('the /say URL again')
  assert.equal((await d.call('reply', { text: 'x', speech: 'after the throw' })).content[0].text, 'sent')
  await until('the speech after a request that throws goes to the /say server', async () => (await saidO()).includes('after the throw'))
  evT.req.destroy(); evU.req.destroy()
  // The last page closed: the session counts it no more, and the speech does not go to TTS (#145).
  auS.destroy()
  evO.req.destroy(); evS.req.destroy()
  await until('the session sees the closed page', async () => /^sent\nTTS: no page listens/.test((await d.call('reply', { text: 'x', speech: 'gone' })).content[0].text))
  // A reply of that wait can come before the session sees the close: it goes to the /say server.
  await sleep(500)
  const saidBefore = await saidO()
  assert.match((await d.call('reply', { text: 'x', speech: 'unheard' })).content[0].text, /^sent\nTTS: no page listens/)
  await sleep(500)
  assert.deepEqual(await saidO(), saidBefore, 'with no page, the speech does not go to the /say server')
  assert.ok(!(await d.call('stop')).isError)
  speechServer.close()
  await daemonGone('after tts.api openai')
  console.log('ok: tts.api "openai": the speech goes to the server, the page gets the rate, a barge-in closes the request; a daemon restart with a changed config changes it')

  // reload (#125): the daemon applies a changed config.json while the sessions run. Only a backend whose command
  // changed starts again; the id and the token stay. A check changes nothing.
  const asrsOf = cmd => procs().filter(p => p.args === cmd.join(' ')).map(p => p.pid)
  const [, idL, tokL] = URL_RE.exec((await d.call('start')).content[0].text)
  assert.ok(!(await b.call('start')).isError)
  await until('the ASR backend runs', async () => asrs().length === 1 && await listening(asrPort))
  const asr0 = asrs()[0]
  assert.match((await d.call('reload')).content[0].text, /^No change in /, 'a reload with no change')
  const asrCmd2 = backend('asr', asrPort, '200')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'Japanese', asr: { ...cfg.asr, command: asrCmd2 } }))
  const check = (await d.call('reload')).content[0].text
  assert.match(check, /^Changes in .*: asr\.command, language\.$/m, check)
  assert.match(check, /^Restarts: asr\.$/m, check)
  assert.match(check, /apply: true/, check)
  assert.match(check, /^TTS voice: fake \(English\)\.$/m, 'the check gives what the TTS backend can do')
  assert.match(check, /^Warning: the running TTS backend does not list Japanese\./m, 'a language that the backend does not list')
  assert.match(check, /^TTS languages: English \(from the backend\)\.$/m, 'the check names where the languages come from')
  await sleep(300)
  assert.deepEqual(asrs(), [asr0], 'a check changes nothing')
  const applied = await d.call('reload', { apply: true })
  assert.ok(!applied.isError, applied.content[0].text)
  assert.match(applied.content[0].text, /^Spoken language: Japanese\.$/m, applied.content[0].text)
  await until('the new ASR backend runs and the old one is gone', async () => asrsOf(asrCmd2).length === 1 && !asrs().length && await listening(asrPort))
  assert.equal(await status(`${base}/${idL}/?t=${tokL}`), 200, 'the URL of the session stays valid')
  assert.equal((await request(`${base}/${idL}/utt?t=${tokL}`, { method: 'POST', body: 'RIFF' })).status, 204, '/utt works after the reload')
  // A reload that turns streaming off: a new piece is refused, but the page can still cancel the stream that runs.
  // This session has the idle time of 30 s, so only the cancel can end the stream within the test.
  const evL = sse(`${base}/${idL}/events?t=${tokL}`), runningId = 'cccc0000cccc0000'
  const pieceL = (seq, more = '') => request(`${base}/${idL}/piece?t=${tokL}&id=${runningId}&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(9600) })
  assert.equal((await pieceL(0)).status, 204, 'a piece while streaming is on')
  const { stream: _on, ...asrOff } = cfg.asr
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'Japanese', asr: { ...asrOff, command: asrCmd2 } }))
  assert.match((await d.call('reload')).content[0].text, /^Nothing restarts: /m, 'asr.stream restarts no backend')
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  assert.equal((await pieceL(1)).status, 404, 'streaming is off: a new piece is refused')
  assert.ok(!evL.data().some(e => e.id === runningId && e.kind === 'partial-end'), 'the stream still runs before the cancel: no idle drop ended it')
  assert.equal((await pieceL(0, '&cancel=1')).status, 204, 'a cancel still works when streaming is off')
  await until('the cancel removes the partial line', () => evL.data().some(e => e.id === runningId && e.kind === 'partial-end'))
  evL.req.destroy()
  const watched2 = asrsOf(asrCmd2)[0]
  process.kill(watched2, 'SIGKILL')
  await until('the daemon watches the new backend: it starts it again with the new command', () => asrsOf(asrCmd2).length === 1 && asrsOf(asrCmd2)[0] !== watched2)
  console.log('ok: reload restarts only the backend whose command changed; a check changes nothing; the URL stays')

  const glossaries = async () => (await (await fetch(`http://127.0.0.1:${asrPort}/glossaries`)).json())
  const lastHeader = async () => { const g = await glossaries(); return g.at(-1) }
  const decode = h => JSON.parse(decodeURIComponent(h))
  const glossOn = (list, more = {}) => fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'Japanese', asr: { ...cfg.asr, command: asrCmd2, ...(list && { glossary: list }), ...more } }))
  glossOn(null)
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  const gl = session(path.join(tmp, 'proj-glossary'))
  all.push(gl)
  await gl.init()
  const [, idG, tokG] = URL_RE.exec((await gl.call('start', { terms: [' wingman ', '/wingman:start', '', '   ', 'wingman', 7] })).content[0].text)
  const whole = async () => assert.equal((await request(`${base}/${idG}/utt?t=${tokG}`, { method: 'POST', body: 'RIFF' })).status, 204)
  await whole()
  assert.deepEqual(await lastHeader(), ['/', encodeURIComponent(JSON.stringify(['wingman', '/wingman:start']))], 'start terms: trimmed, no empty, no duplicate')
  assert.match((await lastHeader())[1], /^[\x21-\x7e]+$/, 'the header value is ASCII')
  const gloss = (await gl.call('glossary')).content[0].text
  assert.match(gloss, /^Glossary in use \(2\): wingman, \/wingman:start$/, 'no argument: the list in use')
  glossOn(['quiver', '台北鼓動', 'wingman'])
  assert.ok(!(await gl.call('reload', { apply: true })).isError)
  await whole()
  assert.deepEqual(decode((await lastHeader())[1]), ['quiver', '台北鼓動', 'wingman', '/wingman:start'], 'config terms first, then start terms; a term once')
  assert.ok(!(await gl.call('glossary', { add: ['WinMan', ' Breeze '], remove: ['quiver'] })).isError)
  await whole()
  assert.deepEqual(decode((await lastHeader())[1]), ['台北鼓動', 'wingman', 'WinMan', 'Breeze', '/wingman:start'], 'the edits: session terms after config terms, before start terms')
  const pieceG = (seq, more = '') => request(`${base}/${idG}/piece?t=${tokG}&id=aaaa0000aaaa0000&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(9600) })
  glossOn(['台北鼓動', ' wingman ', 'Qwen'], { stream: {} })
  assert.ok(!(await gl.call('reload', { apply: true })).isError)
  assert.equal((await pieceG(0)).status, 204)
  assert.equal((await pieceG(1, '&last=1')).status, 204)
  const sent = (await glossaries()).filter(([path]) => path === '/stream' || path === '/finish')
  assert.deepEqual(sent.map(g => g[0]), ['/stream', '/finish'], 'the stream steps are in the record')
  assert.ok(sent.every(g => g[1] !== null && decode(g[1]).join() === '台北鼓動,wingman,Qwen,WinMan,Breeze,/wingman:start'), 'each stream step carries the list: the new config terms, trimmed, and the session edits that the reload kept')
  assert.ok(!(await gl.call('glossary', { add: ['quiver'], remove: ['WinMan', 'Breeze', '台北鼓動', 'wingman', 'Qwen', '/wingman:start'] })).isError)
  assert.ok(!(await gl.call('glossary', { remove: ['quiver'] })).isError)
  assert.equal((await gl.call('glossary')).content[0].text, 'The glossary is empty.')
  await whole()
  assert.equal((await lastHeader())[1], null, 'no header when the list is empty')
  glossOn(['ok', '  ', 'x'])
  assert.match((await gl.call('reload')).content[0].text, /is not valid: asr\.glossary is not an array of non-empty strings/, 'an empty string in asr.glossary')
  glossOn('wingman')
  assert.match((await gl.call('reload')).content[0].text, /is not valid: asr\.glossary is not an array of non-empty strings/, 'a string as asr.glossary')
  const gs2 = session(path.join(tmp, 'proj-glossary-bad'))
  all.push(gs2)
  await gs2.init()
  const glossRefused = await gs2.call('start')
  assert.equal(glossRefused.isError, true, 'start refuses an asr.glossary that a reload refuses')
  assert.match(glossRefused.content[0].text, /asr\.glossary is not an array of non-empty strings/)
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'Japanese', asr: { ...cfg.asr, command: asrCmd2 } }))
  assert.ok(!(await gl.call('reload', { apply: true })).isError)
  assert.ok(!(await gl.call('stop')).isError)
  console.log('ok: the glossary: terms of the config, of the session and of start go in X-Wingman-Glossary on each ASR request; the tool changes the next request; a reload keeps the edits; none when empty; a bad asr.glossary is refused')

  // The race of the TLA+ model (tools/wingman/tla/Reload.tla, #125): during a reload, the watcher restarts the backend and a session
  // registers. The backend of the new config must run at the end, and the daemon must watch it.
  // Limit: a smoke test. It passed 3 times out of 3 with rules 13 and 14 of daemon.mjs removed: the window of the
  // model (an ensure that reads the old command before the switch and resumes after it) is too short to hit here.
  // test-reload-model.sh checks the two rules in the model.
  fs.writeFileSync(cfgPath, cfgText)
  process.kill(asrsOf(asrCmd2)[0], 'SIGKILL')  // the watcher schedules a restart with the command of asrCmd2
  const [raced, joined] = await Promise.all([d.call('reload', { apply: true }), e.call('start')])
  assert.ok(!raced.isError, raced.content[0].text)
  assert.ok(!joined.isError, joined.content[0].text)
  await until('the ASR backend of the config runs', async () => asrs().length === 1 && !asrsOf(asrCmd2).length && await listening(asrPort))
  await sleep(1500)
  assert.equal(asrs().length, 1, 'the backend of the config still runs')
  assert.deepEqual(asrsOf(asrCmd2), [], 'the backend of the old config does not come back')
  const asrR = asrs()[0]
  process.kill(asrR, 'SIGKILL')
  await until('the daemon watches the backend after the race', () => asrs().length === 1 && asrs()[0] !== asrR)
  console.log('ok: a reload during a restart of the watcher and a register ends with the backend of the config')

  // A session that registers while an apply runs (#125 review): the daemon answers its register before it sends
  // the new config to it. The old backend takes 1.5 s to end on SIGTERM, so the start below arrives inside the apply.
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { ...cfg.asr, command: asrCmd2 } }))
  const g = session(path.join(tmp, 'proj-gamma2'))
  all.push(g)
  const [held, inside] = await Promise.all([d.call('reload', { apply: true }), sleep(300).then(() => g.call('start'))])
  assert.ok(!held.isError, held.content[0].text)
  assert.ok(!inside.isError, `a start during an apply: ${inside.content[0].text}`)
  const [, idI, tokI] = URL_RE.exec(inside.content[0].text)
  assert.equal(await status(`${base}/${idI}/?t=${tokI}`), 200, 'the page of the session that started during the apply')
  fs.writeFileSync(cfgPath, cfgText)
  console.log('ok: a session that starts during an apply gets its register reply')

  // A config that start refuses: a check names the problem, an apply refuses it and stops nothing.
  const asrNow = asrsOf(asrCmd2)
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { command: cfg.asr.command } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.url missing\. A reload with apply refuses it\./)
  const badApply = await d.call('reload', { apply: true })
  assert.equal(badApply.isError, true, 'an apply of a config that start refuses')
  assert.match(badApply.content[0].text, /asr\.url missing\. Nothing was applied\./)
  await sleep(300)
  assert.deepEqual(asrsOf(asrCmd2), asrNow, 'the refused apply stopped nothing')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, asr: { ...cfg.asr, stream: null } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.stream is not an object/, 'null as asr.stream')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { ...cfg.tts, ref_wav: tmp } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.ref_wav is not a file\./, 'a directory as ref_wav')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { url: 'https://127.0.0.1:1' } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.url is not an http: URL/, 'an https URL for the /say contract')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { url: 'localhost:8000', api: 'openai' } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.url is not an http: or https: URL/, 'a URL with no scheme for tts.api openai')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { ...cfg.tts, gain_db: 100 } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.gain_db is 100: give a gain from -60 to \+40 dB\./, 'a gain out of range')
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, tts: { ...cfg.tts, gain_db: '-6' } }))
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.gain_db is not a number\./, 'a string as gain_db')
  const gs = session(path.join(tmp, 'proj-gain'))
  all.push(gs)
  await gs.init()
  const startRefused = await gs.call('start')
  assert.equal(startRefused.isError, true, 'start refuses a config that a reload refuses: a gain_db of text is not a number')
  assert.match(startRefused.content[0].text, /tts\.gain_db is not a number/)
  console.log('ok: a reload refuses a config that start refuses')

  // An error in one step of an apply: the apply goes on and names the error. A later reload starts the backend.
  fs.writeFileSync(cfgPath, cfgText)
  const asrLog = path.join(DATA, 'asr.log')
  fs.renameSync(asrLog, `${asrLog}.keep`)
  fs.mkdirSync(asrLog)  // the daemon cannot open the log of the new backend: EISDIR
  const broken = await d.call('reload', { apply: true })
  assert.ok(!broken.isError, broken.content[0].text)
  assert.match(broken.content[0].text, /^Applied: asr\.command\.$/m, broken.content[0].text)
  assert.match(broken.content[0].text, /^asr: EISDIR/m, broken.content[0].text)
  assert.deepEqual([asrs(), asrsOf(asrCmd2)], [[], []], 'no ASR backend runs')
  fs.rmdirSync(asrLog)
  fs.renameSync(`${asrLog}.keep`, asrLog)
  const healed = (await d.call('reload', { apply: true })).content[0].text
  assert.match(healed, /^No change in .*\.$/m, healed)
  assert.match(healed, /^asr: started/m, 'a reload with no change starts the backend that did not start')
  assert.match(healed, /^Spoken language: English\.$/m, 'an apply with no change gives the spoken language too')
  await until('the ASR backend runs again', async () => asrs().length === 1 && await listening(asrPort))
  console.log('ok: an error in an apply is named; a later reload starts the backend')

  // Two reload calls at the same time in one session (#125 review round 5): each gets its own answer.
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, language: 'German' }))
  const tP = Date.now()
  const [pCheck, pApply] = await Promise.all([d.call('reload'), d.call('reload', { apply: true })])
  assert.ok(Date.now() - tP < 10000, `two reload calls took ${Date.now() - tP} ms`)
  assert.match(pCheck.content[0].text, /^Changes in .*: language\.$/m, pCheck.content[0].text)
  assert.match(pApply.content[0].text, /^Applied: language\.$/m, pApply.content[0].text)
  fs.writeFileSync(cfgPath, cfgText)
  assert.match((await d.call('reload', { apply: true })).content[0].text, /^Applied: language\.$/m)
  console.log('ok: two reload calls at the same time each get their own answer')

  // A reload while the daemon starts again: an answer at once, not after the timeout.
  const [dK] = daemons()
  process.kill(dK, 'SIGKILL')
  const tK = Date.now(), during = await d.call('reload')
  assert.ok(Date.now() - tK < 10000, `a reload during a daemon restart took ${Date.now() - tK} ms`)
  if (during.isError) assert.match(during.content[0].text, /starting again\. Try the reload again/)
  await until('the sessions register again', async () => daemons().length === 1 && (await hello())?.sessions === 4)
  await registered(d, g)
  console.log('ok: a reload while the daemon starts again answers at once')

  // A full restart whose next daemon does not come back: the result says so, not a URL that does not work.
  const blocker = net.createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => blocker.on('listening', resolve))
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, port: blocker.address().port }))
  // Session g runs it, and stops while a second reload waits in its queue: the queued call fails cleanly,
  // and the server of g keeps running.
  const stuckP = g.call('reload', { apply: true })
  await sleep(300)
  const queuedP = Promise.race([g.call('reload'), sleep(10000).then(() => null)])
  await sleep(300)
  assert.ok(!(await g.call('stop')).isError)
  const [stuck, queued] = await Promise.all([stuckP, queuedP])
  assert.ok(queued, 'the queued reload after a stop answers')
  assert.equal(queued.isError, true)
  assert.match(queued.content[0].text, /wingman is not running/, queued.content[0].text)
  await sleep(500)
  assert.equal(g.child.exitCode, null, 'the server of g still runs')
  assert.ok(!stuck.isError, stuck.content[0].text)
  assert.match(stuck.content[0].text, /^Full restart: the daemon did not come back within 4 seconds\./m, stuck.content[0].text)
  assert.doesNotMatch(stuck.content[0].text, /The URL of this page is/)
  fs.writeFileSync(cfgPath, cfgText)
  blocker.close()
  await until('the sessions register again on the port of the config', async () => daemons().length === 1 && (await hello())?.sessions === 3, 20000)
  await registered(d)
  console.log('ok: a full restart that does not come back says so')

  // host, port or tls: a full restart. The id and the token stay; the URL changes to the new port.
  const port2 = await freePort()
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, port: port2 }))
  const full = (await d.call('reload')).content[0].text
  assert.match(full, /^Full restart:/m, full)
  const moved = await d.call('reload', { apply: true })
  assert.ok(!moved.isError, moved.content[0].text)
  assert.ok(moved.content[0].text.includes(`https://127.0.0.1:${port2}/${idL}/?t=${tokL}`), moved.content[0].text)
  assert.equal(await status(`https://127.0.0.1:${port2}/${idL}/?t=${tokL}`), 200, 'the page answers on the new port')
  fs.writeFileSync(cfgPath, cfgText)
  for (const s of [b, d, e]) assert.ok(!(await s.call('stop')).isError)
  await daemonGone('after the reloads')
  console.log('ok: a reload of the port restarts the daemon; the session keeps its id and token on the new URL')

  // A signal ends the server: a terminal hangup reaches it, because it shares the process group of claude.
  // With two signals and stdin end together, the cleanup runs once and completes.
  for (const [s, end, what] of [
    [d, () => d.child.kill('SIGTERM'), 'SIGTERM'],
    [e, () => { e.child.kill('SIGHUP'); e.child.kill('SIGTERM'); e.child.stdin.end() }, 'SIGHUP, SIGTERM and stdin end'],
  ]) {
    assert.ok(!(await s.call('start')).isError)
    await until('the daemon starts the ASR backend', () => listening(asrPort))
    end()
    await endsClean(s, what)
  }
  console.log('ok: a signal stops the server; the cleanup runs once')

  // A daemon whose session ended before it connected: the grace runs from the start, so it exits by itself.
  const lone = spawn(process.execPath, [path.join(DATA, 'daemon', `daemon-v${VERSION}.mjs`), DATA, PLUGIN],
    { stdio: 'ignore', env: { ...process.env, WINGMAN_GRACE_MS: String(GRACE) } })
  await until('the lone daemon listens', () => fs.existsSync(path.join(DATA, 'daemon.sock')))
  await until('the lone daemon exits after the grace', () => lone.exitCode !== null, GRACE + 3000)
  assert.equal(lone.exitCode, 0)
  console.log('ok: a daemon that no session connects to exits after the grace')
} finally {
  for (const s of all) s.child.kill('SIGKILL')
  tts.kill('SIGKILL')
  byHand?.kill('SIGKILL')
  // the daemons and fake backends that this test started, directly or through wingman: their command lines hold the temp path
  for (const p of procs()) if (p.args.includes(tmp) && p.pid !== process.pid) try { process.kill(p.pid, 'SIGKILL') } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
}
