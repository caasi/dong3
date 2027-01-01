#!/usr/bin/env node
// Checks the script of plugins/wingman/server/page.html in Node, with a stub DOM (no browser):
// - an error line plays the ALERT cue, but not in the replayed history;
// - a lost /audio or /events stream is one small line at the loss and one at the recovery, also over many retries;
// - only a loss that lasts LOST_MS adds one error line;
// - the audio watchdog aborts a stream that sends no bytes, and the page connects again;
// - LOCK (keep the screen on): a tap takes a wake lock and disables the other controls (also drop, paste and Space);
//   the button acts on the release, and only a release after HOLD_MS ends the mode (pointer or key);
//   the lock is taken again when the page is visible again; a lock lost in the mode ends it with a quiet line;
//   a lock that arrives after the end or the stop is released; a failed first lock is an error line;
// - a visible page resumes an AudioContext that is not running (iOS: 'interrupted' after a lock);
// - the PTT key: a tap switches push-to-talk on and off, a hold in push-to-talk talks, and Space and the key do not end
//   the utterance of the other;
// - the log puts the newest message at the bottom; the meter lights its bars from the levels.
// - the lamps of the ASR and the TTS backend (#176): the class and the label of each lamp follow the ready event; the
//   display shows the id and each message in turn while a lamp is not up, and a new message at once; the meter dims
//   while the ASR is not up, and an utterance still starts (also with PTT); the DONE cue plays only when the ASR
//   becomes up after it was not.
// The page runs with &debug, so the small lines of a loss and a recovery show. The test does not check that a page
// without &debug hides them.
// The time constants of the page are made shorter here, so the test runs in about 2 s.
// Usage: node tools/wingman/test-page.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/wingman/server/page.html')
let src = /<script>\n([\s\S]*)<\/script>/.exec(fs.readFileSync(PAGE, 'utf8'))[1]
// The page loads KaTeX and the formula extension after marked (#257). The stubs below stand in for the three files.
assert.match(fs.readFileSync(PAGE, 'utf8'), /<script src=lib\/marked\.js><\/script>[\s\S]*<link rel=stylesheet href=lib\/katex\.css><script src=lib\/katex\.js><\/script><script src=lib\/math\.js><\/script>\n<style>/, 'page.html loads KaTeX, its style sheet and math.js')
// The server puts the stream setting in the page (#169). Pieces of 100 ms keep the test short.
assert.match(src, /const STREAM=\{\{STREAM\}\};/, 'page.html takes the stream setting from the server')
src = src.replace('{{STREAM}}', '{"tag":"on","pieceMs":100}')
// The server also puts the ready state of the backends in the page (#176). Here both are up.
assert.match(src, /const READY=\{\{READY\}\};/, 'page.html takes the ready state from the server')
src = src.replace('{{READY}}', '{"asr":{"tag":"up"},"tts":{"tag":"up"}}')
for (const [name, ms] of [['LOST_MS', 600], ['RETRY_MS', 30], ['WATCHDOG_MS', 200], ['HOLD_MS', 150], ['TAP_MS', 60], ['RESUME_WAIT_MS', 80], ['PIECE_WAIT_MS', 150], ['SID_MS', 120], ['SCROLL_MS', 30], ['EMPTY_MS', 100]]) {
  const re = new RegExp(`\\b${name}=\\d+`)
  assert.match(src, re, `page.html defines ${name}`)
  src = src.replace(re, `${name}=${ms}`)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const items = [], cues = []
const el = () => {
  const d = { dataset: {}, style: { setProperty(k, v) { this[k] = v } }, children: [], classes: [], value: '', textContent: '',
    attrs: {}, setAttribute(k, v) { d.attrs[k] = String(v) },
    classList: { add: c => d.classes.push(c) },
    prepend() {}, append(...xs) { d.children.push(...xs) }, addEventListener() {},
    remove: () => items.splice(items.indexOf(d), 1) }
  return d
}
// items: the lines of the log, oldest first, as the page appends them
// atAppend: the classes and parts of a line when it enters the log, and the text of each part then; the log scrolls to
// the line at that height
const log = { append: d => { d.atAppend = { classes: [...d.classes], children: [...d.children], texts: d.children.map(c => c.textContent) }; items.push(d) }, querySelectorAll: () => items.filter(d => d.dataset.from === 'server'),
  scrollHeight: 1000, clientHeight: 400, clientWidth: 390, top: 600, on: {}, style: {},
  get scrollTop() { return this.top }, set scrollTop(v) { this.top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)) },
  addEventListener(type, f) { (this.on[type] ??= []).push(f) }, scroll() { this.on.scroll?.forEach(f => f()) },
  focused: 0, focus() { this.focused++ } }
const resized = []  // the callbacks of ResizeObserver; the test calls them after it changes the size of the log

// Each fetch of /audio takes the next step; with no step left it fails.
// 'fail': rejects. 'silent': 200, one block of silence, then no bytes until aborted.
// 'open': 200, a block of silence every 50 ms, until the test calls cut() (the stream ends).
// { kind: 'voice', rate }: as 'open', but the first block is speech, and rate (if given) is the X-Wingman-Rate header.
const steps = []
let audioCalls = 0, cut = () => {}
const rates = []  // the sample rate of each buffer that the page makes
// /utt answers after 60 ms with uttStatus.
let uttStatus = 204, uttBody = ''
const uttUrls = []
// Each POST /lock of the page (#170): the value of on.
const lockPosts = []
// The requests of the stream test (#169): each /piece and /utt, with its query and the size of its body.
// A piece answers after 20 ms with pieceStatus(query); 'stall' gives no answer until the page aborts the request; the last piece answers as /utt does. inflight counts the
// requests that run at the same time.
const sent = []
let pieceStatus = () => 204, inflight = 0, maxInflight = 0
function fetchStub(url, opts = {}) {
  if (/^(piece|utt)/.test(String(url))) {
    const [path, query] = String(url).split('?'), p = new URLSearchParams(query)
    sent.push({ path, p, bytes: opts.body?.byteLength ?? 0 })
    if (path === 'piece' && p.get('last') !== '1') {
      inflight++; maxInflight = Math.max(maxInflight, inflight)
      if (pieceStatus(p) === 'stall') return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => { inflight--; reject(new Error('aborted')) }))
      return sleep(20).then(() => { inflight--; return { ok: true, status: p.get('cancel') ? 204 : pieceStatus(p) } })
    }
  }
  if (String(url).startsWith('piece')) return sleep(60).then(() => ({ ok: uttStatus < 300, status: uttStatus, text: () => Promise.resolve(uttBody) }))
  if (String(url).startsWith('utt')) uttUrls.push(String(url))
  if (String(url).startsWith('lock')) lockPosts.push(new URLSearchParams(String(url).split('?')[1]).get('on'))
  if (String(url).startsWith('utt')) return sleep(60).then(() => ({ ok: uttStatus < 300, status: uttStatus, text: () => Promise.resolve(uttBody) }))
  if (!String(url).startsWith('audio')) return Promise.resolve({ ok: true, status: 204 })
  audioCalls++
  const step = steps.shift() ?? 'fail'
  if (step === 'fail') return Promise.reject(new Error('connection refused'))
  let first = true, ended = false
  const open = step === 'open' || step.kind === 'voice'
  if (open) cut = () => { ended = true }
  const silence = () => ({ value: new Uint8Array(480), done: false })
  const reader = { read: () => new Promise((resolve, reject) => {
    opts.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    if (first) { first = false; resolve(step.kind === 'voice' ? { value: new Uint8Array(480).fill(1), done: false } : silence()) }
    else if (open) setTimeout(() => resolve(ended ? { done: true } : silence()), 50)
  }) }
  const headers = { get: name => (name === 'X-Wingman-Rate' && step.rate) || null }
  return Promise.resolve({ ok: true, status: 200, headers, body: { getReader: () => reader } })
}

// An element whose event handlers the test can call: fire(type, event).
const target = (pressed) => { const h = {}, cls = new Set(), attrs = pressed === undefined ? {} : { 'aria-pressed': String(pressed) }
  return Object.assign(el(), { disabled: false, readOnly: false, hidden: false, blur() {}, focus() {}, contains: () => false,
  classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) },
  setAttribute: (k, v) => { attrs[k] = String(v) }, getAttribute: k => attrs[k] ?? null,
  addEventListener: (type, f) => { (h[type] ||= []).push(f) }, fire: (type, e = {}) => (h[type] || []).forEach(f => f(e)) }) }
const doc = target()
// A fake wake lock: each request makes a sentinel; wake.fail makes the next request fail; wake.delay (ms) makes
// the requests slow. A sentinel fires 'release' when it is released, by the page (release) or by the system (lose).
const wake = { requests: [], fail: false, delay: 0,
  request(type) { if (this.fail) { this.fail = false; return Promise.reject(new Error('NotAllowedError')) }
    const h = [], s = { type, released: false, addEventListener: (t, f) => { if (t === 'release') h.push(f) },
      lose() { if (s.released) return; s.released = true; h.forEach(f => f({})) },
      release() { s.lose(); return Promise.resolve() } }
    this.requests.push(s); return new Promise(r => setTimeout(() => r(s), this.delay)) } }
