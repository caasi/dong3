#!/usr/bin/env node
// Checks plugins/wingman/server/speech.mjs, the client for an OpenAI-compatible /v1/audio/speech server
// (tts.api "openai"), against a fake server:
// - the request has the fields of tts.request, ref_audio from tts.ref_wav, and the stream fields;
//   "stream": null in tts.request leaves the stream field out;
// - the PCM of the server goes to every listener unchanged, in writes of whole samples;
// - texts are said one after the other, in order;
// - stop() closes the open request, drops the queue, and sends no more audio of the stopped texts;
// - a server that is not up yet is tried again until tts.wait has passed;
// - an HTTP error, a stalled stream or a stream cut before its end is reported, and the next text is still said;
// - the warm-up texts are said first, their audio goes to no listener, and a stop does not drop them;
// - an idle stream gets silence, and only when it is idle; the listener gets the rate of the server in a header,
//   and bytes at once.
// Usage: node tools/wingman/test-speech.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { openaiSpeech } = await import(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/wingman/server/speech.mjs'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(ok, what, ms = 3000) {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(10) }
}

// The fake server. Each request is recorded; the reply for a text is chosen by the text:
// 'bad' -> HTTP 500. 'badcut' -> HTTP 500, part of the body, then the connection is cut. 'stall' -> one chunk,
// then nothing. 'badstall' -> HTTP 500, part of the body, then nothing. 'hang' -> no answer at all.
// 'badslow' -> HTTP 500, then a part of the body every 50 ms until the client closes. 'cut' -> a chunk, then the connection is cut. 'slow' -> a chunk every 50 ms until the client closes.
// 'fast' -> a chunk every 10 ms until the client closes.
// Any other text -> PCM of the text's bytes in three uneven chunks (the first one ends inside a sample).
const requests = []
const pcmOf = text => Buffer.from(Array.from(Buffer.from(text), b => [b, 1]).flat())  // 2 bytes per character
function handler(req, res) {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', async () => {
    const rec = { path: req.url, method: req.method, body: JSON.parse(raw), closed: false, done: false }
    requests.push(rec)
    res.on('close', () => { rec.closed = !rec.done })
    const t = rec.body.input
    if (t === 'bad') { res.writeHead(500).end('no voice'); rec.done = true; return }
    if (t === 'badcut') { res.writeHead(500, { 'Content-Length': 100 }); res.write('no'); setTimeout(() => res.socket.destroy(), 20); return }
    if (t === 'badstall') { res.writeHead(500, { 'Content-Length': 100 }); res.write('no'); return }
    if (t === 'hang') return
    if (t === 'badslow') { res.writeHead(500); const i = setInterval(() => res.write('no '), 50); res.on('close', () => clearInterval(i)); return }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    if (t === 'stall') { res.write(Buffer.alloc(4, 1)); return }
    if (t === 'cut') { res.write(Buffer.alloc(400, 1)); setTimeout(() => res.socket.destroy(), 20); return }
    if (t === 'fast') { const i = setInterval(() => res.write(Buffer.alloc(200, 1)), 10); res.on('close', () => clearInterval(i)); return }
    if (t === 'slow') { const i = setInterval(() => res.write(Buffer.alloc(200, 1)), 50); res.on('close', () => clearInterval(i)); return }
    const pcm = pcmOf(t)
    for (const part of [pcm.subarray(0, 3), pcm.subarray(3, 6), pcm.subarray(6)]) { res.write(part); await sleep(5) }
    rec.done = true
    res.end()
  })
}

// A listener as the page's /audio route gives it: writeHead, write, and a close event.
class Listener extends EventEmitter {
  constructor() { super(); this.status = 0; this.headers = {}; this.chunks = [] }
  writeHead(status, headers) { this.status = status; this.headers = headers; return this }
  write(b) { this.chunks.push(Buffer.from(b)); return true }
  end() { this.emit('close') }
  get audio() { return Buffer.concat(this.chunks.filter(c => c.some(x => x))) }  // without the keep-alive silence
}

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const server = http.createServer(handler)
const port = await listen(server)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-speech-'))
const refWav = path.join(dir, 'ref.wav')
fs.writeFileSync(refWav, Buffer.from('RIFF-fake-wav'))

