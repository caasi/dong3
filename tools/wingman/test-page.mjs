#!/usr/bin/env node
// Checks the script of plugins/wingman/server/page.html in Node, with a stub DOM (no browser):
// - an error line plays the ALERT cue, but not in the replayed history;
// - a lost /audio or /events stream is one small line at the loss and one at the recovery, also over many retries;
// - only a loss that lasts LOST_MS adds one error line;
// - the audio watchdog aborts a stream that sends no bytes, and the page connects again;
// - Keep screen on: a tap takes a wake lock and disables the other controls (also drop, paste and Space);
//   the button acts on the release, and only a release after HOLD_MS ends the mode (pointer or key);
//   the lock is taken again when the page is visible again; a lock lost in the mode ends it with a quiet line;
//   a lock that arrives after the end or the stop is released; a failed first lock is an error line;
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
// /utt answers after 60 ms with the Server-Timing in uttTiming ('' for a server without it).
let uttTiming = '', uttStatus = 204
const uttUrls = []
function fetchStub(url, opts = {}) {
  if (String(url).startsWith('utt')) uttUrls.push(String(url))
  if (String(url).startsWith('utt')) return sleep(60).then(() => ({ ok: uttStatus < 300, status: uttStatus, headers: { get: name => name === 'Server-Timing' && uttTiming || null } }))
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
const target = () => { const h = {}, cls = new Set(), attrs = {}; return Object.assign(el(), { disabled: false, readOnly: false, blur() {},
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
const audioContexts = []
let es
const ctx = {
  log, st: { textContent: '' }, paste: target(), dropped: el(), thr: target(), thrv: el(), ptt: target(), half: target(), meter: el(), awake: target(),
  document: Object.assign(doc, { createElement: el, visibilityState: 'visible' }),
  location: { search: '?t=x' }, URLSearchParams, localStorage: {}, navigator: { wakeLock: wake, mediaDevices: { getUserMedia: () => Promise.reject(new Error('no mic in the test')) } },
  DOMPurify: { sanitize: s => s }, marked: { parse: s => s },
  EventSource: class { static CLOSED = 2; readyState = 0; constructor() { es = this } close() {} },
  AudioContext: class { sampleRate = 48000; state = 'running'; currentTime = 0; destination = {}; resumes = 0
    constructor() { audioContexts.push(this) }
    resume() { this.resumes++; return Promise.resolve() }
    createBuffer(ch, n, rate) { rates.push(rate); return { duration: n / rate, getChannelData: () => new Float32Array(n) } }
    createBufferSource() { return { connect() {}, start() {}, stop() {} } } },
  Float32Array,
  fetch: fetchStub, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, performance,
  Uint8Array, Int16Array, ArrayBuffer, DataView, Blob, URL, Promise, Date, Math, JSON, Error, String, Number,
  addEventListener: (t, f) => { (win[t] ||= []).push(f) }, console,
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

  // An utterance: the page splits the round trip with the Server-Timing of /utt, in a line that stays in the log.
  // A VAD cut keeps the END_MS of silence at the end of the samples: it is the end wait, not speech.
  const timingLines = () => dbgOf('s speech ')
  // The upload is well above the rounding of the line (0.01 s), so a formula that leaves it out fails.
  uttTiming = 'recv;dur=30, asr;dur=20, deliver;dur=10'
  await ctx.send(new Array(27200).fill(0), 700)
  const vad = timingLines()[0] ?? ''
  assert.match(vad, /^\(1\.0s speech \+ 0\.70s end wait · round trip (0\.\d\d)s = upload 0\.03s \+ ASR 0\.02s \+ deliver 0\.01s \+ other (-?0\.\d\d)s\)$/)
  const [rt, other] = /round trip ([\d.]+)s.*other (-?[\d.]+)s/.exec(vad).slice(1).map(Number)
  assert.ok(Math.abs(rt - (0.03 + 0.02 + 0.01) - other) <= 0.011, `other is the round trip less the server parts: ${vad}`)
  // Push-to-talk sends at the key release: no end wait.
  uttTiming = ''
  await ctx.send(new Array(8000).fill(0))
  assert.match(timingLines()[0] ?? '', /^\(0\.5s speech · push-to-talk · round trip 0\.\d\ds\)$/, 'push-to-talk, and a server without Server-Timing: no split')
  assert.deepEqual(cues.filter(c => c === 'ACK'), ['ACK', 'ACK'], 'each recognized utterance plays ACK')
  assert.deepEqual(uttUrls.map(u => new URLSearchParams(u.split('?')[1]).get('end')), ['700', '0'], 'the page sends the end wait to the server: 0 for push-to-talk')
  // A failed utterance: no ACK and no timing line; the status line names the failure.
  const timingsBefore = timingLines().length
  uttStatus = 502; uttTiming = 'recv;dur=5, asr;dur=30'
  await ctx.send(new Array(16000).fill(0), 700)
  uttStatus = 204; uttTiming = ''
  assert.equal(ctx.st.textContent, 'ASR failed 502')
  assert.equal(timingLines().length, timingsBefore, 'a failed utterance adds no timing line')
  assert.deepEqual(cues.filter(c => c === 'ACK'), ['ACK', 'ACK'], 'a failed utterance plays no ACK')
  cues.length = 0
  console.log('ok: each utterance adds a timing line, split by the Server-Timing of /utt')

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

  // Keep screen on (#116). The button acts on the release: a tap starts the mode, a release after HOLD_MS ends it.
  const { awake, ptt, half, thr, paste } = ctx
  const controls = () => [ptt.disabled, half.disabled, thr.disabled, paste.readOnly]
  const on = () => awake.getAttribute('aria-pressed') === 'true'
  const down = (e = {}) => awake.fire('pointerdown', e), up = (e = {}) => awake.fire('pointerup', e)
  const press = async ms => { down(); await sleep(ms); up(); await sleep(20) }
  const tap = () => press(20), hold = () => press(250)
  const key = async (k, ms) => { const e = { key: k, preventDefault() {} }
    awake.fire('keydown', e); await sleep(ms); awake.fire('keyup', e); await sleep(20) }
  // Push-to-talk in the mode sends nothing (Space is off, and a phone has no Space): the mode turns it off.
  ptt.checked = true; ctx.localStorage.ptt = '1'
  await tap()
  assert.ok(!ptt.checked && ctx.localStorage.ptt === '0', 'the mode turns push-to-talk off')
  assert.deepEqual(wake.requests.map(r => r.type), ['screen'], 'a tap asks for a screen wake lock')
  assert.ok(on(), 'a tap starts the mode (aria-pressed)')
  assert.deepEqual(controls(), [true, true, true, true], 'in the mode, the other controls are disabled')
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
  ptt.checked = true
  let spaced = false
  win.keydown.forEach(f => f({ code: 'Space', target: {}, preventDefault() { spaced = true } }))
  assert.ok(!spaced, 'in the mode, Space does not talk')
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
  wake.requests.splice(1, 1)  // the old lock is done; the checks below count from the new one
  // A long press ends the mode at the release, not before.
  down(); await sleep(250)
  assert.ok(on() && awake.classList.contains('holding'), 'a long press keeps the mode until the release')
  up(); await sleep(20)
  assert.ok(!on() && wake.requests[1].released, 'the release after a long press ends the mode and releases the lock')
  assert.ok(!awake.classList.contains('holding'), 'the end of the mode removes the fill')
  assert.deepEqual(controls(), [false, false, false, false], 'after the mode, the controls work again')
  ptt.checked = true  // the mode turned it off when it took the lock again
  win.keydown.forEach(f => f({ code: 'Space', target: {}, preventDefault() { spaced = true } }))
  assert.ok(spaced, 'out of the mode, Space talks again')
  ptt.checked = false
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
  console.log('ok: Keep screen on: a tap starts the mode and disables the controls, drop, paste and Space; only a release after a long press or a long key ends it; the lock comes back when the page is visible')

  // A lock that the system releases while the page is visible, or a re-take that fails, ends the mode
  // with a quiet line (no error line, no ALERT): the phone can be in a bag.
  cues.length = 0
  const quiet = () => dbgOf('keep screen on').length
  let errs2 = lines('error').length, q0 = quiet()
  await tap(); wake.requests.at(-1).lose(); await sleep(20)
  assert.ok(!on(), 'a lock lost while the page is visible ends the mode')
  assert.deepEqual(controls(), [false, false, false, false], 'after a lost lock, the controls work')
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
  assert.ok(lines('error').some(t => t.startsWith('keep screen on')), 'a failed lock is an error line')
  assert.deepEqual(controls(), [false, false, false, false], 'after a failed lock, the controls work')
  const realWake = ctx.navigator.wakeLock
  delete ctx.navigator.wakeLock
  const before = lines('error').length
  await tap()
  assert.equal(lines('error').length, before + 1, 'a browser without a wake lock: an error line')
  assert.deepEqual(controls(), [false, false, false, false], 'without a wake lock, the controls work')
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

  // The session stops while the lock request waits, and while the button is held in the mode.
  await tap(); assert.ok(on())
  wake.delay = 100
  down()
  doc.visibilityState = 'hidden'; wake.requests.at(-1).lose(); doc.fire('visibilitychange')
  doc.visibilityState = 'visible'; doc.fire('visibilitychange')  // a re-take that waits
  es.readyState = 2; es.onerror()
  await sleep(150)
  assert.ok(wake.requests.at(-1).released, 'a lock that arrives after the stop is released')
  assert.ok(!awake.classList.contains('holding'), 'the stop removes the fill')
  assert.ok(!on() && awake.textContent === 'Keep screen on', 'after the stop, the button is not in the mode')
  assert.ok(awake.disabled, 'after the stop, the button is disabled')
  console.log('ok: the stop of the session ends the mode and releases a lock that arrives late')
}
process.exit(0)  // the page tries to connect forever

async function until(check, what, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return
  assert.fail(`timed out: ${what}`)
}
