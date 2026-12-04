#!/usr/bin/env node
// Checks the script of plugins/wingman/server/page.html in Node, with a stub DOM (no browser):
// - an error line plays the ALERT cue, but not in the replayed history;
// - a lost /audio or /events stream is one small line at the loss and one at the recovery, also over many retries;
// - only a loss that lasts LOST_MS adds one error line;
// - the audio watchdog aborts a stream that sends no bytes, and the page connects again;
// - Keep screen on: a tap takes a wake lock and disables the other controls, only a long press ends it,
//   the lock is taken again when the page is visible again, and a failed lock is an error line;
// - a visible page resumes an AudioContext that is not running (iOS: 'interrupted' after a lock).
// The time constants of the page are made shorter here, so the test runs in about 2 s.
// Usage: node tools/wingman/test-page.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/wingman/server/page.html')
let src = /<script>\n([\s\S]*)<\/script>/.exec(fs.readFileSync(PAGE, 'utf8'))[1]
for (const [name, ms] of [['LOST_MS', 600], ['RETRY_MS', 30], ['WATCHDOG_MS', 200], ['HOLD_MS', 150]]) {
  const re = new RegExp(`\\b${name}=\\d+`)
  assert.match(src, re, `page.html defines ${name}`)
  src = src.replace(re, `${name}=${ms}`)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const items = [], cues = []
const el = () => {
  const d = { dataset: {}, style: {}, children: [], classes: [], value: '', textContent: '',
    classList: { add: c => d.classes.push(c) },
    prepend() {}, append() {}, addEventListener() {},
    remove: () => items.splice(items.indexOf(d), 1) }
  return d
}
const log = { prepend: d => items.unshift(d), get firstElementChild() { return items[0] }, set scrollTop(v) {},
  querySelectorAll: () => items.filter(d => d.dataset.from === 'server') }

// Each fetch of /audio takes the next step; with no step left it fails.
// 'fail': rejects. 'silent': 200, one block of silence, then no bytes until aborted.
// 'open': 200, a block of silence every 50 ms, until the test calls cut() (the stream ends).
// { kind: 'voice', rate }: as 'open', but the first block is speech, and rate (if given) is the X-Wingman-Rate header.
const steps = []
let audioCalls = 0, cut = () => {}
const rates = []  // the sample rate of each buffer that the page makes
function fetchStub(url, opts = {}) {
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

// An element whose event handlers the test can call: on(type)(event).
const target = () => { const h = {}, cls = new Set(); return Object.assign(el(), { disabled: false, readOnly: false,
  classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) },
  addEventListener: (type, f) => { (h[type] ||= []).push(f) }, fire: (type, e = {}) => (h[type] || []).forEach(f => f(e)) }) }
const doc = target()
// A fake wake lock: each request makes a sentinel; wake.fail makes the next request fail.
const wake = { requests: [], fail: false,
  request(type) { if (this.fail) { this.fail = false; return Promise.reject(new Error('NotAllowedError')) }
    const s = { type, released: false, release() { s.released = true; return Promise.resolve() } }
    this.requests.push(s); return Promise.resolve(s) } }