const errors = []
const make = (tts, opts = {}) => openaiSpeech({ url: `http://127.0.0.1:${port}`, ...tts }, { onError: m => errors.push(m), ...opts })

try {
  // --- request fields, the audio, the header, the order
  {
    const s = make({ rate: 22050, ref_wav: refWav, request: { model: 'm', voice: 'v', speed: 1.1 } })
    const l = new Listener()
    s.listen(l)
    assert.equal(l.status, 200)
    assert.equal(l.headers['X-Wingman-Rate'], '22050', 'the rate of the server goes to the page in a header')
    assert.equal(l.chunks.length, 1, 'listen() writes silence at once: Node sends the headers only with the first bytes')
    s.say('hello')
    s.say('world')
    await until(() => l.audio.length === pcmOf('helloworld').length, 'the audio of both texts arrives')
    assert.deepEqual(l.audio, pcmOf('helloworld'), 'the PCM arrives unchanged and in order')
    assert.ok(l.chunks.every(c => c.length % 2 === 0), 'every write holds whole samples')
    const [a, b] = requests.slice(-2)
    assert.equal(a.path, '/v1/audio/speech')
    assert.equal(a.method, 'POST')
    assert.deepEqual({ ...a.body, ref_audio: undefined }, { model: 'm', voice: 'v', speed: 1.1, input: 'hello', stream: true, stream_format: 'audio', response_format: 'pcm', ref_audio: undefined })
    assert.equal(a.body.ref_audio, `data:audio/wav;base64,${Buffer.from('RIFF-fake-wav').toString('base64')}`)
    assert.equal(b.body.input, 'world')
    s.close()
  }

  // --- "stream": null in tts.request leaves the field out (speech.cpp refuses a field that it does not know)
  {
    const s = make({ request: { voice: 'v', stream: null } })
    const before = requests.length
    s.say('plain')
    await until(() => requests.length === before + 1 && requests[before].done, 'the text without stream is said')
    assert.deepEqual(requests[before].body, { voice: 'v', input: 'plain', stream_format: 'audio', response_format: 'pcm' })
    s.close()
  }

  // --- the default rate is 24000; stop() closes the open request and drops the queue
  {
    const s = make({})
    const l = new Listener()
    s.listen(l)
    assert.equal(l.headers['X-Wingman-Rate'], '24000')
    const before = requests.length
    s.say('slow')
    s.say('never')
    await until(() => l.audio.length > 0, 'the slow text starts')
    s.stop()
    await until(() => requests[before].closed, 'stop() closes the request of the text that is said')
    const got = l.audio.length
    await sleep(200)
    assert.equal(l.audio.length, got, 'no audio of the stopped text arrives after the stop')
    assert.equal(requests.length, before + 1, 'the queued text is dropped')
    s.say('after')
    await until(() => requests.length === before + 2, 'a text after the stop is said')
    // A stop is not an error, also for a text whose server answers with an error
    errors.length = 0
    s.say('badslow')
    await until(() => requests.length === before + 3, 'the text with the slow error starts')
    await sleep(100)
    s.stop()
    await until(() => requests[before + 2].closed, 'stop() closes the request of the slow error')
    await sleep(100)
    assert.deepEqual(errors, [], 'a stop is not an error')
    s.close()
  }

  // --- an HTTP error and a stall are reported, and the next text is still said
  {
    errors.length = 0
    const s = make({ timeout: 0.3 })
    const l = new Listener()
    s.listen(l)
    s.say('bad')
    s.say('badcut')
    s.say('stall')
    s.say('badstall')
    s.say('cut')
    s.say('ok')
    await until(() => l.audio.toString('latin1').includes(pcmOf('ok').toString('latin1')), 'the text after the errors is said')
    await sleep(100)
    assert.equal(errors.length, 5, `one error for each failed text: ${JSON.stringify(errors)}`)
    assert.match(errors[0], /HTTP 500/)
    assert.match(errors[1], /HTTP 500/)
    assert.match(errors[2], /no audio/)
    assert.match(errors[3], /no audio/)
    assert.match(errors[4], /before its end/)
    s.close()
  }

  // --- a server that is not up yet: the text waits for it
  {
    const late = http.createServer(handler)
    const p = await listen(late)
    await new Promise(r => late.close(r))  // the port is free now: connections are refused
    const s = openaiSpeech({ url: `http://127.0.0.1:${p}`, wait: 5 }, { onError: m => errors.push(m) })
    const l = new Listener()
    s.listen(l)
    errors.length = 0
    s.say('late')
    await sleep(400)
    late.listen(p, '127.0.0.1')
    await until(() => l.audio.length === pcmOf('late').length, 'the text is said when the server is up', 5000)
    assert.deepEqual(errors, [], 'a refused connection within tts.wait is not an error')
    s.close()
    late.close()
  }

  // --- the warm-up texts come first, and no listener gets their audio
  {
    const before = requests.length
    const s = make({ warm_up: ['warm1', 'warm2'] })
    const l = new Listener()
    s.listen(l)
    s.say('real')
    await until(() => l.audio.length === pcmOf('real').length, 'the real text is said')
    assert.deepEqual(requests.slice(before).map(r => r.body.input), ['warm1', 'warm2', 'real'])
    assert.deepEqual(l.audio, pcmOf('real'), 'only the real text reaches the listener')
    s.close()
  }

  // --- a stop (a barge-in at the start of the session) does not drop the warm-up
  {
    const before = requests.length
    const s = make({ warm_up: ['warm1', 'warm2'] })
    s.say('dropped')
    await until(() => requests.length > before, 'the first warm-up text is sent')
    s.stop()
    s.say('after')
    await until(() => requests.length === before + 3, 'the texts after the stop are said')
    assert.deepEqual(requests.slice(before).map(r => [r.body.input, r.closed]), [['warm1', false], ['warm2', false], ['after', false]])
    s.close()
  }

  // --- a closed client says nothing more: not a warm-up text that waits for the server, not one that is open
  {
    const late = http.createServer(handler)
    const p = await listen(late)
    await new Promise(r => late.close(r))
    const before = requests.length
    const s = openaiSpeech({ url: `http://127.0.0.1:${p}`, wait: 5, warm_up: ['waiting'] }, { onError: m => errors.push(m) })
    errors.length = 0
    await sleep(300)
    s.close()
    late.listen(p, '127.0.0.1')
    await sleep(1500)
    late.close()
    assert.equal(requests.length, before, 'a closed client does not send its warm-up text when the server comes up')
    const h = make({ warm_up: ['hang'] })
    await until(() => requests.length === before + 1, 'the warm-up text is open')
    h.close()
    await sleep(100)
    assert.deepEqual(errors, [], 'a close is not an error')
  }

  // --- an idle stream gets silence; a closed listener gets nothing more
  {
    const s = make({}, { keepaliveMs: 50 })
    const l = new Listener()
    s.listen(l)
    await until(() => l.chunks.length >= 2, 'silence on an idle stream')
    assert.ok(l.chunks.every(c => c.length > 0 && !c.some(x => x)), 'the keep-alive is silence')
    // While speech arrives, no silence: a TCP read can join it to the speech, and the page then plays a gap.
    s.say('fast')
    await until(() => l.audio.length > 0, 'the fast text starts')
    const from = l.chunks.length
    await sleep(200)
    assert.ok(l.chunks.slice(from).every(c => c.some(x => x)), 'no keep-alive while speech arrives')
    s.stop()
    l.emit('close')
    const n = l.chunks.length
    await sleep(150)
    assert.equal(l.chunks.length, n, 'a closed listener gets no more writes')
    s.close()
  }
  console.log('ok: speech.mjs')
} finally {
  server.close()
  fs.rmSync(dir, { recursive: true })
}