const win = {}  // the handlers that the page adds to the window
// (pointer:coarse): the test sets matches and calls the change listeners. keyRow is the row of keys that holds PTT.
const coarse = { matches: false, change: [], addEventListener(type, f) { if (type === 'change') this.change.push(f) } }
const keyRow = { first: null, prepend(x) { this.first = x } }, beforeMeter = []
const audioContexts = [], markedUses = []
let es
const ctx = {
  log, st: { textContent: '' }, paste: target(), dropped: el(), thr: target(), thrv: el(),
  talk: Object.assign(target(false), { parentNode: keyRow }), check: target(true), half: target(false), agc: target(true), meter: Object.assign(el(), { before: x => beforeMeter.push(x) }), awake: target(false), sid: el(), sname: el(), lampasr: target(), lamptts: target(),
  menu: Object.assign(target(), { hidden: true }), menukey: target(false), pastekey: target(false), dropbox: Object.assign(target(), { hidden: true }),
  left: target(false), right: target(false), newest: Object.assign(target(), { hidden: true }),
  document: Object.assign(doc, { createElement: tag => Object.assign(el(), { tagName: tag.toUpperCase() }), visibilityState: 'visible', body: target() }),
  location: { search: '?t=x&debug', pathname: '/c04eed29b95d/' }, URLSearchParams, localStorage: {}, matchMedia: () => coarse,
  navigator: { wakeLock: wake, mediaDevices: { getUserMedia: () => Promise.reject(new Error('no mic in the test')), getSupportedConstraints: () => ({ autoGainControl: true }) } },
  DOMPurify: { sanitize: s => s }, marked: { parse: s => s, use: x => markedUses.push(x) }, katex: { name: 'katex' }, wingmanMath: k => ({ mathOf: k }),
  EventSource: class { static CLOSED = 2; readyState = 0; constructor() { es = this } close() {} },
  AudioContext: class { sampleRate = 48000; state = 'running'; currentTime = 0; destination = {}; resumes = 0
    constructor() { audioContexts.push(this) }
    resume() { this.resumes++; return Promise.resolve() }
    createBuffer(ch, n, rate) { rates.push(rate); return { duration: n / rate, getChannelData: () => new Float32Array(n) } }
    createBufferSource() { return { connect() {}, start() {}, stop() {} } }
    createGain() { return { connect() {} } }
    createAnalyser() { return { fftSize: 0, connect() {}, getFloatTimeDomainData() {} } } },
  Float32Array,
  ResizeObserver: class { constructor(f) { resized.push(f) } observe() {} },
  fetch: fetchStub, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, performance,
  Uint8Array, Int16Array, ArrayBuffer, DataView, Blob, URL, Promise, Date, Math, JSON, Error, String, Number,
  addEventListener: (t, f) => { (win[t] ||= []).push(f) }, console,
}
vm.createContext(ctx)
vm.runInContext(src.replace(/function playCue\(name\)\{/, 'function playCue(name){ __cues.push(name); return;'), Object.assign(ctx, { __cues: cues }))

const lines = cls => items.filter(d => d.className === cls).map(d => d.textContent)
const dbgOf = what => lines('dbg').filter(t => t.includes(what))

// Formulas (#257). The page gives KaTeX to the extension of math.js, and gives the result to marked.
assert.deepEqual(markedUses, [{ mathOf: { name: 'katex' } }], 'the page gives the formula extension to marked')
assert.equal(dbgOf('formulas').length, 0, 'no line about formulas when KaTeX loaded')
console.log('ok: the page gives formulas to KaTeX')
const send = m => es.onmessage({ data: JSON.stringify(m) })

{
  await sleep(50)  // the start of the page: the mic fails in the test, which is an error line
  assert.deepEqual(cues, ['ALERT'], "a page error plays ALERT (here: 'start: no mic')")
  cues.length = 0
  console.log('ok: a page error line plays ALERT')

  send({ kind: 'error', text: 'TTS: old', replay: true })
  assert.deepEqual(cues, [], 'a replayed error plays no cue')
  send({ kind: 'error', text: 'TTS: new' })
  assert.deepEqual(cues, ['ALERT'], 'a live server error plays ALERT')
  cues.length = 0
  console.log('ok: a server error plays ALERT, a replayed one does not')

  // A drop of the speaker check: the line shows the score; the words of the other voice stay closed until a click.
  send({ kind: 'drop', score: 0.18, text: 'words of a video' })
  const drop = items.at(-1), more = drop.children.find(c => c.tagName === 'DETAILS')
  assert.equal(drop.className, 'dbg')
  assert.match(drop.textContent, /not your voice, score 0\.18/)
  assert.ok(!drop.textContent.includes('words of a video'), 'the text is not in the line itself')
  assert.ok(more && !more.open, 'the text is in a closed details element')
  assert.ok(drop.atAppend.children.includes(more), 'the details element is there when the line enters the log')
  assert.deepEqual(more.children.map(c => [c.tagName, c.textContent]), [['SUMMARY', 'show text'], ['SPAN', 'words of a video']])
  assert.equal(drop.dataset.from, 'server', 'a reconnect removes it with the other server lines')
  assert.deepEqual(cues, [], 'the line plays no cue: the page already played DROP for the answer of /utt')
  console.log('ok: a dropped utterance shows its score, and its text only on a click')

  // A reply from Claude: an error reply has the error frame, renders Markdown, and plays ALERT.
  send({ kind: 'reply', text: '**build failed**', level: 'error' })
  assert.deepEqual(items.at(-1).classes, ['error'], 'an error reply has the error frame')
  assert.equal(items.at(-1).className, 'reply', 'an error reply is a reply: its text is Markdown')
  assert.equal(items.at(-1).innerHTML, '**build failed**', 'the text goes through the Markdown renderer (a pass-through stub here)')
  send({ kind: 'reply', text: 'old failure', level: 'error', replay: true })
  assert.deepEqual(items.at(-1).classes, ['error'], 'a replayed error reply keeps its frame')
  send({ kind: 'reply', text: 'test failed', level: 'error' })
  assert.deepEqual(items.at(-1).classes, ['error'], 'a second error reply has the error frame too')
  send({ kind: 'reply', text: 'decide', level: 'attention' })
  assert.deepEqual(items.at(-1).classes, ['attention'])
  assert.deepEqual(items.at(-1).atAppend.classes, ['attention'], 'the frame is there when the line enters the log, so the scroll to the bottom sees its full height')
  send({ kind: 'reply', text: 'fine' })
  assert.deepEqual(items.at(-1).classes, [])
  assert.deepEqual(cues, ['ALERT', 'ALERT', 'ALERT', 'REPLY'], 'error and attention replies play ALERT, a replay plays nothing, an ordinary reply plays REPLY')
  send({ kind: 'reply', text: 'see', images: ['data:image/png;base64,AA==', 'https://example.com/x.png'] })
  assert.deepEqual(items.at(-1).atAppend.children.map(c => [c.tagName, c.src]), [['IMG', 'data:image/png;base64,AA==']], 'an image is in the line when it enters the log, and a URL is not loaded')
  cues.length = 0
  console.log('ok: an error reply has the red frame and plays ALERT, also in the history without a cue')

  // An utterance: the page shows no timing (it goes only to timing.jsonl), but sends the end wait for it.
  const logBefore = items.length
  await ctx.send(new Array(27200).fill(0), 700)
  assert.equal(ctx.st.textContent, '', 'the status clears after a recognized utterance')
  await ctx.send(new Array(8000).fill(0))  // push-to-talk: no end wait
  assert.equal(items.length, logBefore, 'an utterance adds no line to the page log')
  assert.deepEqual(cues.filter(c => c === 'ACK'), ['ACK', 'ACK'], 'each recognized utterance plays ACK')
  assert.deepEqual(uttUrls.map(u => new URLSearchParams(u.split('?')[1]).get('end')), ['700', '0'], 'the page sends the end wait to the server: 0 for push-to-talk')
  // A drop of the speaker check (#120) has its own sound, so a wrong drop is heard with the screen off.
  uttStatus = 200; uttBody = 'dropped'
  await ctx.send(new Array(8000).fill(0))
  assert.equal(cues.at(-1), 'DROP', 'a dropped utterance plays DROP, not ACK')
  uttStatus = 204; uttBody = ''
  // A failed utterance: no ACK, the status clears. A 502 comes with the server's own error line, so the page adds none;
  // any other status has no server line, so the page adds one.
  const errors = () => items.filter(i => i.className === 'error').map(i => i.textContent)
  const errorsBefore = errors().length
  uttStatus = 502
  const failing = ctx.send(new Array(16000).fill(0), 700)
  send({ kind: 'error', text: 'ASR: HTTP 500' })  // what the server broadcasts before its 502
  await failing
  assert.deepEqual(errors().slice(errorsBefore), ['ASR: HTTP 500'], 'a failed recognition shows one error line: the one of the server')
  assert.equal(ctx.st.textContent, '', 'the failure is not in the status')
  uttStatus = 204
  assert.equal(ctx.meter.dataset.st, undefined, 'the id does not blink after a failure')
  assert.deepEqual(cues.filter(c => c === 'ACK'), ['ACK', 'ACK'], 'a failed utterance plays no ACK')
  cues.length = 0
  console.log('ok: an utterance shows no timing on the page, and sends the end wait for timing.jsonl')


  // The first /audio failed at the start, and the page retries every RETRY_MS: one line for the loss, however many tries.
  await sleep(200)
  assert.ok(audioCalls > 3, `the page tries again (${audioCalls} tries)`)
  assert.equal(dbgOf('audio lost').length, 1, 'one line for the loss of the audio')
  steps.push('silent', 'fail', 'fail', 'fail', 'open')
  await until(() => dbgOf('audio reconnected').length === 2, 'the audio reconnects twice')
  assert.equal(dbgOf('audio lost').length, 2, 'the stream that sent no bytes was aborted: a second loss, one line')
  assert.deepEqual(lines('error').filter(t => t.startsWith('audio')), [], 'a short loss is not an error')
  assert.deepEqual(cues, [], 'a loss and a recovery play no cue')
  console.log('ok: a lost audio stream: one line at the loss, one at the recovery; the watchdog aborts a silent stream')

  // A loss that lasts LOST_MS: one error line, with ALERT, however many tries.
  await sleep(300)
  assert.equal(dbgOf('audio lost').length, 2, 'the open stream stays: the watchdog does not abort a stream that sends silence')
  cut()
  await until(() => dbgOf('audio lost').length === 3, 'the loss of the open stream')
  await sleep(900)
  assert.equal(dbgOf('audio lost').length, 3, 'one line for the loss, however many tries')
  assert.deepEqual(lines('error').filter(t => t.startsWith('audio')), ['audio still lost after 60 s: check the TTS service'], 'one error line for a long loss')
  assert.deepEqual(cues, ['ALERT'], 'the error line plays ALERT')
  steps.push('open')
  await until(() => dbgOf('audio reconnected').length === 3, 'the audio reconnects after the long loss')
  console.log('ok: a loss that lasts long gives one error line with ALERT')

  // Here and not with the 502 above: the audio stream fails from the start, and an earlier send would push the test
  // past LOST_MS before 'a short loss is not an error'.
  cues.length = 0
  uttStatus = 404
  await ctx.send(new Array(16000).fill(0), 700)
  uttStatus = 204
  assert.equal(errors().at(-1), 'ASR failed with HTTP 404: the utterance is lost', 'a failure with no server line gets a page line')
  assert.deepEqual(cues, ['ALERT'], 'the page line plays ALERT')
  cues.length = 0
  console.log('ok: a failed utterance with no server line gets one page line')

  // Here for the same reason. No words (#258): nothing went to the session, so no ACK and no failure sound. A line shows for EMPTY_MS, then goes.
  uttStatus = 200; uttBody = 'empty'
  const cuesBefore = cues.length, empties = () => items.filter(i => i.className === 'dbg' && i.textContent === '(no words heard)')
  await ctx.send(new Array(8000).fill(0))
  assert.equal(cues.length, cuesBefore, 'an utterance with no words plays no sound')
  assert.equal(empties().length, 1, 'and shows one small line, as the other lines about what happened to your words')
  assert.equal(ctx.st.textContent, '', 'the status clears')
  await sleep(200)
  assert.equal(empties().length, 0, 'the line goes after EMPTY_MS')
  uttStatus = 204; uttBody = ''
  console.log('ok: an utterance with no words plays no sound, and its line goes')

  // /events: EventSource retries by itself; the page reports the loss once and the recovery once.
  es.onerror(); es.onerror(); es.onerror()
  assert.equal(dbgOf('events lost').length, 1, 'one line for the loss of the events')
  es.onopen()
  assert.equal(dbgOf('events reconnected').length, 1, 'one line for the recovery of the events')
  es.onopen()
  assert.equal(dbgOf('events reconnected').length, 1, 'an open without a loss adds no line')
  console.log('ok: a lost event stream: one line at the loss, one at the recovery')

  // The page plays the PCM at the rate in the X-Wingman-Rate header (tts.api "openai"), else at 24000 (the /say contract).
  steps.push({ kind: 'voice', rate: '22050' }, { kind: 'voice' })
  cut()
  await until(() => rates.length === 1, 'a speech block from a stream with the header')
  assert.equal(rates[0], 22050, 'the buffer has the rate of the header')
  cut()
  await until(() => rates.length === 2, 'a speech block from a stream without the header')
  assert.equal(rates[1], 24000, 'without the header, the rate is 24000')
  console.log('ok: the page plays the PCM at the rate of the X-Wingman-Rate header, else at 24000')

  // Streaming ASR (#169). A piece is 100 ms here: 1600 samples, 3200 bytes of PCM.
  const PIECE = 1600
  const speak = (a, n) => { for (let i = 0; i < n; i++) { a.push(...new Array(PIECE).fill(0)); ctx.streamFeed(a) } }
  const shape = () => sent.map(r => [r.path, r.p.get('seq'), r.p.get('last') || r.p.get('cancel') && 'cancel', r.bytes])
  sent.length = 0; maxInflight = 0
  const a = []
  speak(a, 3)
  a.push(...new Array(500).fill(0))
  await ctx.send(a, 700)
  assert.deepEqual(shape(), [['piece', '0', null, 3200], ['piece', '1', null, 3200], ['piece', '2', null, 3200], ['piece', '3', '1', 1000]],
    'each full piece goes out while the user speaks; the end sends only the rest, with no /utt')
  assert.equal(maxInflight, 1, 'one piece at a time: the next waits for the answer of the one before')
  assert.equal(sent.at(-1).p.get('end'), '700', 'the last piece has the query of /utt')
  assert.equal(cues.at(-1), 'ACK', 'the answer of the last piece plays ACK, as /utt does')
  console.log('ok: a stream sends its pieces in order, one at a time, and only the rest at the end')

  // The partial text: one dim line for each stream, replaced at each piece, removed by partial-end.
  const partialLines = () => items.filter(d => d.classes.includes('partial'))
  send({ kind: 'partial', id: 'aa', text: 'hel' })
  assert.equal(partialLines()[0].atAppend.texts.at(-1), 'hel', 'the line has its text when it enters the log')
  // A longer text makes the line taller: a log at the bottom follows it, a log that the user scrolled up stays.
  const span = partialLines()[0].children.at(-1)
  let shown = span.textContent
  Object.defineProperty(span, 'textContent', { get: () => shown, set: v => { shown = v; log.scrollHeight += 100 } })
  log.scrollTop = 1e9
  send({ kind: 'partial', id: 'aa', text: 'hello' })
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'a log at the bottom follows the partial line')
  log.scrollTop = 100
  send({ kind: 'partial', id: 'aa', text: 'hello th' })
  assert.equal(log.scrollTop, 100, 'a log that the user scrolled up keeps its place')
  log.scrollHeight = 1000; log.top = 600
  send({ kind: 'partial', id: 'aa', text: 'hello' })
  assert.equal(partialLines().length, 1, 'one line for one stream')
  assert.equal(partialLines()[0].children.at(-1).textContent, 'hello', 'the line shows the newest partial text')
  send({ kind: 'partial', id: 'aa', text: '' })
  assert.equal(partialLines().length, 1, 'empty text is a guess that the backend took back: the line stays')
  assert.equal(partialLines()[0].children.at(-1).textContent, '', 'the line shows no words')
  send({ kind: 'partial-end', id: 'aa' })
  assert.equal(partialLines().length, 0, 'partial-end removes the line')
  assert.deepEqual(cues.slice(-1), ['ACK'], 'partial text plays no cue')
  console.log('ok: partial text is one dim line that changes, and goes away at the end')

  // A failed piece ends the stream: no later piece, a cancel, then the whole WAV to /utt.
  sent.length = 0
  pieceStatus = p => p.get('seq') === '1' ? 500 : 204
  const b = []
  speak(b, 3)
  await ctx.send(b, 700)
  pieceStatus = () => 204
  // The cancel and the WAV go to different routes of the server, so their order does not matter.
  await until(() => sent.length === 4, 'the cancel is sent')
  const unordered = xs => [...xs.slice(0, 2), ...xs.slice(2).sort((x, y) => x[0].localeCompare(y[0]))]
  assert.deepEqual(unordered(shape()), [['piece', '0', null, 3200], ['piece', '1', null, 3200], ['piece', null, 'cancel', 0], ['utt', null, null, 44 + 3 * 3200]],
    'after a failed piece: no more pieces, a cancel, and the whole utterance as a WAV')
  // The server does not know the stream (409: a gap, or it dropped the stream; 404: streaming is off now).
  sent.length = 0
  uttStatus = 409
  const c = []
  speak(c, 1)
  const fallback = ctx.send(c, 700)
  await sleep(100); uttStatus = 204  // the /utt after the 409 answers 204
  await fallback
  await until(() => sent.length === 4, 'the cancel is sent')
  assert.deepEqual(unordered(shape()).map(x => x.slice(0, 3)), [['piece', '0', null], ['piece', '1', '1'], ['piece', null, 'cancel'], ['utt', null, null]],
    'a 409 on the last piece: a cancel, and the whole WAV')
  // A piece that gets no answer (a stalled network): the page stops waiting, cancels, and sends the whole WAV.
  sent.length = 0
  pieceStatus = p => p.get('seq') === '0' ? 'stall' : 204
  const stalled = []
  speak(stalled, 2)
  await ctx.send(stalled, 700)
  pieceStatus = () => 204
  await until(() => sent.some(r => r.p.get('cancel')), 'the cancel is sent')
  assert.deepEqual([shape()[0].slice(0, 3), ...shape().slice(1).map(x => x.slice(0, 3)).sort((x, y) => x[0].localeCompare(y[0]))],
    [['piece', '0', null], ['piece', null, 'cancel'], ['utt', null, null]], 'a stalled piece: no later piece, a cancel, and the whole WAV')
  console.log('ok: a failed piece, a stalled piece, or a stream that the server does not know, falls back to the whole WAV')

  // No full piece: nothing was streamed, so the utterance goes to /utt as before.
  sent.length = 0
  await ctx.send(new Array(PIECE - 1).fill(0), 700)
  assert.deepEqual(shape(), [['utt', null, null, 44 + 2 * (PIECE - 1)]], 'a short utterance sends one WAV and no piece')
  // An utterance that ends without a send (too short, a tap, a hidden tab): the next frame finds another utterance.
  sent.length = 0
  const d = []
  speak(d, 2)
  await until(() => sent.length === 2, 'the two pieces are sent')
  ctx.streamFeed([])
  await until(() => sent.some(r => r.p.get('cancel')), 'the dropped stream is cancelled')
  assert.deepEqual(shape().map(x => x.slice(0, 3)), [['piece', '0', null], ['piece', '1', null], ['piece', null, 'cancel']],
    'the pieces of the dropped utterance, then its cancel, after the pieces')
  assert.equal(new Set(sent.map(r => r.p.get('id'))).size, 1, 'the cancel names the dropped stream')
  // The empty utterance that ended it has no piece: a frame of a next utterance drops it with no cancel.
  ctx.streamFeed(new Array(10).fill(0)); await sleep(50)
  assert.equal(sent.filter(r => r.p.get('cancel')).length, 1, 'a dropped utterance with no piece sends no cancel')
  console.log('ok: a short utterance sends a WAV only, and a dropped utterance cancels its stream')

  // The lamps and the display (#176). The page starts from the state that the server put in it: both up.
  const run = code => vm.runInContext(code, ctx), pageBody = ctx.document.body
  const shows = text => ctx.sid.innerHTML === [...text].map(ctx.digit).join('')
  cues.length = 0
  assert.ok(ctx.lampasr.className === 'lamp up' && ctx.lamptts.className === 'lamp up', 'the lamps show the state in the page')
  assert.equal(run('pttStart("test")'), true, 'the ASR is up in the page: push-to-talk starts an utterance')
  run('utt=null')
  send({ kind: 'ready', asr: { tag: 'off' }, tts: { tag: 'starting' } })
  assert.equal(ctx.lampasr.className, 'lamp off')
  assert.equal(ctx.lamptts.className, 'lamp starting')
  assert.equal(ctx.lampasr.getAttribute('aria-label'), 'Speech recognition: waiting to start')
  assert.equal(ctx.lamptts.getAttribute('aria-label'), 'Speech output: loading')
  assert.ok(pageBody.classList.contains('asrwait'), 'the meter dims while the ASR is not up')
  // The lamp informs and does not block: an utterance before the ASR is up goes to the server, which answers with
  // an error line and ALERT. A probe that is wrong then costs a wrong lamp, not lost words.
  assert.equal(run('pttStart("test")'), true, 'push-to-talk starts an utterance while the ASR is not up')
  run('utt=null; status("")')
  assert.ok(shows('ttS LoAd'), 'a new message shows at once, not at the next turn of the display')
  // The display: each message and the id in turn, every SID_MS.
  const seen = new Set()
  for (const end = Date.now() + 1200; Date.now() < end; await sleep(20)) for (const t of ['ttS LoAd', 'ASr LoAd']) if (shows(t)) seen.add(t)
  assert.ok(seen.has('ttS LoAd') && seen.has('ASr LoAd'), `the display shows both messages in turn: ${[...seen]}`)
  send({ kind: 'ready', asr: { tag: 'failed' }, tts: { tag: 'failed' } })
  assert.equal(ctx.lampasr.className, 'lamp failed')
  assert.ok(shows('ttS FAIL'), 'the changed message shows at once')
  const failed = new Set()
  for (const end = Date.now() + 1200; Date.now() < end; await sleep(20)) for (const t of ['ttS FAIL', 'ASr FAIL', 'C04EED29']) if (shows(t)) failed.add(t)
  assert.deepEqual([...failed].sort(), ['ASr FAIL', 'C04EED29', 'ttS FAIL'], 'the display shows the id and the two FAIL messages')
  assert.deepEqual(cues, [], 'no DONE cue while the ASR is not up')
  // The ASR comes up after the page showed it not up: DONE once, the meter is bright, utterances start.
  send({ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'up' } })
  assert.deepEqual(cues, ['DONE'], 'the ASR becomes up: DONE plays once')
  assert.ok(!pageBody.classList.contains('asrwait'))
  assert.equal(ctx.lampasr.className, 'lamp up')
  assert.ok(shows('C04EED29'), 'both up: the display shows the id')
  await sleep(300)
  assert.ok(shows('C04EED29'), 'both up: the id stays still')
  assert.equal(run('pttStart("test")'), true, 'the ASR is up: push-to-talk starts an utterance')
  run('utt=null; status("")')
  send({ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'up' } })
  assert.deepEqual(cues, ['DONE'], 'a message that keeps the ASR up plays no cue')
  // Only the TTS is not up: the display shows its message, and an utterance starts.
  send({ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'starting' } })
  assert.equal(run('pttStart("test")'), true, 'a TTS that is not up does not block the utterance')
  run('utt=null; status("")')
  // A message longer than the 8 digits scrolls one time, as on a pager: its first 8 letters, one step left at a time
  // to its last 8 letters, then the next message. The test makes one message longer; every frame drawn is recorded.
  run("SID_MESSAGES.tts.failed='ttS FAILEd'")
  const frames = [], drawn = Object.getOwnPropertyDescriptor(ctx.sid, 'innerHTML') ?? { value: ctx.sid.innerHTML }
  let html = drawn.value
  Object.defineProperty(ctx.sid, 'innerHTML', { get: () => html, set: v => { html = v; frames.push(v) }, configurable: true })
  const text = h => ['ttS FAIL', 'tS FAILE', 'S FAILEd', 'ASr FAIL', 'C04EED29'].find(t => h === [...t].map(ctx.digit).join('')) ?? '?'
  send({ kind: 'ready', asr: { tag: 'failed' }, tts: { tag: 'failed' } })
  await sleep(120 * 5 + 30 * 2 + 200)
  const order = frames.map(text).filter((t, i, a) => t !== a[i - 1])
  assert.deepEqual(order.slice(0, 5), ['ttS FAIL', 'tS FAILE', 'S FAILEd', 'ASr FAIL', 'C04EED29'],
    `a long message scrolls one time, then the next message shows: ${order}`)
  assert.equal(order[5], 'ttS FAIL', `the next turn starts the long message from its first 8 letters: ${order}`)
  send({ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'up' } })
  run("SID_MESSAGES.tts.failed='ttS FAIL'")
  cues.length = 0
  console.log('ok: the lamps follow the ready event; the display rotates, and a long message scrolls one time; an utterance starts while the ASR is not up; DONE only on the change to up')

  // The PTT key (#115): one key with two modes. A tap switches push-to-talk on and off; in push-to-talk, a hold talks.
  // A phone has no Space key, so the key is how a phone uses push-to-talk (#120).
  const { talk } = ctx, mode = () => talk.getAttribute('aria-pressed') === 'true', tx = () => talk.classList.contains('tx')
  const kdown = () => talk.fire('pointerdown', { pointerId: 1, preventDefault() {} }), kup = () => talk.fire('pointerup', {})
  const ktap = async () => { kdown(); await sleep(10); kup() }, khold = async () => { kdown(); await sleep(100); kup() }
  assert.ok(!mode(), 'push-to-talk is off by default')
  await khold()
  assert.ok(!mode() && !tx(), 'a hold while the page listens all the time changes nothing')
  await ktap()
  assert.ok(mode() && ctx.localStorage.ptt === '1', 'a tap turns push-to-talk on, and the page saves it')
  kdown()
  assert.ok(tx(), 'in push-to-talk, a press talks at once, so the first word is not lost')
  assert.match(ctx.st.textContent, /release the key/)
  assert.equal(ctx.meter.dataset.st, 'listen', 'an utterance blinks the session id')
  await sleep(100); kup()
  assert.ok(!tx() && mode(), 'the release after a hold ends the talk, and push-to-talk stays on')
  assert.equal(ctx.st.textContent, '', 'the release sends the utterance')
  assert.equal(ctx.meter.dataset.st, undefined, 'the id stops blinking with the status')
  await ktap()
  assert.ok(!mode() && !tx() && ctx.localStorage.ptt === '0', 'a tap in push-to-talk turns it off')
  assert.equal(ctx.st.textContent, '', 'the tap drops the utterance that its press began')
  await ktap()
  kdown(); talk.fire('pointercancel', {})
  assert.ok(!tx() && mode(), 'a cancelled touch ends the talk, and is not a tap')
  // While Space holds an utterance, the key does nothing, and its release is not a tap.
  const space = { code: 'Space', target: {}, preventDefault() {} }
  win.keydown.forEach(f => f(space))
  assert.match(ctx.st.textContent, /release Space/, 'Space started an utterance')
  assert.ok(tx(), 'Space lights the key, as the key does when it talks')
  await ktap()
  assert.match(ctx.st.textContent, /release Space/, 'the key does nothing while Space holds an utterance')
  assert.ok(mode(), 'a tap while Space holds an utterance does not switch the mode')
  assert.ok(tx(), 'a tap on the key while Space talks does not turn the light off')
  win.keyup.forEach(f => f(space))
  assert.equal(ctx.st.textContent, '', 'the release of Space ends its utterance')
  assert.ok(!tx(), 'the release of Space turns the light off')
  // The other way: while the key holds an utterance, a Space press and release do not end it.
  kdown()
  win.keydown.forEach(f => f(space)); win.keyup.forEach(f => f(space))
  assert.match(ctx.st.textContent, /release the key/, 'Space does not end the utterance of the key')
  await sleep(100); kup()
  assert.equal(ctx.st.textContent, '', 'the release of the key ends it')
  // A Space on a focused key belongs to that key, not to push-to-talk.
  let onKey = false
  win.keydown.forEach(f => f({ code: 'Space', target: { tagName: 'BUTTON' }, preventDefault() { onKey = true } }))
  assert.ok(!onKey, 'a Space on a key is not push-to-talk')
  // A pointer click leaves the focus on its key, and the next Space would press that key again: in push-to-talk the
  // page drops that focus. A click from the keyboard (detail 0) keeps it, so a keyboard user keeps their place.
  let blurred = 0
  // The handler drops the focus of what has it, not of the click target: a press that slides off its key before the
  // release sends the click to a parent, and the key keeps the focus that the press gave it.
  const click = (focused, detail, target = focused) => { ctx.document.activeElement = focused; win.click.forEach(f => f({ target, detail })) }
  const clicked = { tagName: 'BUTTON', blur() { blurred++ }, matches: sel => sel.split(',').includes('button') }
  click(clicked, 1)
  assert.equal(blurred, 1, 'in push-to-talk, a pointer click drops the focus of its key')
  click(clicked, 0)
  assert.equal(blurred, 1, 'a click from the keyboard keeps the focus')
  // The THR slider takes the focus on a drag too, and a Space on an input is not push-to-talk.
  const slider = { tagName: 'INPUT', type: 'range', blur() { blurred++ }, matches: sel => sel.split(',').includes('input[type=range]') }
  click(slider, 1)
  assert.equal(blurred, 2, 'in push-to-talk, a pointer click drops the focus of the slider')
  click(clicked, 1, {})
  assert.equal(blurred, 3, 'a press that slides off its key drops the focus of the key too')
  // The release of Space ends its utterance wherever the focus is: a click into the paste box during the hold
  // moves the focus to the box, and the release must still end the utterance and turn the light off.
  win.keydown.forEach(f => f(space))
  assert.ok(tx(), 'Space talks again')
  // While Space holds the utterance, its autorepeat must not type spaces into the paste box that the click focused.
  let typed = true
  win.keydown.forEach(f => f({ code: 'Space', repeat: true, target: { tagName: 'TEXTAREA' }, preventDefault() { typed = false } }))
  assert.ok(!typed, 'the autorepeat of a held Space does not type into the paste box')
  win.keyup.forEach(f => f({ code: 'Space', target: { tagName: 'TEXTAREA' }, preventDefault() {} }))
  assert.ok(!tx() && ctx.st.textContent === '', 'a release of Space in the paste box ends its utterance')
  // A release that the page does not see (the keys went to another window or tab) must not leave it recording.
  win.keydown.forEach(f => f(space))
  win.blur.forEach(f => f({}))
  assert.ok(!tx() && ctx.st.textContent === '', 'when the window loses the keys, the utterance of Space ends')
  win.keyup.forEach(f => f(space))
  await ktap()
  assert.ok(!mode(), 'push-to-talk is off again')
  click(clicked, 1)
  assert.equal(blurred, 3, 'with push-to-talk off, a click keeps the focus')
  // The tap that turns push-to-talk on runs before its click, so that click drops the focus of the key too.
  await ktap()
  click(clicked, 1)
  assert.equal(blurred, 4, 'the click that turns push-to-talk on drops the focus of its key')
  await ktap()
  assert.ok(!mode(), 'push-to-talk is off again')
  // A tap that switches the mode does not cut Claude's speech; a hold in push-to-talk does (barge-in at TAP_MS).
  const stops = [], realFetch = ctx.fetch
  ctx.fetch = (u, o) => { if (String(u).startsWith('stop')) stops.push(u); return realFetch(u, o) }
  vm.runInContext('next=1e9', ctx)  // speaking() is true
  await ktap(); await ktap()  // on, then off: two taps while Claude speaks
  assert.equal(stops.length, 0, 'a tap does not stop the speech')
  await ktap(); kdown(); await sleep(100)
  assert.equal(stops.length, 1, 'a hold stops the speech at TAP_MS')
  kup()
  // A busy main thread can run the release before the timer: the release of a hold still stops the speech.
  vm.runInContext('next=1e9;muted=false', ctx)
  kdown(); vm.runInContext('clearTimeout(bargeTimer)', ctx); await sleep(100); kup()
  assert.equal(stops.length, 2, 'a hold whose timer did not run yet stops the speech at the release')
  // A reply that starts during a hold, after the barge-in, plays on: the release does not stop it.
  vm.runInContext('next=1e9;muted=false', ctx)
  kdown(); await sleep(100)
  assert.equal(stops.length, 3, 'the hold barges in at TAP_MS')
  vm.runInContext('next=1e9;muted=false', ctx)  // a new reply speaks
  kup()
  assert.equal(stops.length, 3, 'the release does not stop a reply that started during the hold')
  await ktap()
  ctx.fetch = realFetch; vm.runInContext('next=0;muted=false', ctx)
  // In open-mic mode, a tap while the VAD records still turns push-to-talk on, and drops that utterance.
  vm.runInContext("utt=[0,0,0]; status('Listening…')", ctx)
  await ktap()
  assert.ok(mode(), 'a tap during an utterance of the open mic turns push-to-talk on')
  assert.equal(ctx.st.textContent, '', 'and drops that utterance')
  await ktap()
  assert.ok(!mode(), 'push-to-talk is off again')
  // CHECK: off sends check=0, on sends nothing more. It is not saved.
  assert.ok(!uttUrls.at(-1).includes('check='), 'with the check on, the page adds nothing')
  ctx.check.fire('click')
  await ctx.send(new Array(8000).fill(0))
  assert.ok(uttUrls.at(-1).includes('&check=0'), 'with the check off, the page sends check=0')
  ctx.check.fire('click')
  assert.equal(ctx.check.getAttribute('aria-pressed'), 'true')
  // HALF is saved; MENU opens a panel that Escape closes; PASTE opens the drop zone.
  ctx.half.fire('click')
  assert.ok(ctx.half.getAttribute('aria-pressed') === 'true' && ctx.localStorage.half === '1', 'HALF turns on, and the page saves it')
  ctx.half.fire('click')
  // AGC: on when nothing is saved; off is saved. With no mic open, a change takes no mic.
  assert.equal(ctx.agc.getAttribute('aria-pressed'), 'true', 'AGC is on by default')
  ctx.agc.fire('click')
  assert.ok(ctx.agc.getAttribute('aria-pressed') === 'false' && ctx.localStorage.agc === '0', 'AGC turns off, and the page saves it')
  ctx.agc.fire('click')
  assert.equal(ctx.localStorage.agc, '1')
  // AGC with a mic: a press stops the old track before it asks again, and asks with the new value. An answer that
  // comes after the key changed again is dropped, and the page asks again, so the mic ends with the value of the key.
  {
    const calls = [], tracks = []
    const stream = gain => { const t = { readyState: 'live', stop() { this.readyState = 'ended' }, getSettings: () => ({ autoGainControl: gain }) }
      tracks.push(t); return { getTracks: () => [t], getAudioTracks: () => [t] } }
    const old = stream(true), gum = ctx.navigator.mediaDevices.getUserMedia
    ctx.navigator.mediaDevices.getUserMedia = c => new Promise(r => calls.push({ gain: c.audio.autoGainControl, old: old.getTracks()[0].readyState, r }))
    ctx.__old = old
    vm.runInContext('__page=[ctx,tap,mic]; ctx={createMediaStreamSource:()=>({connect(){},disconnect(){}})}; tap={}; mic=__old', ctx)
    const answer = async (i, gain) => { calls[i].r(stream(gain)); await sleep(5) }
    const micGain = () => vm.runInContext('mic', ctx).getAudioTracks()[0].getSettings().autoGainControl
    ctx.agc.fire('click')
    assert.deepEqual([calls.length, calls[0].gain, calls[0].old], [1, false, 'ended'], 'a press stops the old track, then asks for the mic with AGC off')
    await answer(0, false)
    assert.equal(micGain(), false, 'the page uses the new mic')
    assert.ok(items.some(d => [d.textContent, ...(d.atAppend?.texts ?? [])].join(' ').includes('mic: agc false (asked false, supported true)')), 'with &debug, a line gives the applied and the asked AGC')
    ctx.agc.fire('click'); ctx.agc.fire('click')  // on, then off, before the first answer
    await answer(1, true)
    assert.equal(calls.length, 4, 'an answer for a value that the key no longer shows makes the page ask again')
    assert.equal(tracks.at(-1).readyState, 'ended', 'the page stops the mic of that answer')
    await answer(2, false); await answer(3, false)
    assert.deepEqual([micGain(), ctx.agc.getAttribute('aria-pressed')], [false, 'false'], 'the mic and the key agree')
    vm.runInContext('mic=undefined; takeMic()', ctx)  // the first request, while the permission prompt is open
    ctx.agc.fire('click')
    assert.equal(calls.length, 5, 'without a mic, a press asks for nothing')
    await answer(4, false)
    assert.deepEqual([calls.length, calls[5]?.gain], [6, true], 'the open request asks again with the value of the key')
    await answer(5, true)
    assert.equal(micGain(), true)
    vm.runInContext('[ctx,tap,mic]=__page', ctx); ctx.navigator.mediaDevices.getUserMedia = gum
    console.log('ok: AGC takes the mic again with the value of the key, also after a double press and during the first request')
  }
  // A browser without the AGC constraint (navigator gives no autoGainControl): the key is disabled at load, and LOCK
  // does not enable it when it ends. The test runs the code of the page for this part in a context of its own.
  {
    const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to))
    const code = cut('// A browser that does not support the AGC constraint', 'const dropLock') +
      cut('// AGC: the auto gain of the browser', 'check.addEventListener')
    const B = { navigator: { mediaDevices: { getSupportedConstraints: () => ({ echoCancellation: true }) } }, localStorage: {},
      isOn: b => b.getAttribute('aria-pressed') === 'true', setOn: (b, on) => b.setAttribute('aria-pressed', on),
      closeMenu() {}, setPtt() {}, pttOn: false, awakeOn: false, paste: {}, awake: target(false), q: p => p, fetch: () => Promise.resolve() }
    for (const k of ['talk', 'pastekey', 'menukey', 'half', 'agc', 'check', 'thr', 'left', 'right']) B[k] = target(true)
    vm.createContext(B)
    vm.runInContext(code + ';globalThis.__setAwake=setAwake', B)
    assert.ok(B.agc.disabled, 'without support, the AGC key is disabled at load')
    assert.match(B.agc.title, /does not support/)
    B.__setAwake(true); B.__setAwake(false)
    assert.deepEqual([B.agc.disabled, B.half.disabled], [true, false], 'the end of LOCK enables the other keys, not AGC')
    console.log('ok: a browser without the AGC constraint gets a disabled AGC key, also after LOCK')
  }
  ctx.menukey.fire('click')
  assert.ok(!ctx.menu.hidden && ctx.menukey.getAttribute('aria-expanded') === 'true', 'MENU opens the panel')
  win.keydown.forEach(f => f({ key: 'Escape', target: {}, preventDefault() {} }))
  assert.ok(ctx.menu.hidden && ctx.menukey.getAttribute('aria-expanded') === 'false', 'Escape closes it')
  ctx.pastekey.fire('click')
  assert.ok(!ctx.dropbox.hidden, 'PASTE opens the drop zone')
  ctx.pastekey.fire('click')
  assert.ok(ctx.dropbox.hidden, 'a second tap closes it')
  console.log('ok: the PTT key: a tap switches push-to-talk, a hold talks; Space and the key keep their own utterance; CHECK, HALF, MENU and PASTE')

  // The log: the newest message is at the bottom. The meter: the session id, and bars lit from the levels.
  send({ kind: 'reply', text: 'older' }); send({ kind: 'reply', text: 'newer' })
  assert.deepEqual(items.slice(-2).map(d => d.innerHTML), ['older', 'newer'], 'the newest message is the last line')
  cues.length = 0
  assert.equal(ctx.sid.attrs['aria-label'], 'C04EED29', 'the meter shows the first 8 characters of the session id')
  assert.equal(ctx.sid.innerHTML.match(/class=dg/g).length, 8, 'one seven-segment digit for each character')
  // The standard hexadecimal glyphs, written out here and not read from the page, so a wrong glyph fails.
  const HEX = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg',
    9: 'abcdfg', A: 'abcefg', B: 'cdefg', C: 'adef', D: 'bcdeg', E: 'adefg', F: 'aefg' }
  const segOf = new Map(Object.entries(vm.runInContext('SEGS', ctx)).map(([k, s]) => [ctx.segment(s), k]))
  const points = (html, cls) => [...html.matchAll(new RegExp(`class=${cls} points="([^"]*)"`, 'g'))].map(m => segOf.get(m[1]))
  for (const [ch, want] of Object.entries(HEX)) {
    const html = ctx.digit(ch)
    assert.equal(points(html, 'on').sort().join(''), want, `digit ${ch} lights ${want} (B and D are small b and d)`)
    assert.equal(points(html, 'g').sort().join(''), 'abcdefg', `digit ${ch} draws all 7 segments unlit`)
    assert.ok(html.indexOf('class=unlit') < html.indexOf('class=lit'), `digit ${ch}: the unlit layer is below the lit one`)
  }
  const bars = () => ctx.meter.children.map(b => b.className)
  assert.equal(ctx.meter.children.length, 9)
  ctx.drawMeter(0.1, 0, 0)
  assert.deepEqual(bars().filter(c => c === 'u').length, 7, 'a level of -20 dB lights 7 of 9 bars (-50 to -10 dB)')
  ctx.drawMeter(0.005, 0.1, 0.01)  // -46 dB: 1 bar; -20 dB: 7 bars; the gate at -40 dB: bar 2
  assert.deepEqual(bars(), ['u', 'a t', 'a', 'a', 'a', 'a', 'a', '', ''], 'the owner in front, the agent behind, the gate marked')
  // A log at the bottom stays there when it gets shorter (PASTE opens, the phone turns); a log scrolled up does not move.
  log.scrollTop = 1e9; log.scroll()
  log.clientHeight = 290; resized.forEach(f => f())
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'a shorter log that was at the bottom stays at the bottom')
  log.scrollTop = 100; log.scroll()
  log.clientHeight = 200; resized.forEach(f => f())
  assert.equal(log.scrollTop, 100, 'a log that the user scrolled up keeps its place')
  log.clientHeight = 400; log.scrollTop = 1e9; log.scroll()
  assert.equal(ctx.newest.hidden, true, 'at the bottom, the key to the newest message is hidden')
  log.scrollTop = 100; log.scroll()
  assert.equal(ctx.newest.hidden, false, 'a log scrolled up shows the key to the newest message')
  ctx.newest.fire('click', { detail: 1 }); log.scroll()
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'the key goes to the newest message')
  assert.equal(log.focused, 0, 'a pointer click on the key leaves the focus alone')
  assert.equal(log.style.overflowY, 'hidden', 'the key stops the momentum of a flick: the log cannot scroll for a moment')
  log.scrollTop = 300  // the momentum of the flick moves the log once more
  await sleep(80)
  assert.equal(log.style.overflowY, '', 'then the log scrolls again')
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'and is at the newest message')
  log.scroll()
  assert.equal(ctx.newest.hidden, true, 'and hides again')
  // A key that hides drops the focus to the body. A keyboard user goes on from the log, where the key took them.
  log.scrollTop = 100; log.scroll(); ctx.newest.fire('click', { detail: 0 }); await sleep(80); log.scroll()
  assert.equal(log.focused, 1, 'a click from the keyboard moves the focus to the log')
  log.clientHeight = 290; resized.forEach(f => f())
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'after the key, the log follows new lines again')
  log.clientHeight = 400; log.scrollTop = 1e9; log.scroll()
  console.log('ok: the newest message is at the bottom; the meter shows the session id and the levels; a key goes back to it')

  // PTT: on a touch screen a row of its own above the meter, with a mouse the first key of the row.
  assert.deepEqual(beforeMeter, [], 'with a mouse, PTT stays in the row of keys')
  coarse.matches = true; coarse.change.forEach(f => f())
  assert.deepEqual(beforeMeter, [ctx.talk], 'on a touch screen, PTT goes above the meter')
  coarse.matches = false; coarse.change.forEach(f => f())
  assert.equal(keyRow.first, ctx.talk, 'back to a mouse, PTT is the first key of the row again')
  console.log('ok: PTT is above the meter on a touch screen and in the row of keys with a mouse')

  // LOCK, keep the screen on (#116). The button acts on the release: a tap starts the mode, a release after HOLD_MS ends it.
  const { awake, half, agc, thr, paste, check, menukey, pastekey } = ctx
  // check: a touch in the bag must not turn the speaker check off either.
  const controls = () => [talk.disabled, half.disabled, agc.disabled, thr.disabled, check.disabled, menukey.disabled, pastekey.disabled, paste.readOnly]
  const on = () => awake.getAttribute('aria-pressed') === 'true'
  const down = (e = {}) => awake.fire('pointerdown', e), up = (e = {}) => awake.fire('pointerup', e)
  const press = async ms => { down(); await sleep(ms); up(); await sleep(20) }
  const tap = () => press(20), hold = () => press(250)
  const key = async (k, ms) => { const e = { key: k, preventDefault() {} }
    awake.fire('keydown', e); await sleep(ms); awake.fire('keyup', e); await sleep(20) }
  // Push-to-talk in the mode sends nothing (Space is off, and a phone has no Space): the mode turns it off.
  await ktap(); assert.ok(mode())
  await tap()
  assert.ok(!mode() && ctx.localStorage.ptt === '0', 'the mode turns push-to-talk off')
  assert.deepEqual(wake.requests.map(r => r.type), ['screen'], 'a tap asks for a screen wake lock')
  // The session learns the state (#170): one POST at each change, and each utterance of the mode says so.
  assert.ok(!uttUrls.at(-1).includes('lock='), 'out of the mode, an utterance adds nothing')
  assert.deepEqual(lockPosts, ['1'], 'the start of the mode tells the server')
  await ctx.send(new Array(27200).fill(0), 700)
  assert.ok(uttUrls.at(-1).includes('&lock=1'), 'in the mode, an utterance sends lock=1')
  assert.ok(on(), 'a tap starts the mode (aria-pressed)')
  assert.deepEqual(controls(), [true, true, true, true, true, true, true, true], 'in the mode, the other controls are disabled')
  // A short touch in the bag changes nothing. While the button is held, it shows the press (class holding).
  down()
  assert.ok(awake.classList.contains('holding'), 'a press in the mode shows the fill of the hold')
  await sleep(20); up()
  assert.ok(!awake.classList.contains('holding'), 'a release removes the fill')
  await tap()
  assert.equal(wake.requests.length, 1, 'a short touch takes no second lock')
  assert.ok(on() && !wake.requests[0].released, 'a short touch does not end the mode')
  // Two fingers: each press starts the time again, and two short touches do not end the mode.
  down(); down(); await sleep(20); up(); up(); await sleep(250)
  assert.ok(on() && !wake.requests[0].released, 'two short touches at once do not end the mode')
  // A press that leaves the button (a mouse moved off it) does nothing at a later release.
  down(); await sleep(250); awake.fire('pointerleave'); up(); await sleep(20)
  assert.ok(on(), 'a release after the pointer left the button does nothing')
  // Drop, paste and Space do nothing in the mode.
  const big = { files: [{ name: 'big', size: 30 * 1048576 }], types: ['Files'] }, errs = lines('error').length
  paste.fire('drop', { dataTransfer: big, preventDefault() {} })
  paste.fire('paste', { clipboardData: big, preventDefault() {} })
  await sleep(20)
  assert.equal(lines('error').length, errs, 'in the mode, a dropped or pasted file is not sent')
  let spaced = false
  win.keydown.forEach(f => f({ code: 'Space', target: {}, preventDefault() { spaced = true } }))
  assert.ok(!spaced, 'in the mode, Space does not talk')
  await ktap()
  assert.ok(!mode() && !tx(), 'in the mode, the PTT key does nothing')
  // When the page is hidden, the system releases the lock; when it is visible again, the page takes a new one.
  doc.visibilityState = 'hidden'; wake.requests[0].lose(); doc.fire('visibilitychange')
  assert.ok(on(), 'a lock released while the page is hidden does not end the mode')
  doc.visibilityState = 'visible'; doc.fire('visibilitychange')
  await sleep(20)
  assert.equal(wake.requests.length, 2, 'a visible page in the mode takes the lock again')
  // The release event of the old lock can come late, after the page is visible again: it must not end the mode.
  doc.visibilityState = 'hidden'; doc.fire('visibilitychange')
  doc.visibilityState = 'visible'; doc.fire('visibilitychange')
  wake.requests[1].lose(); await sleep(20)  // before the new lock arrives
  assert.ok(on() && wake.requests.length === 3, 'a late release event of the old lock does not end the mode')
  assert.deepEqual(lockPosts, ['1'], 'a lock taken again is no change of the mode: the server is not told again')
  wake.requests.splice(1, 1)  // the old lock is done; the checks below count from the new one
  // A long press ends the mode at the release, not before.
  down(); await sleep(250)
  assert.ok(on() && awake.classList.contains('holding'), 'a long press keeps the mode until the release')
  up(); await sleep(20)
  assert.ok(!on() && wake.requests[1].released, 'the release after a long press ends the mode and releases the lock')
  assert.ok(!awake.classList.contains('holding'), 'the end of the mode removes the fill')
  assert.deepEqual(lockPosts, ['1', '0'], 'the end of the mode tells the server')
  assert.deepEqual(controls(), [false, false, false, false, false, false, false, false], 'after the mode, the controls work again')
  await ktap()  // the mode turned push-to-talk off
  win.keydown.forEach(f => f({ code: 'Space', target: {}, preventDefault() { spaced = true } }))
  assert.ok(spaced, 'out of the mode, the PTT key and Space talk again')
  win.keyup.forEach(f => f({ code: 'Space', target: {}, preventDefault() {} }))
  await ktap()
  doc.fire('visibilitychange'); await sleep(20)
  assert.equal(wake.requests.length, 2, 'out of the mode, a visible page takes no lock')
  // After a long press, the next tap starts the mode at once.
  await tap()
  assert.ok(on() && wake.requests.length === 3, 'the tap after a long press starts the mode')
  await hold()
  // The keyboard: Enter or Space acts on the key up, in the same way.
  await key('Enter', 20)
  assert.ok(on() && wake.requests.length === 4, 'Enter starts the mode')
  await key(' ', 20)
  assert.ok(on(), 'a short Space does not end the mode')
  await key(' ', 250)
  assert.ok(!on() && wake.requests[3].released, 'a long Space ends the mode')
  console.log('ok: LOCK (keep the screen on): a tap starts the mode and disables the controls, drop, paste and Space; only a release after a long press or a long key ends it; the lock comes back when the page is visible')

  // A lock that the system releases while the page is visible, or a re-take that fails, ends the mode
  // with a quiet line (no error line, no ALERT): the phone can be in a bag.
  cues.length = 0
  const quiet = () => dbgOf('LOCK ended').length
  let errs2 = lines('error').length, q0 = quiet()
  await tap(); wake.requests.at(-1).lose(); await sleep(20)
  assert.ok(!on(), 'a lock lost while the page is visible ends the mode')
  assert.equal(lockPosts.at(-1), '0', 'a lost lock tells the server that the mode ended')
  assert.deepEqual(controls(), [false, false, false, false, false, false, false, false], 'after a lost lock, the controls work')
  assert.equal(quiet(), q0 + 1, 'a lost lock is one quiet line')
  await tap()
  doc.visibilityState = 'hidden'; wake.requests.at(-1).lose(); doc.fire('visibilitychange')
  wake.fail = true; doc.visibilityState = 'visible'; doc.fire('visibilitychange'); await sleep(20)
  assert.ok(!on(), 'a failed re-take ends the mode')
  assert.equal(quiet(), q0 + 2, 'a failed re-take is one quiet line')
  assert.equal(lines('error').length, errs2, 'a lost lock or a failed re-take is not an error line')
  assert.deepEqual(cues, [], 'a lost lock or a failed re-take plays no cue')
  // A lock lost during a press: the release after it does not start the mode again.
  await tap(); const n1 = wake.requests.length
  down(); await sleep(20); wake.requests.at(-1).lose(); await sleep(20); up(); await sleep(20)
  assert.ok(!on() && wake.requests.length === n1, 'a release after a lost lock does not start the mode again')
  console.log('ok: a lock lost in the mode, or a failed re-take, ends the mode with a quiet line')

  // A double tap while the request waits makes one request only.
  wake.delay = 100
  const n0 = wake.requests.length
  await tap(); await tap(); await sleep(150)
  assert.equal(wake.requests.length, n0 + 1, 'a double tap makes one request')
  assert.ok(on(), 'the mode starts when the lock arrives')
  await hold()
  assert.ok(!on(), 'the end of the mode')
  wake.delay = 0
  console.log('ok: a double tap makes one lock request')

  // A failed lock, or a browser without one: an error line, and the mode stays off.
  wake.fail = true
  await tap()
  assert.ok(lines('error').some(t => t.startsWith('LOCK: ')), 'a failed lock is an error line')
  assert.deepEqual(controls(), [false, false, false, false, false, false, false, false], 'after a failed lock, the controls work')
  const realWake = ctx.navigator.wakeLock
  delete ctx.navigator.wakeLock
  const before = lines('error').length
  await tap()
  assert.equal(lines('error').length, before + 1, 'a browser without a wake lock: an error line')
  assert.deepEqual(controls(), [false, false, false, false, false, false, false, false], 'without a wake lock, the controls work')
  ctx.navigator.wakeLock = realWake
  console.log('ok: a failed or missing wake lock is an error line, and the controls stay')

  // iOS puts the AudioContext of a locked phone in 'interrupted'. A visible page resumes it, with no touch.
  const ac = audioContexts[0], n = ac.resumes
  ac.state = 'interrupted'
  doc.fire('visibilitychange')
  assert.equal(ac.resumes, n + 1, 'a visible page resumes an interrupted AudioContext')
  ac.state = 'running'
  doc.fire('visibilitychange')
  assert.equal(ac.resumes, n + 1, 'a running AudioContext is not resumed')
  console.log('ok: a visible page resumes an AudioContext that is not running')

  // Before the first touch the browser holds the AudioContext: TAP TO START, and the keys are inert until it runs.
  const body = ctx.document.body, keys = () => [talk.disabled, awake.disabled, pastekey.disabled, menukey.disabled]
  ac.state = 'suspended'; ctx.asleep(true)
  assert.ok(body.classList.contains('asleep'), 'a held AudioContext shows TAP TO START')
  assert.deepEqual(keys(), [true, true, true, true], 'the keys are inert before the first touch')
  ac.state = 'running'; ac.onstatechange()
  assert.ok(!body.classList.contains('asleep'), 'a running AudioContext wakes the page')
  assert.deepEqual(keys(), [false, false, false, false], 'the keys work after the first touch')
  // The start path (9d32130): a resume that lands after the mic starts shows no TAP TO START; a held context shows it.
  const realResume = ac.resume
  ac.state = 'suspended'; ac.resume = () => new Promise(r => setTimeout(() => { ac.state = 'running'; r() }, 20))
  await ctx.settle()
  assert.ok(!body.classList.contains('asleep'), 'a resume that lands late does not show TAP TO START')
  ac.state = 'suspended'; ac.resume = () => new Promise(() => {})
  await ctx.settle()
  assert.ok(body.classList.contains('asleep'), 'a context that stays held shows TAP TO START after RESUME_WAIT_MS')
  ac.state = 'running'; ac.onstatechange(); ac.resume = realResume
  // Under TAP TO START, Space is inert too: the first key press only wakes the page.
  vm.runInContext('setPtt(true)', ctx); ctx.asleep(true)
  const sp = { code: 'Space', target: {}, preventDefault() {} }
  win.keydown.forEach(f => f(sp))
  assert.doesNotMatch(ctx.st.textContent, /Listening/, 'Space does not start push-to-talk under TAP TO START')
  win.keyup.forEach(f => f(sp)); ctx.asleep(false); vm.runInContext('setPtt(false)', ctx)
  console.log('ok: before the first touch the page shows TAP TO START and the keys are inert')

  // The session stops while the lock request waits, and while the button is held in the mode.
  await tap(); assert.ok(on())
  // It also stops while the line of an utterance with no words shows (#258): the line must still go. Nothing waits
  // between this line and the stop below, so the line cannot reach EMPTY_MS before the stop.
  uttStatus = 200; uttBody = 'empty'
  await ctx.send(new Array(8000).fill(0))
  uttStatus = 204; uttBody = ''
  wake.delay = 100
  down()
  doc.visibilityState = 'hidden'; wake.requests.at(-1).lose(); doc.fire('visibilitychange')
  doc.visibilityState = 'visible'; doc.fire('visibilitychange')  // a re-take that waits
  ctx.asleep(true)  // the browser still holds the sound when the session stops
  log.scrollTop = 0  // the user scrolled up
  send({ kind: 'partial', id: 'bb', text: 'half a sent' })  // the user speaks when the session stops
  assert.equal(dbgOf('no words heard').length, 1, 'the line of the empty utterance still shows at the stop')
  es.readyState = 2; es.onerror()
  assert.equal(partialLines().length, 0, 'the stop removes the partial line: the utterance never ends')
  await sleep(150)
  assert.equal(dbgOf('no words heard').length, 0, 'the line of the empty utterance goes after EMPTY_MS, also on a stopped page')
  assert.equal(log.scrollTop, log.scrollHeight - log.clientHeight, 'the stop scrolls to the stop line, also from above')
  assert.ok(ctx.sid.classes.includes('off'), 'the stop turns the id off')
  assert.equal(ctx.sid.attrs['aria-label'], 'session stopped', 'a screen reader gets the stop from the id')
  assert.ok(wake.requests.at(-1).released, 'a lock that arrives after the stop is released')
  assert.ok(!awake.classList.contains('holding'), 'the stop removes the fill')
  assert.ok(!on(), 'after the stop, the button is not in the mode')
  assert.ok(awake.disabled, 'after the stop, the button is disabled')
  ac.state = 'suspended'; ac.resume = () => new Promise(() => {})
  await ctx.settle()
  assert.ok(!ctx.document.body.classList.contains('asleep'), 'a start wait that ends after the stop does not show TAP TO START')
  ac.state = 'running'
  assert.ok(check.disabled && talk.disabled && menukey.disabled, 'after the stop, the keys are disabled')
  assert.ok(!ctx.document.body.classList.contains('asleep'), 'the stop removes TAP TO START, so the stop line shows')
  assert.ok(!pastekey.disabled, 'after the stop, PASTE still opens the text left in the drop zone')
  console.log('ok: the stop of the session ends the mode and releases a lock that arrives late')
}

