// The harness of the wingman daemon tests: world() makes a data directory with its own TLS files, ports, configuration and
// fake backends, and gives the helpers that work in it: an MCP client for a session, an HTTPS client for its page, and
// the process list of its daemon and backends. Two worlds share nothing, so test files can run at the same time.
// Needs npm ci in plugins/wingman, bash and openssl.
import { after } from 'node:test'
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

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const PLUGIN = path.join(REPO, 'plugins/wingman')
export const WINGMAN_DAEMON = path.join(PLUGIN, 'bin/wingman-daemon')
export const MARK = /^const DAEMON_VERSION = (\d+)$/m
export const VERSION = Number(MARK.exec(fs.readFileSync(path.join(PLUGIN, 'server/daemon.mjs'), 'utf8'))[1])
export const GRACE = 800  // the grace of the daemon in the tests (10 s by default): longer than the 100 ms connect retry of a session

export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return
  assert.fail(`timed out: ${what}`)
}
export const listening = p => new Promise(resolve => {
  const c = net.connect(p, '127.0.0.1')
  c.on('connect', () => { c.destroy(); resolve(true) }).on('error', () => resolve(false))
})
export const procs = () => execFileSync('ps', ['-ww', '-eo', 'pid=,args=']).toString().split('\n')
  .map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), args: m[2].trim() }))

// A port that is free now can be taken before the backend that needs it listens. So each test process holds one block of
// ports: the process that listens on the first port of a block owns the rest, and the system ends the claim with the
// process. The blocks are below the ports that Linux and macOS give to a listen on port 0 and to clients.
const BLOCK = 40
const listenOn = p => new Promise(resolve => {
  const s = net.createServer().on('error', () => resolve(null)).listen(p, '127.0.0.1', () => resolve(s))
})
let nextPort, blockEnd
for (let first = 20000; !nextPort; first += BLOCK) {
  assert.ok(first < 32000, 'no free block of ports')
  const claim = await listenOn(first)
  if (claim) { claim.unref(); nextPort = first + 1; blockEnd = first + BLOCK }
}
export async function freePort() {
  for (;;) {
    assert.ok(nextPort < blockEnd, 'the test file needs more ports than its block has')
    const p = nextPort++, s = await listenOn(p)
    if (s) { await new Promise(r => s.close(r)); return p }
  }
}

// The fake backends: ASR answers every POST with "hello" (the body EMPTY: with no text; FAIL: with HTTP 500); TTS records each /say and /audio, and holds /audio open.
// POST /mode?s=<id>&audio=die makes the next /audio of that session send a little, then break; audio=500 makes it fail.
// The arguments: the mode, the port, a delay of the listen (a model that loads), and a label. The label makes a different
// command line. The label stop-<ms> also makes the process end that long after SIGTERM (a backend that takes time to stop).
const FAKE_SOURCE = `
import http from 'node:http'
const [mode, port, delay = '0'] = process.argv.slice(2, 5), said = [], audio = [], modes = {}, calls = [], streams = {}, glossaries = []
let cut = 0  // the /say answers with a body that does not end, whose connection the client closed
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  // The streaming contract (#169): a stream id that ends in eeee fails each /stream; one that ends in dddd loses a piece;
  // one that ends in cccc takes back its guess at the second piece (empty text); one that ends in ffff answers /stream with 204; one that ends in 9999 has no words in its final text.
  if (mode === 'asr') { const chunks = []; req.on('data', c => chunks.push(c)).on('end', () => {
    const b = Buffer.concat(chunks), id = u.searchParams.get('id') || ''
    if (u.pathname === '/calls') { res.end(JSON.stringify(calls)); return }
    if (u.pathname === '/glossaries') { res.end(JSON.stringify(glossaries)); return }
    glossaries.push([u.pathname, req.headers['x-wingman-glossary'] ?? null])
    if (u.pathname !== '/') calls.push([u.pathname.slice(1), id, b.length])
    if (u.pathname === '/stream') { if (id.endsWith('eeee')) { res.writeHead(500).end(); return } if (id.endsWith('ffff')) { res.writeHead(204).end(); return } const s = streams[id] ??= { n: 0 }; s.n++; res.end(id.endsWith('cccc') && s.n === 2 ? '' : ' part' + s.n + ' '); return }
    if (u.pathname === '/finish') { const n = streams[id]?.n ?? 0; delete streams[id]; res.end(JSON.stringify({ text: id.endsWith('9999') ? ' ' : ' streamed ', pieces: id.endsWith('dddd') ? n - 1 : n })); return }
    if (u.pathname === '/cancel') { delete streams[id]; res.writeHead(204).end(); return }
    const body = b.toString()
    body === 'FAIL' ? res.writeHead(500).end() : res.end(req.method === 'POST' && body !== 'EMPTY' ? 'hello' : '') }); return }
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
const stop = /^stop-(\\d+)$/.exec(process.argv[5] ?? '')
if (process.env.FAKE_ENDS_WITH_STDIN) process.stdin.resume().on('end', () => process.exit(0))
process.on('SIGTERM', () => setTimeout(() => process.exit(0), stop ? Number(stop[1]) : 0))
`

