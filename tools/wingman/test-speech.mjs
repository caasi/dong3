#!/usr/bin/env node
// Checks plugins/wingman/server/speech.mjs, the client for an OpenAI-compatible /v1/audio/speech server
// (tts.api "openai"), against a fake server:
// - the request has the fields of tts.request, ref_audio from tts.ref_wav, and the stream fields;
//   "stream": null in tts.request leaves the stream field out;
// - the PCM of the server goes to every listener unchanged, in writes of whole samples;
// - texts are said one after the other, in order;
// - a text goes out in as few requests as its length permits, cut at the end of a sentence, with a pause between two
//   requests of one reply; a piece with no letter and no digit joins its neighbour; a stop or an error on one request
//   drops the other requests of its reply;
// - stop() closes the open request, drops the queue, and sends no more audio of the stopped texts;
// - a server that is not up yet is tried again until tts.wait has passed;
// - an HTTP error, a stalled stream or a stream cut before its end is reported, and the next text is still said;
// - the warm-up texts are said first, their audio goes to no listener, and a stop does not drop them;
// - tts.gain_db scales each sample, rounds it, and clips it to the 16-bit range; a gain of 0 dB keeps the bytes;
//   the client refuses a gain_db that is not a number;
// - an idle stream gets silence, and only when it is idle; the listener gets the rate of the server in a header,
//   and bytes at once;
// - pauses() counts the times the page runs out of audio, as the page plays the stream: one clock across texts,
//   no pause for the time before a text that came after all audio had played, none after a stop, none while no
//   page listens, none across a new page, none for a warm-up text; a chunk of exact zeros does not play (the page
//   skips it); each pause is given once;
// - each text opens its own connection: no idle connection is reused.
// Usage: node tools/wingman/test-speech.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { openaiSpeech, urlProblem, sentences, requests: requests_ } = await import(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/wingman/server/speech.mjs'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(ok, what, ms = 3000) {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(10) }
}

