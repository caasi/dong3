// The page and its streams: the settings in the page, the events and their history, images in a reply, the drop zone, the
// audio stream of the /say contract. The history test and the drop zone test read all that session A has: the history test
// is the first one that uses the events of A.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { until, world } from '../harness.mjs'

const { tmp, CA, DROPS, ttsPort, base, URL_RE, request, status, stream, sse, open, drop, ttsLog } = await world()

let a, b, idA, tokA, idB, tokB
before(async () => {
  a = await open('proj-alpha'); b = await open('proj-beta')
  ;[, idA, tokA] = URL_RE.exec((await a.call('start')).content[0].text)
  ;[, idB, tokB] = URL_RE.exec((await b.call('start')).content[0].text)
})

test('the page gets its settings, and its audio stream has the id of its session', async () => {
  const html = (await request(`${base}/${idB}/?t=${tokB}`)).body
  assert.match(html, /const STREAM=\{"tag":"on","pieceMs":1000\};/, 'the page gets the stream setting, with the default piece length')
  assert.match(html, /const READY=\{"asr":\{"tag":"(off|starting|up|failed)"\},"tts":\{"tag":"(off|starting|up|failed)"\}\};/, 'the page gets the ready state of now (#176)')
  assert.match(html, /<button type=button id=check aria-pressed=true title="[^"]*">CHECK</, 'the page shows the CHECK key, on, when a speaker check is configured')
  const au = https.get(`${base}/${idB}/audio?t=${tokB}`, { ca: CA }).on('error', () => {})
  await until('the audio stream reaches TTS with the session id', async () => (await ttsLog()).audio.includes(idB))
  au.destroy()
})

// A page that connects later (a reload, or a second page) gets the history of its session first, marked as replay.
test('a page that connects gets the last 100 messages of its session as replay', async () => {
  const evA = sse(`${base}/${idA}/events?t=${tokA}`)
  await until('the event stream opens', () => evA.text.includes(': open'))
  assert.equal((await a.call('reply', { text: 'only-for-A', speech: 'spoken-for-A' })).content[0].text, 'sent')
  assert.equal((await request(`${base}/${idA}/msg?t=${tokA}`, { method: 'POST', body: 'typed for A' })).status, 204)
  await until('both messages reach the page', () => evA.data().length === 2)
  evA.req.destroy()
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
})

// Images in a reply: read from files by the session, sent as data URIs, kept in the history. The text goes out also when an image fails.
test('images in a reply arrive as data URIs; a refused image names its file; the history holds at most 20 MB', async () => {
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
})

// Files in the drop zone: stored in a folder of the session under a safe name, never run, listed by read_paste.
test('files in the drop zone: stored under a safe name, listed once by read_paste, 413 over 20 MB', async () => {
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
})

// A stream through the daemon ends when its upstream ends: the page learns that the session or the TTS stream is gone.
test('a stream through the daemon ends when its upstream ends', async () => {
  const d = await open('proj-delta')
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
})
