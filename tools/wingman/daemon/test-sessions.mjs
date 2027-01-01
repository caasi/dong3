// Sessions and their URLs:
// - idle until the start tool (an enabled plugin's MCP server runs in every session);
// - two sessions share one daemon; the daemon starts each backend once, and adopts a backend that runs;
// - the start result and the qr tool give a QR code of the URL of the session, as text or as a PNG;
// - one URL per session, each gated by its own token;
// - a daemon killed with SIGKILL: the sessions start a new one and register again, so the URLs stay valid;
// - a session that dies or stops leaves the other sessions and the backends as they are.
// The order matters in three places: the first test needs that no session started yet; the SIGKILL test comes directly after
// the first start, while the ASR backend loads (alone, it makes that start itself); and session A ends in the last but one test.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { PLUGIN, VERSION, GRACE, sleep, until, listening, world } from '../harness.mjs'

const {
  DATA, CA, SESSIONS, DROPS, port, asrPort, base, URL_RE, request, status, raw, open, drop, sessionFiles, sockets,
  daemons, asrs, hello,
} = await world({ asr: ['1500'] })
// uqr comes from the plugin, as the server loads it: the test has no node_modules of its own.
const { renderUnicodeCompact, encode } = await import(createRequire(path.join(PLUGIN, 'package.json')).resolve('uqr'))
const qrOf = t => /\n```\n([█▀▄ \n]+)\n```(?:\n|$)/.exec(t)?.[1]

let a, b, first
before(async () => {
  a = await open('proj-alpha'); b = await open('proj-beta', { title: 'beta <b>' })
  fs.mkdirSync(SESSIONS, { mode: 0o755 })  // made by someone else, with a wider mode
})
// The first start of A and B, at the same time: each test uses the results of the one start.
const both = () => first ??= (async () => {
  const [sa, sb] = await Promise.all([a.call('start'), b.call('start')])
  assert.ok(!sa.isError, sa.content[0].text)
  assert.ok(!sb.isError, sb.content[0].text)
  const [urlA, idA, tokA] = URL_RE.exec(sa.content[0].text), [urlB, idB, tokB] = URL_RE.exec(sb.content[0].text)
  return { sa, sb, urlA, idA, tokA, urlB, idB, tokB }
})()

test('idle before start', async () => {
  assert.equal(await listening(port), false, 'port must be closed before start')
  assert.deepEqual(sockets(), [], 'no socket before start')
  assert.equal((await a.call('reply', { text: 'x', speech: 'x' })).isError, true, 'reply must fail before start')
  assert.equal((await a.call('qr')).isError, true, 'qr must fail before start')
  assert.equal(await listening(asrPort), false, 'no backend started before start')
  assert.deepEqual(daemons(), [], 'no daemon before start')
})

// Two sessions start at the same time: each finds no daemon and starts one. One binds the port; the other exits.
test('two sessions that start together share one daemon, which starts the ASR backend once', async () => {
  const { sa, sb } = await both()
  const started = [sa, sb].filter(s => /asr: started/.test(s.content[0].text)).length
  assert.ok(started <= 1, 'the ASR backend is started once')
  assert.doesNotMatch(sa.content[0].text + sb.content[0].text, /tts: /, 'a backend that answers is not started')
  assert.doesNotMatch(sa.content[0].text, /expires|changed/, 'no expiry note for a new certificate, no config note')
  assert.match(sa.content[0].text, /^Refer to yourself as: I \(the plain first person\)\.$/m, 'without self, the plain first person')
  await until('one daemon', () => daemons().length === 1)
  assert.deepEqual(asrs().length, 1, 'one ASR backend for two sessions')
  assert.deepEqual(fs.readdirSync(path.join(DATA, 'daemon')), [`daemon-v${VERSION}.mjs`], 'the daemon runs from its copy in the data directory')
  assert.equal(fs.readdirSync(DATA).filter(f => f.endsWith('.pid')).length, 0, 'no pid files')
  assert.equal(fs.statSync(path.join(DATA, 'daemon.sock')).mode & 0o077, 0, 'the control socket is owner only')
})