// The fake server. Each request is recorded; the reply for a text is chosen by the text:
// 'bad' -> HTTP 500. 'badcut' -> HTTP 500, part of the body, then the connection is cut. 'stall' -> one chunk,
// then nothing. 'badstall' -> HTTP 500, part of the body, then nothing. 'hang' -> no answer at all.
// 'badslow' -> HTTP 500, then a part of the body every 50 ms until the client closes. 'cut' -> a chunk, then the connection is cut. 'slow' -> a chunk every 50 ms until the client closes.
// 'fast' -> a chunk every 10 ms until the client closes. 'gappy' -> a chunk, 150 ms of nothing, a chunk, the end.
// 'delayed' -> 150 ms of nothing, then a chunk. 'long' -> 0.3 s of audio (at 24000 Hz) at once.
// 'hold' -> 0.1 s of audio, the end 600 ms later. A text that starts with 'tardy ' -> 1300 ms of nothing, then a chunk;
// with 'soon ' -> 750 ms of nothing, then a chunk.
// 'leadzero' -> 0.1 s of exact zeros, 10 ms later a chunk.
// 'zeros' -> a chunk, 10 ms later 0.2 s of exact zeros (a chunk of its own), 150 ms of nothing, a chunk.
// 'tone' -> the samples of TONE, the first chunk ends inside a sample.
// Any other text -> PCM of the text's bytes in three uneven chunks (the first one ends inside a sample).
const requests = []
const TONE = [1000, -1000, 30000, -30000, 32767, -32768, 1, 0]
const int16 = xs => { const b = Buffer.alloc(2 * xs.length); xs.forEach((x, i) => b.writeInt16LE(x, 2 * i)); return b }
const samples = b => Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(2 * i))
const pcmOf = text => Buffer.from(Array.from(Buffer.from(text), b => [b, 1]).flat())  // 2 bytes per character
function handler(req, res) {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', async () => {
    const rec = { path: req.url, method: req.method, body: JSON.parse(raw), closed: false, done: false, socket: req.socket }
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
    if (t === 'gappy') { res.write(Buffer.alloc(200, 1)); await sleep(150); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t === 'delayed') { await sleep(150); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t === 'leadzero') { res.write(Buffer.alloc(2 * 2400)); await sleep(10); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t === 'zeros') { res.write(Buffer.alloc(200, 1)); await sleep(10); res.write(Buffer.alloc(2 * 4800)); await sleep(150); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t === 'hold') { res.write(Buffer.alloc(2 * 2400, 1)); await sleep(600); rec.done = true; res.end(); return }
    if (t.startsWith('soon ')) { await sleep(750); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t.startsWith('tardy ')) { await sleep(1300); res.write(Buffer.alloc(200, 1)); rec.done = true; res.end(); return }
    if (t === 'long') { res.write(Buffer.alloc(2 * 7200, 1)); rec.done = true; res.end(); return }
    if (t === 'slow') { const i = setInterval(() => res.write(Buffer.alloc(200, 1)), 50); res.on('close', () => clearInterval(i)); return }
    const pcm = t === 'tone' ? int16(TONE) : pcmOf(t)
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
    assert.notEqual(a.socket, b.socket, 'each text opens its own connection: a reused idle one can be closed by the server as the text is sent')
    s.close()
  }

  // --- as few requests as the length permits: an engine loses the end of a text of more than about 25 s of audio
  // (backends.md, "TTS with an OpenAI-compatible server"), and it says a short text slowly
  {
    const W = n => Array.from({ length: n }, (_, i) => `w${i}`).join(' ') + '.'  // a sentence of n words: 2n units
    const zh = n => '字'.repeat(n) + '。'                                         // a sentence of n characters: n units
    for (const [text, want] of [
      // A request is a part of the text as it is: a reply of one request goes out with no change but its outer white space.
      ['One. Two!  v1.2 is out?\n三。四；five', ['One. Two!  v1.2 is out?\n三。四；five']],
      ['  He said "Stop!" Then he left.\n', ['He said "Stop!" Then he left.']],
      ['First item\nSecond item', ['First item\nSecond item']],
      [`${W(20)} ${W(20)} ${W(20)}`, [`${W(20)} ${W(20)}`, W(20)]],
      [`${W(40)}\n${W(10)}`, [W(40), W(10)]],
      [zh(50) + zh(30) + zh(20), [zh(50) + zh(30), zh(20)]],
      [`${zh(40)}${W(20)}`, [`${zh(40)}${W(20)}`]],
      [W(60), [W(60)]],
      // A request of less than 16 units is said slowly: it joins a neighbour when the two have at most 100 units.
      [`${W(40)} Shall I merge it?`, [`${W(40)} Shall I merge it?`]],
      [`Done. ${W(40)}`, [`Done. ${W(40)}`]],
      [`${W(30)} ${W(30)} ok.`, [W(30), `${W(30)} ok.`]],
      [`Done. ${W(60)} ok.`, ['Done.', W(60), 'ok.']],
      [`${W(40)} ${W(7)} ${W(40)}`, [`${W(40)} ${W(7)}`, W(40)]],
      [' \n ', []],
    ]) assert.deepEqual(requests_(text), want, `requests(${JSON.stringify(text.slice(0, 40))})`)
    // A piece with no letter and no digit is not a sentence of its own: the server makes a sound for "!" (IndexTTS).
    for (const [text, want] of [
      ['What?! Really!!', ['What?!', 'Really!!']],
      ['真的嗎？！太好了。', ['真的嗎？！', '太好了。']],
      ['她問「好嗎？」', ['她問「好嗎？」']],
      ['Hmm.\n...\nok', ['Hmm.\n...', 'ok']],
      ['... ok', ['... ok']],
      ['?!\n...', []],
      ['1. First.', ['1.', 'First.']],
      // A closing quote or bracket directly after the end of a sentence belongs to that sentence.
      ['他問「好嗎？」然後他走了。', ['他問「好嗎？」', '然後他走了。']],
      ['He said "Stop!" Then he left.', ['He said "Stop!"', 'Then he left.']],
      ['(Really?) Yes. He said "No." Then "v1.2." And', ['(Really?)', 'Yes.', 'He said "No."', 'Then "v1.2."', 'And']],
      ['Is it? "Yes" he said.', ['Is it?', '"Yes" he said.']],
    ]) assert.deepEqual(sentences(text), want, `sentences(${JSON.stringify(text)})`)

    const s = make({})
    const l = new Listener()
    s.listen(l)
    const before = requests.length
    s.say('One. Two!')
    await until(() => requests.at(-1).body.input === 'One. Two!' && requests.at(-1).done, 'a short reply is said')
    assert.equal(requests.length, before + 1, 'a short reply is one request')
    assert.deepEqual(l.audio, pcmOf('One. Two!'), 'a reply of one request has no pause added')
    // Two requests of one reply: 0.5 s of samples of value 1 between them. The page skips exact zeros.
    const pause = int16(Array(12000).fill(1))
    const two = Buffer.concat([pcmOf('One. Two!'), pcmOf(W(40)), pause, pcmOf(W(10))])
    s.say(`${W(40)} ${W(10)}`)
    await until(() => l.audio.length === two.length, 'the audio of both requests and the pause arrives')
    assert.deepEqual(requests.slice(before + 1).map(r => r.body.input), [W(40), W(10)], 'the requests of a long reply, in order')
    assert.deepEqual(l.audio, two, 'a pause between two requests of one reply, and none after the last')
    s.say(' \n ')
    s.say('last')
    await until(() => requests.at(-1).body.input === 'last' && requests.at(-1).done, 'the text after an empty one is said')
    assert.equal(requests.length, before + 4, 'a text with no sentence makes no request')
    assert.equal(l.audio.length, two.length + pcmOf('last').length, 'no pause between two replies')
    // An error on one request drops the other requests of that reply: one error line and one wait for a reply.
    errors.length = 0
    const mark = requests.length
    s.say(`bad\n${W(50)} ${W(10)}`)
    s.say('next')
    await until(() => requests.at(-1).body.input === 'next' && requests.at(-1).done, 'the reply after a failed one is said')
    assert.deepEqual(requests.slice(mark).map(r => r.body.input), ['bad', 'next'], 'an error drops the other requests of its reply')
    assert.equal(errors.length, 1, 'one error for the reply')
    // A stop drops the requests of the reply that are not sent yet.
    const stopFrom = requests.length
    s.say(`slow\n${W(50)} ${W(10)}`)
    await until(() => requests.at(-1).body.input === 'slow' && l.audio.length > two.length + pcmOf('last').length, 'the first request plays')
    const chunksBefore = l.chunks.length
    s.stop()
    s.say('after')
    await until(() => requests.at(-1).body.input === 'after' && requests.at(-1).done, 'the text after the stop is said')
    await sleep(20)
    assert.deepEqual(requests.slice(stopFrom).map(r => r.body.input), ['slow', 'after'], 'a stop drops the other requests')
    assert.ok(!l.chunks.slice(chunksBefore).some(c => c.equals(pause)), 'no pause after the request that a stop closed')
    s.close()
  }

  // --- tts.gain_db: each sample is scaled, rounded, and clipped to the 16-bit range
  for (const [gainDb, want] of [
    [-6, TONE.map(x => Math.round(x * 10 ** (-6 / 20)))],
    [6, [1995, -1995, 32767, -32768, 32767, -32768, 2, 0]],
    [0, TONE],
  ]) {
    const s = make({ gain_db: gainDb })
    const l = new Listener()
    s.listen(l)
    s.say('tone')
    await until(() => l.audio.length === 2 * TONE.length, `the tone arrives with a gain of ${gainDb} dB`)
    assert.deepEqual(samples(l.audio), want, `gain ${gainDb} dB`)
    assert.ok(l.chunks.every(c => c.length % 2 === 0), 'every write holds whole samples')
    s.close()
  }

  // The client refuses a gain that is not a number: a daemon that starts again without a reload gives the session
  // a config that no check has read, and a gain of NaN plays silence with no error.
  for (const bad of ['loud', '-6 dB', '-6']) assert.throws(() => make({ gain_db: bad }), /tts\.gain_db is not a number/, `gain_db ${bad}`)
  // A gain of 1e5 dB is Infinity, and one of -1000 dB is 0: both play silence.
  for (const bad of [1e5, -1000, 40.1, -60.1]) assert.throws(() => make({ gain_db: bad }), /tts\.gain_db .* -60 to \+40 dB/, `gain_db ${bad}`)
  for (const good of [-60, 40]) make({ gain_db: good }).close()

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
  // --- pauses on the page: the audio comes slower than the page plays it
  {
    const said = async text => {  // waits for a new request of the text: the last request can be one of the same text
      const from = requests.length
      s.say(text)
      await until(() => requests.slice(from).some(r => r.body.input === text && r.done), `${text} is said`)
      await sleep(20)
    }
    const s = make({}, { leadS: 0.05 })
    await said('gappy')
    assert.equal(s.pauses(), null, 'no page listens: no pause')
    const page = new Listener()
    s.listen(page)
    await said('hello')
    assert.equal(s.pauses(), null, 'a text that comes in time gives no pause')
    await said('gappy')
    const p = s.pauses()
    assert.equal(p?.count, 1, 'a chunk after the page ran out of audio is one pause')
    assert.ok(p.seconds > 0.1 && p.seconds < 0.5, `the pause lasts about 150 ms: ${p.seconds}`)
    assert.equal(s.pauses(), null, 'a pause is given once')
    await sleep(100)
    await said('delayed')
    assert.equal(s.pauses(), null, 'a text that came after all audio had played: the wait before it is not a pause')
    s.say('hello'); await said('delayed')
    assert.equal(s.pauses()?.count, 1, 'a text that was queued while audio played, and came after it: one pause')
    s.say('long'); await said('delayed')
    assert.equal(s.pauses(), null, 'a late text while the page still plays the text before it: no pause')
    // The pause between two requests of one reply is on the same clock: the page plays it after the audio that it has.
    {
      const W50 = `${Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ')}.`
      const run = async (leadS, second, what) => {
        const s = make({}, { leadS })
        s.listen(new Listener())
        s.say(`hold\n${second}`)
        await until(() => requests.at(-1).body.input === second && requests.at(-1).done, what, 5000)
        await sleep(20)
        const p = s.pauses()
        s.close()
        return p
      }
      // hold: 0.1 s of audio from 1.0 s, its end at 0.6 s, then 0.5 s of pause: the page has audio to 1.6 s.
      assert.equal(await run(1, `soon ${W50}`, 'the request at 1.35 s'), null, 'a request that comes while the added pause plays: no pause')
      assert.equal((await run(1, `tardy ${W50}`, 'the request at 1.9 s'))?.count, 1, 'a request that comes after the added pause has played: one pause')
      // hold: 0.1 s of audio from 0.2 s, so the page runs out at 0.3 s, before the end of the request at 0.6 s.
      assert.equal((await run(0.2, W50, 'the request after a late end'))?.count, 1, 'a request that ends after its audio has played: one pause before the added pause')
    }
    await sleep(400)
    await said('hello')  // its audio still plays (lead 50 ms) when the stop comes
    s.stop(); await said('delayed')
    assert.equal(s.pauses(), null, 'a stop drops the audio of the page, which starts again with the next text: no pause')
    await sleep(400)
    await said('hello')
    page.emit('close'); s.listen(new Listener()); await said('delayed')  // a reload of the page
    assert.equal(s.pauses(), null, 'a new page has no audio of the old one: no pause')
    await sleep(400)
    await said('zeros')
    assert.equal(s.pauses()?.count, 1, 'exact zeros do not play on the page, so the chunk after them comes after a pause')
    await sleep(400)
    await said('leadzero')
    assert.equal(s.pauses(), null, 'a text that came after all audio had played, with zeros first: still no pause')
    s.close()
    const w = make({ warm_up: ['gappy'] }, { leadS: 0.05 })
    await until(() => requests.at(-1)?.body.input === 'gappy' && requests.at(-1).done, 'the warm-up text is said')
    await sleep(20)
    assert.equal(w.pauses(), null, 'a warm-up text goes to no page, so it gives no pause')
    w.close()
  }
  {
    // A request that throws: node:http refuses this timeout. speak() must not reject, or Node ends the process (#184).
    const before = errors.length
    const s = make({ timeout: '5m' })
    s.say('Throws.')
    await until(() => errors.length > before, 'a request that throws gives an error line')
    assert.match(errors.at(-1), /^TTS: /)
    s.say('Throws again.')
    await until(() => errors.length > before + 1, 'the queue goes on after a request that throws')
    s.close()
    // The check of tts.url reads the URL as the client requests it: with a path after it.
    const say = 'tts.url is not an http: URL (the /say contract has no TLS; a server with https needs tts.api "openai")', openai = 'tts.url is not an http: or https: URL'
    assert.equal(urlProblem({ url: 'http://127.0.0.1:9' }), null)
    assert.equal(urlProblem({ url: 'http://127.0.0.1:9/' }), null)
    assert.equal(urlProblem({ url: ' http://127.0.0.1:9' }), null, 'a space in front: the request accepts it')
    assert.equal(urlProblem({ url: 'http://127.0.0.1:9 ' }), say, 'a space at the end is in the port after the path is added')
    assert.equal(urlProblem({ url: 'https://127.0.0.1:9' }), say)
    assert.equal(urlProblem({ url: 'localhost:8000' }), say, 'no scheme: the host parses as the protocol')
    assert.equal(urlProblem({ url: 'http://127.0.0.1:99999' }), say)
    assert.equal(urlProblem({ url: ['http://127.0.0.1:9'] }), say, 'not a string')
    assert.equal(urlProblem({ url: 'https://127.0.0.1:9', api: 'openai' }), null)
    assert.equal(urlProblem({ url: 'localhost:8000', api: 'openai' }), openai)
    assert.equal(urlProblem({ url: 'ftp://127.0.0.1', api: 'openai' }), openai)
  }
  console.log('ok: speech.mjs')
} finally {
  server.close()
  fs.rmSync(dir, { recursive: true })
}