const audioContexts = []
let es
const ctx = {
  log, st: {}, paste: target(), dropped: el(), thr: target(), thrv: el(), ptt: target(), half: target(), meter: el(), awake: target(),
  document: Object.assign(doc, { createElement: el, visibilityState: 'visible' }),
  location: { search: '?t=x' }, URLSearchParams, localStorage: {}, navigator: { wakeLock: wake, mediaDevices: { getUserMedia: () => Promise.reject(new Error('no mic in the test')) } },
  DOMPurify: { sanitize: s => s }, marked: { parse: s => s },
  EventSource: class { static CLOSED = 2; readyState = 0; constructor() { es = this } },
  AudioContext: class { sampleRate = 48000; state = 'running'; currentTime = 0; destination = {}; resumes = 0
    constructor() { audioContexts.push(this) }
    resume() { this.resumes++; return Promise.resolve() }
    createBuffer(ch, n, rate) { rates.push(rate); return { duration: n / rate, getChannelData: () => new Float32Array(n) } }
    createBufferSource() { return { connect() {}, start() {}, stop() {} } } },
  Float32Array,
  fetch: fetchStub, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, performance,
  Uint8Array, Int16Array, ArrayBuffer, DataView, Blob, URL, Promise, Date, Math, JSON, Error, String, Number,
  addEventListener() {}, console,
}
vm.createContext(ctx)
vm.runInContext(src.replace(/function playCue\(name\)\{/, 'function playCue(name){ __cues.push(name); return;'), Object.assign(ctx, { __cues: cues }))

const lines = cls => items.filter(d => d.className === cls).map(d => d.textContent)
const dbgOf = what => lines('dbg').filter(t => t.includes(what))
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

  // A reply from Claude: an error reply has the error frame, renders Markdown, and plays ALERT.
  send({ kind: 'reply', text: '**build failed**', level: 'error' })
  assert.deepEqual(items[0].classes, ['error'], 'an error reply has the error frame')
  assert.equal(items[0].className, 'reply', 'an error reply is a reply: its text is Markdown')
  assert.equal(items[0].innerHTML, '**build failed**', 'the text goes through the Markdown renderer (a pass-through stub here)')
  send({ kind: 'reply', text: 'old failure', level: 'error', replay: true })
  assert.deepEqual(items[0].classes, ['error'], 'a replayed error reply keeps its frame')
  send({ kind: 'reply', text: 'test failed', level: 'error' })
  assert.deepEqual(items[0].classes, ['error'], 'a second error reply has the error frame too')
  send({ kind: 'reply', text: 'decide', level: 'attention' })
  assert.deepEqual(items[0].classes, ['attention'])
  send({ kind: 'reply', text: 'fine' })
  assert.deepEqual(items[0].classes, [])
  assert.deepEqual(cues, ['ALERT', 'ALERT', 'ALERT', 'REPLY'], 'error and attention replies play ALERT, a replay plays nothing, an ordinary reply plays REPLY')
  cues.length = 0
  console.log('ok: an error reply has the red frame and plays ALERT, also in the history without a cue')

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

  // Keep screen on (#116). A tap takes a screen wake lock and disables the other controls.
  const { awake, ptt, half, thr, paste } = ctx
  const controls = () => [ptt.disabled, half.disabled, thr.disabled, paste.readOnly]
  const tap = async () => { awake.fire('pointerdown'); await sleep(20); awake.fire('pointerup'); awake.fire('click'); await sleep(20) }
  await tap()
  assert.deepEqual(wake.requests.map(r => r.type), ['screen'], 'a tap asks for a screen wake lock')
  assert.deepEqual(controls(), [true, true, true, true], 'in the mode, the other controls are disabled')
  // A short touch in the bag changes nothing. While the button is held, it shows the press (class holding).
  awake.fire('pointerdown')
  assert.ok(awake.classList.contains('holding'), 'a press in the mode shows the fill of the hold')
  awake.fire('pointerup')
  assert.ok(!awake.classList.contains('holding'), 'a release before the end removes the fill')
  await tap()
  assert.equal(wake.requests.length, 1, 'a short touch takes no second lock')
  assert.equal(wake.requests[0].released, false, 'a short touch does not end the mode')
  assert.deepEqual(controls(), [true, true, true, true], 'a short touch leaves the controls disabled')
  // When the page is hidden, the system releases the lock; when it is visible again, the page takes a new one.
  wake.requests[0].released = true
  doc.visibilityState = 'hidden'; doc.fire('visibilitychange')
  doc.visibilityState = 'visible'; doc.fire('visibilitychange')
  await sleep(20)
  assert.equal(wake.requests.length, 2, 'a visible page in the mode takes the lock again')
  // A long press ends the mode; the click at its end does not start it again.
  awake.fire('pointerdown'); await sleep(250)
  assert.ok(!awake.classList.contains('holding'), 'the end of the mode removes the fill, also while the finger is still down')
  awake.fire('pointerup'); awake.fire('click'); await sleep(20)
  assert.equal(wake.requests[1].released, true, 'a long press releases the lock')
  assert.equal(wake.requests.length, 2, 'the click at the end of the long press takes no new lock')
  assert.deepEqual(controls(), [false, false, false, false], 'after the mode, the controls work again')
  doc.fire('visibilitychange'); await sleep(20)
  assert.equal(wake.requests.length, 2, 'out of the mode, a visible page takes no lock')
  console.log('ok: Keep screen on: a tap takes the lock and disables the controls, a short touch changes nothing, a long press ends it, the lock comes back when the page is visible')

  // A failed lock, or a browser without one: an error line, and the mode stays off.
  wake.fail = true
  await tap()
  assert.ok(lines('error').some(t => t.startsWith('keep screen on')), 'a failed lock is an error line')
  assert.deepEqual(controls(), [false, false, false, false], 'after a failed lock, the controls work')
  delete ctx.navigator.wakeLock
  const before = lines('error').length
  await tap()
  assert.equal(lines('error').length, before + 1, 'a browser without a wake lock: an error line')
  assert.deepEqual(controls(), [false, false, false, false], 'without a wake lock, the controls work')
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
}
process.exit(0)  // the page tries to connect forever

async function until(check, what, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return
  assert.fail(`timed out: ${what}`)
}