// SIGKILL the daemon while the ASR backend still loads. The sessions start a new daemon and register again;
// the new daemon finds the ASR backend by its command line and adopts it.
// B is paused, so it registers late: a request for B that comes first must wait, not get a 404 (the page would give up).
test('after a SIGKILL of the daemon, the sessions register again, the URLs work, the backend is adopted', async () => {
  const { urlA, urlB } = await both(), [d1] = daemons()
  const asr1 = asrs()[0]
  b.child.kill('SIGSTOP')
  process.kill(d1, 'SIGKILL')
  await until('the killed daemon is gone', () => !daemons().includes(d1))
  await until('a new daemon holds the port', () => listening(port))
  const early = status(urlB)
  await sleep(500)  // the request waits at the daemon while B is paused
  b.child.kill('SIGCONT')
  assert.equal(await early, 200, 'a request for B before B registers again waits for B')
  assert.equal(await status(urlA), 200, 'the URL of A works with the new daemon')
  assert.deepEqual(asrs(), [asr1], 'the new daemon adopts the ASR backend that still loads: no second copy')
  assert.equal(daemons().length, 1, 'one daemon')
  assert.equal((await hello()).sessions, 2, 'both sessions registered again')
})

test('the start result and the qr tool give the QR code of the URL of the session', async () => {
  const { sa, sb, urlA, urlB, idB } = await both()
  // The start result has a QR code of the URL of its own session, at level L; the qr tool gives the same code again.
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
})