for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1))  // so that the exit hook of world() runs

/** A data directory with its own ports, and the helpers for it. The after hook of the test file ends each process of it and
 * removes it, so call world() at the top level of the file.
 * asr: the arguments of the configured fake ASR backend after its port (the delay of its listen, its label). */
export async function world({ asr = [] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-test-'))
  const DATA = path.join(tmp, 'data'), TLS = path.join(DATA, 'tls'), FAKE = path.join(tmp, 'fake.mjs')
  const sessions = []
  let closed = false
  // The daemons and backends that the tests started, directly or through wingman: their command lines hold the temp path.
  // The exit hook is for a file that ends before its after hook: a set-up that throws at the top level, or a signal.
  const close = () => {
    if (closed) return
    closed = true
    for (const child of sessions) child.kill('SIGKILL')
    const mine = () => procs().filter(p => p.args.includes(tmp) && p.pid !== process.pid)
    for (let i = 0, left = mine(); left.length && i < 20; i++, left = mine()) for (const p of left) try { process.kill(p.pid, 'SIGKILL') } catch {}
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  after(close)
  process.on('exit', close)
  execFileSync('bash', [path.join(PLUGIN, 'bin/wingman-tls'), TLS, '127.0.0.1'], { stdio: 'ignore' })
  const CA = fs.readFileSync(path.join(TLS, 'ca.pem'))
  fs.writeFileSync(FAKE, FAKE_SOURCE)
  const [port, asrPort, ttsPort, speakerPort] = [await freePort(), await freePort(), await freePort(), await freePort()]
  // The fake speaker backend runs in this process, with no command: the daemon does not start it.
  // It drops 0.5 s of audio, fails on 0.25 s, answers {} on 0.125 s, never answers on 0.0625 s, and passes the rest.
  // checked: each request.
  const checked = []
  const speaker = http.createServer((req, res) => {
    let bytes = 0
    req.on('data', c => bytes += c.length).on('end', () => {
      const u = new URL(req.url, 'http://x')
      checked.push({ text: u.searchParams.get('text'), ptt: u.searchParams.get('ptt'), bytes, header: req.headers['x-wingman-speaker'] })
      if (bytes === 44 + 8000) { res.writeHead(500).end(); return }
      if (bytes === 44 + 4000) { res.end('{}'); return }
      if (bytes === 44 + 2000) return  // a stuck backend
      res.end(JSON.stringify(bytes === 44 + 16000 ? { accept: false, score: 0.12, state: 'checking' } : { accept: true, score: 0.8, state: 'checking' }))
    })
  }).listen(speakerPort, '127.0.0.1')
  speaker.unref()
  const backend = (mode, p, ...more) => [process.execPath, FAKE, mode, String(p), ...more]
  const asrCmd = backend('asr', asrPort, ...asr)
  const cfg = {
    host: '127.0.0.1', port, language: 'English',
    tls: { cert: path.join(TLS, 'server.pem'), key: path.join(TLS, 'server-key.pem'), ca: path.join(TLS, 'ca.pem') },
    asr: { url: `http://127.0.0.1:${asrPort}/`, command: asrCmd, stream: {} },
    tts: { url: `http://127.0.0.1:${ttsPort}`, command: backend('tts', ttsPort) },
    speaker: { url: `http://127.0.0.1:${speakerPort}/` },
  }
  const cfgPath = path.join(DATA, 'config.json')
  /** Writes config.json: the configuration of the world with the given keys in place of its own. */
  const config = (change = {}) => fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, ...change }))
  config()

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
  function session(name, { server = path.join(PLUGIN, 'server/voice.mjs'), title, env: more = {} } = {}) {
    const cwd = path.join(tmp, name)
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
        waiting.get(msg.id)?.resolve(msg); waiting.delete(msg.id)
      }
    })
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) { reject(new Error(`the session process ended before ${method}`)); return }
      waiting.set(++id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    // A call that still waits when the process ends would wait without end.
    child.on('close', code => { if (!closed) for (const w of waiting.values()) w.reject(new Error(`the session process ended (exit ${code}) before its answer`)); waiting.clear() })
    sessions.push(child)
    return {
      child, channel,
      async init() {
        await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      },
      call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
    }
  }
  /** A session that answered initialize. */
  async function open(name, opts) { const s = session(name, opts); await s.init(); return s }

  const SESSIONS = path.join(DATA, 'sessions')
  const sessionFiles = () => { try { return fs.readdirSync(SESSIONS) } catch { return [] } }
  const sockets = () => sessionFiles().filter(f => f.endsWith('.sock'))
  const daemons = () => procs().filter(p => p.args.startsWith(`${process.execPath} ${path.join(DATA, 'daemon')}/daemon-v`)).map(p => p.pid)
  const procsOf = cmd => procs().filter(p => p.args === cmd.join(' ')).map(p => p.pid)
  const asrs = () => procsOf(asrCmd)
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
  const daemonLog = () => { try { return fs.readFileSync(path.join(DATA, 'daemon.log'), 'utf8') } catch { return '' } }
  const base = `https://127.0.0.1:${port}`
  const URL_RE = new RegExp(`https://127\\.0\\.0\\.1:${port}/([0-9a-f]{8})/\\?t=([A-Za-z0-9]{8})(?![A-Za-z0-9_-])`)
  const ttsLog = () => fetch(`http://127.0.0.1:${ttsPort}/log`).then(r => r.json())
  const timingLines = () => { try { return fs.readFileSync(path.join(DATA, 'timing.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch { return [] } }
  const DROPS = path.join(DATA, 'drops'), drop = (id, tok, name, body) =>
    request(`${base}/${id}/drop?t=${tok}&name=${encodeURIComponent(name)}`, { method: 'POST', body })

  // started by the test, not by wingman, with a command line that is not the configured one: wingman must not stop it.
  // Its own process group, like a backend that wingman starts, so a wrong group kill would reach it.
  // It ends with its stdin: a test process that is killed (node --test does it after a signal) leaves no backend.
  spawn(process.execPath, backend('tts', ttsPort, '0').slice(1), { stdio: ['pipe', 'ignore', 'ignore'], detached: true, env: { ...process.env, FAKE_ENDS_WITH_STDIN: '1' } })
  await until('fake TTS listens', () => listening(ttsPort))
  return {
    tmp, DATA, CA, SESSIONS, DROPS, port, asrPort, ttsPort, base, URL_RE, cfg, cfgPath, config, asrCmd, backend, checked,
    request, status, raw, stream, sse, open, drop, ttsLog, timingLines,
    sessionFiles, sockets, daemons, procsOf, asrs, hello, registered, daemonGone, endsClean, daemonLog,
  }
}