// The burst line of &debug (the audio block of the page, with a fake clock): a burst that plays to its end gives no line;
// a stall gives one gap; a barge-in ends the burst at once, counts the cut speech as not ended, and gives no false gap,
// also when audio in flight arrives muted after it.
{
  const code = src.slice(src.indexOf('let ctx, out, tap2'), src.indexOf('// --- input: energy endpointing'))
  const out = [], sources = [], timers = []
  const A = { DEBUG: true, __wall: 0, performance: { now: () => A.__wall },
    setTimeout: (f, ms) => timers.push({ f, at: A.__wall + ms }), clearTimeout: id => { if (id) timers[id - 1] = null },
    add: (c, t) => out.push(t), dbg: t => out.push(t), q: p => p, fetch: () => Promise.resolve(), over: false,
    later() {}, audioLink: { back() {}, lost() {} }, Uint8Array, Int16Array, Float32Array, Math, Promise, __src: sources }
  vm.createContext(A)
  vm.runInContext(code + `
ctx={currentTime:0,state:'running',createBuffer:(c,n,r)=>({duration:n/r,getChannelData:()=>new Float32Array(n)}),
  createBufferSource:()=>{ const s={connect(){},start(t){s.t=t},stop(){ s.stopped=true; s.onended&&s.onended() }}; __src.push(s); return s }};
globalThis.__api={pump,bargeIn,unmute(){muted=false}};`, A)
  const api = A.__api
  // Advance the fake clock: run the timers that are due, and end each source that played to its end.
  const advance = sec => { for (let i = 0; i < sec * 10; i++) { A.__wall += 100; vm.runInContext('ctx.currentTime+=0.1', A)
    timers.forEach((t, k) => { if (t && t.at <= A.__wall) { timers[k] = null; t.f() } })
    const now = vm.runInContext('ctx.currentTime', A)
    for (const s of sources) if (!s.stopped && !s.done && s.t + 0.5 <= now + 1e-9) { s.done = true; s.onended?.() } } }
  const chunk = () => new Uint8Array(24000).fill(1)  // 0.5 s of speech at 24 kHz
  const feed = async n => { const q = Array.from({ length: n }, chunk)
    api.pump({ read: async () => q.length ? { value: q.shift(), done: false } : new Promise(() => {}) }, () => {}, 24000)
    await sleep(10) }
  const burstLines = () => out.filter(t => t.startsWith('(audio burst'))

  await feed(4); advance(15)
  assert.deepEqual(burstLines(), [], 'a burst that plays to its end gives no line')

  await feed(2); advance(4)  // 1 s of lead and 1 s of speech, then 2 s with no speech: a stall of the TTS
  await feed(1); advance(15)
  assert.equal(burstLines().length, 1, 'a stall gives one burst line')
  assert.match(burstLines()[0], /not ended 0\.00 s, .*gaps 1 \[3\.00\]/, 'the gap is the stall and the lead; nothing was cut')

  await feed(20); advance(3)  // 1 s of lead and 2 s of speech, then the user speaks
  api.bargeIn()
  assert.equal(burstLines().length, 2, 'a barge-in ends the burst at once')
  assert.match(burstLines()[1], /not ended 8\.00 s, .*gaps 0 \[\]/, 'the cut speech is not ended, and there is no false gap')
  advance(5); api.unmute(); await feed(2); advance(15)
  assert.equal(burstLines().length, 2, 'the reply after the barge-in is a new burst with no gap')

  await feed(20); advance(3); api.bargeIn()
  await feed(2)  // audio in flight: the server sent it before it got the stop
  advance(5); api.unmute(); await feed(2); advance(15)
  assert.equal(burstLines().length, 4, 'the barge-in line, then one line for the audio dropped while muted')
  assert.match(burstLines()[3], /dropped while muted 1\.00 s, gaps 0 \[\]/, 'audio in flight after a barge-in gives no false gap')
  console.log('ok: the &debug burst line reports a stall and a barge-in, and nothing for a burst that plays to its end')

  // A file of KaTeX that did not load must not stop the page: the voice controls and the replies do not need formulas
  // (#257). The whole script runs again here, not a part of it: a line that uses a name before its declaration throws
  // only then. These pages use the elements of the page above, so this is the last test.
  for (const missing of [['katex'], ['wingmanMath'], ['katex', 'wingmanMath']]) {
    const before = es, from = items.length, used = []
    const bare = { ...ctx, marked: { parse: s => s, use: x => used.push(x) } }
    for (const k of missing) delete bare[k]
    vm.createContext(bare)
    vm.runInContext(src, bare)
    assert.notEqual(es, before, `without ${missing.join(' and ')}, the page opens its event stream`)
    assert.deepEqual(used, [], 'and gives nothing to marked')
    assert.deepEqual(items.slice(from).filter(d => d.textContent.includes('formulas')).map(d => [d.className, d.textContent]), [['dbg', '(formulas show as source: KaTeX did not load)']], 'and says so one time')
  }
  console.log('ok: the page starts without KaTeX, and says that formulas show as source')
}
process.exit(0)  // the page tries to connect forever

async function until(check, what, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return
  assert.fail(`timed out: ${what}`)
}