test('one URL per session, each with its own token; the page shows the name; the daemon serves the CA certificate', async () => {
  const { urlA, idA, tokA, urlB, idB, tokB } = await both()
  assert.notEqual(idA, idB, 'each session has its own id')
  assert.equal(sockets().length, 2, 'one socket per session')
  assert.equal(fs.statSync(path.join(SESSIONS, `${idA}.url`)).mode & 0o777, 0o600, 'url file holds the token: owner only')
  assert.equal(fs.statSync(SESSIONS).mode & 0o777, 0o700, 'the sessions directory is owner only, also when it existed')

  const pageA = await request(urlA), pageB = await request(urlB)
  assert.equal(pageA.status, 200, 'page A with its token')
  assert.equal(pageB.status, 200, 'page B with its token')
  assert.match(pageA.body, /<title>proj-alpha - wingman<\/title>/, 'default name: the base name of the working directory')
  assert.match(pageB.body, /<title>beta &#60;b&#62; - wingman<\/title>/, 'the session title from the transcript, HTML-escaped')
  assert.equal(await status(`${base}/${idA}/?t=${tokB}`), 403, "the other session's token is refused")
  assert.equal(await status(`${base}/${idB}/?t=${tokA}`), 403, "the other session's token is refused")
  assert.equal(await status(`${base}/${idA}/?t=${'A'.repeat(8)}`), 403, 'a wrong token is refused')
  assert.equal(await status(`${base}/${idA}/`), 403, 'no token is refused')
  assert.equal(await status(`${base}/000000000000/?t=${tokA}`), 404, 'an unknown id is 404')
  assert.equal(await status(`${base}/00000000/?t=${tokA}`), 404, 'an unknown id of 8 characters is 404')
  assert.equal((await request(`${base}/${idA}?t=${tokA}`)).headers.location, `/${idA}/?t=${tokA}`, 'the bare id gets the slash')
  assert.equal(await status(`${base}/${idA}/lib/marked.js`), 200, 'the page libraries work under the prefix')
  // KaTeX (#257): a style sheet and fonts, each with its content type. Of the fonts directory, only the woff2 files
  // with a KaTeX name: the ttf file of the same font is on the disk, and the page does not get it. No test here tries
  // a path with `..`: `new URL` resolves it before the pattern sees it, and the server decodes no `%2F`.
  const types = async p => { const r = await request(`${base}/${idA}/lib/${p}`); return [r.status, r.headers['content-type']] }
  assert.deepEqual(await types('katex.js'), [200, 'text/javascript'])
  assert.deepEqual(await types('math.js'), [200, 'text/javascript'])
  assert.deepEqual(await types('katex.css'), [200, 'text/css'])
  assert.deepEqual(await types('fonts/KaTeX_Main-Regular.woff2'), [200, 'font/woff2'])
  assert.equal(fs.existsSync(path.join(PLUGIN, 'node_modules/katex/dist/fonts/KaTeX_Main-Regular.ttf')), true, 'the ttf file is on the disk: the next line tests the list, not a missing file')
  for (const p of ['fonts/KaTeX_Main-Regular.ttf', 'voice.mjs', 'fonts/KaTeX_Main-Regular.woff2/'])
    assert.equal(await status(`${base}/${idA}/lib/${p}`), 403, `${p} is not a file of the page: the answer of a request with no token`)
  const none = await request(`${base}/${idA}/lib/fonts/KaTeX_None.woff2`)
  assert.deepEqual([none.status, none.body], [404, 'not installed: run npm ci in the wingman plugin directory'], 'a file of the list that is not on the disk names the cause')
  assert.equal((await request(`${base}/ca.pem`)).body, CA.toString(), 'the daemon serves the CA certificate')
  const crt = await request(`${base}/ca.crt`)
  assert.equal(crt.body, CA.toString(), 'the daemon serves the CA certificate for phones')
  assert.equal(crt.headers['content-type'], 'application/x-x509-ca-cert', 'the type that phones install as a CA certificate')
})

test('bad and cut-off requests do not end a process', async () => {
  const { urlA, urlB, idB, tokB } = await both()
  // A bad request must not end a process: all sessions on the port depend on the daemon.
  const head = target => `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`
  assert.match(await raw(head('//[')), / 400 /, 'a request target that is not a URL is 400 at the daemon')
  assert.match(await raw(head(`/${idB}//[?t=${tokB}`)), / 400 /, 'a request target that is not a URL is 400 at the app')
  await raw(`POST /${idB}/utt?t=${tokB} HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\nRIFF`, { cut: true })
  await sleep(500)  // proves that no process ends: a crash would show in this time
  for (const [s, url] of [[a, urlA], [b, urlB]]) {
    assert.equal(s.child.exitCode, null, 'the server process still runs')
    assert.equal(await status(url), 200, 'the server still serves its URL')
  }
  assert.equal(daemons().length, 1, 'the daemon still runs')
})

test('a session that dies: its URL is 404 and its files are removed; the other session works', async () => {
  const { urlA, idA, tokA, urlB } = await both()
  assert.equal((await drop(idA, tokA, 'note.txt', 'a')).status, 200)
  assert.ok(!(await a.call('qr', { form: 'image' })).isError)  // a PNG holds the token too
  a.child.kill('SIGKILL')  // a session dies without stop
  await until('the URL of the dead session is 404', async () => await status(urlA) === 404)
  assert.equal(await status(urlB), 200, 'the other session still works')
  assert.ok(!sessionFiles().some(f => f.startsWith(idA)), 'the daemon removes the socket, the url file and the PNG of the dead session')
  assert.equal(fs.existsSync(path.join(DROPS, idA)), false, 'the daemon removes the drop folder of the dead session')
})

test('a stop with another session running keeps the daemon and the backends', async () => {
  const { urlB, idB, tokB } = await both(), c = await open('proj-gamma', { title: "a$'b$&c" })
  const sc = await c.call('start')
  assert.ok(!sc.isError, sc.content[0].text)
  const urlC = URL_RE.exec(sc.content[0].text)[0]
  assert.ok((await request(urlC)).body.includes('<title>a$&#39;b$&#38;c - wingman</title>'), 'a $ in the title is plain text')
  assert.equal((await drop(idB, tokB, 'note.txt', 'b')).status, 200)
  assert.ok(!(await b.call('qr', { form: 'image' })).isError)
  const stoppedB = await b.call('stop')
  assert.ok(!stoppedB.isError, stoppedB.content[0].text)
  assert.equal(fs.existsSync(path.join(DROPS, idB)), false, 'stop removes the drop folder of the session')
  assert.equal(fs.existsSync(path.join(SESSIONS, `${idB}.png`)), false, 'stop removes the PNG of the QR code')
  assert.equal(await status(urlB), 404, 'a stopped session is 404')
  await sleep(GRACE + 1000)  // proves that the daemon does not exit after the grace
  assert.equal(await listening(asrPort), true, 'backends keep running while another session runs')
  assert.equal(await status(urlC), 200, 'the other session still works')
})
