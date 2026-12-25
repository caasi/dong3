// reload (#125): the daemon applies a changed config.json while the sessions run. Only a backend whose command changed
// starts again; the id and the token stay. A check changes nothing.
// Sessions B and D run during all the tests. Each test starts with running(), which applies the configuration that it needs.
// test-reload-restart.mjs has the reloads that meet a restart of the daemon.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sleep, until, listening, world } from '../harness.mjs'

const {
  tmp, DATA, asrPort, base, URL_RE, cfg, config, asrCmd, backend, request, status, sse, open, procsOf, asrs,
} = await world()
const asrCmd2 = backend('asr', asrPort, '200')
const [b, d] = [await open('proj-beta'), await open('proj-delta')]
let idL, tokL
before(async () => {
  ;[, idL, tokL] = URL_RE.exec((await d.call('start')).content[0].text)
  assert.ok(!(await b.call('start')).isError)
})
// Both sessions run with the configuration of the world, with this ASR command, and the ASR backend answers.
async function running(command) {
  config({ asr: { ...cfg.asr, command } })
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  await until('the ASR backend runs', async () => procsOf(command).length === 1 && await listening(asrPort))
}

test('reload restarts only the backend whose command changed; a check changes nothing; the URL stays', async () => {
  await running(asrCmd)
  const asr0 = asrs()[0]
  assert.match((await d.call('reload')).content[0].text, /^No change in /, 'a reload with no change')
  config({ language: 'Japanese', asr: { ...cfg.asr, command: asrCmd2 } })
  const check = (await d.call('reload')).content[0].text
  assert.match(check, /^Changes in .*: asr\.command, language\.$/m, check)
  assert.match(check, /^Restarts: asr\.$/m, check)
  assert.match(check, /apply: true/, check)
  assert.match(check, /^TTS voice: fake \(English\)\.$/m, 'the check gives what the TTS backend can do')
  assert.match(check, /^Warning: the running TTS backend does not list Japanese\./m, 'a language that the backend does not list')
  assert.match(check, /^TTS languages: English \(from the backend\)\.$/m, 'the check names where the languages come from')
  await sleep(300)  // proves that no backend starts or stops
  assert.deepEqual(asrs(), [asr0], 'a check changes nothing')
  const applied = await d.call('reload', { apply: true })
  assert.ok(!applied.isError, applied.content[0].text)
  assert.match(applied.content[0].text, /^Spoken language: Japanese\.$/m, applied.content[0].text)
  await until('the new ASR backend runs and the old one is gone', async () => procsOf(asrCmd2).length === 1 && !asrs().length && await listening(asrPort))
  assert.equal(await status(`${base}/${idL}/?t=${tokL}`), 200, 'the URL of the session stays valid')
  assert.equal((await request(`${base}/${idL}/utt?t=${tokL}`, { method: 'POST', body: 'RIFF' })).status, 204, '/utt works after the reload')
})

// A reload that turns streaming off: a new piece is refused, but the page can still cancel the stream that runs.
// This session has the idle time of 30 s, so only the cancel can end the stream within the test.
test('a reload that turns streaming off: a new piece is refused, a cancel still works', async () => {
  await running(asrCmd2)
  const evL = sse(`${base}/${idL}/events?t=${tokL}`), runningId = 'cccc0000cccc0000'
  const pieceL = (seq, more = '') => request(`${base}/${idL}/piece?t=${tokL}&id=${runningId}&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(9600) })
  assert.equal((await pieceL(0)).status, 204, 'a piece while streaming is on')
  const { stream: _on, ...asrOff } = cfg.asr
  config({ asr: { ...asrOff, command: asrCmd2 } })
  assert.match((await d.call('reload')).content[0].text, /^Nothing restarts: /m, 'asr.stream restarts no backend')
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  assert.equal((await pieceL(1)).status, 404, 'streaming is off: a new piece is refused')
  assert.ok(!evL.data().some(e => e.id === runningId && e.kind === 'partial-end'), 'the stream still runs before the cancel: no idle drop ended it')
  assert.equal((await pieceL(0, '&cancel=1')).status, 204, 'a cancel still works when streaming is off')
  await until('the cancel removes the partial line', () => evL.data().some(e => e.id === runningId && e.kind === 'partial-end'))
  evL.req.destroy()
})

test('after a reload, the daemon watches the new backend', async () => {
  await running(asrCmd)
  await running(asrCmd2)
  const watched2 = procsOf(asrCmd2)[0]
  process.kill(watched2, 'SIGKILL')
  await until('the daemon watches the new backend: it starts it again with the new command', () => procsOf(asrCmd2).length === 1 && procsOf(asrCmd2)[0] !== watched2)
})

// The race of the TLA+ model (tools/wingman/tla/Reload.tla, #125): during a reload, the watcher restarts the backend and a session
// registers. The backend of the new config must run at the end, and the daemon must watch it.
// Limit: a smoke test. It passed 3 times out of 3 with rules 13 and 14 of daemon.mjs removed: the window of the
// model (an ensure that reads the old command before the switch and resumes after it) is too short to hit here.
// test-reload-model.sh checks the two rules in the model.
test('a reload during a restart of the watcher and a register ends with the backend of the config', async () => {
  await running(asrCmd2)
  const e = await open('proj-epsilon')
  // The new backend loads for 1 s: the watcher and the register must find it by its command line, not by its answer.
  const slow = backend('asr', asrPort, '1000'), slows = () => procsOf(slow)
  config({ asr: { ...cfg.asr, command: slow } })
  process.kill(procsOf(asrCmd2)[0], 'SIGKILL')  // the watcher schedules a restart with the command of asrCmd2
  const [raced, joined] = await Promise.all([d.call('reload', { apply: true }), e.call('start')])
  assert.ok(!raced.isError, raced.content[0].text)
  assert.ok(!joined.isError, joined.content[0].text)
  await until('the ASR backend of the config runs', async () => slows().length === 1 && !procsOf(asrCmd2).length && await listening(asrPort))
  await sleep(1500)  // proves that the old backend does not come back
  assert.equal(slows().length, 1, 'the backend of the config still runs')
  assert.deepEqual(procsOf(asrCmd2), [], 'the backend of the old config does not come back')
  const asrR = slows()[0]
  process.kill(asrR, 'SIGKILL')
  await until('the daemon watches the backend after the race', () => slows().length === 1 && slows()[0] !== asrR)
  assert.ok(!(await e.call('stop')).isError)
})

// A session that registers while an apply runs (#125 review): the daemon answers its register before it sends
// the new config to it. The old backend takes 1.5 s to end on SIGTERM, so the start below arrives inside the apply.
test('a session that starts during an apply gets its register reply', async () => {
  await running(backend('asr', asrPort, '0', 'stop-1500'))
  config({ asr: { ...cfg.asr, command: asrCmd2 } })
  const g = await open('proj-gamma2')
  // 300 ms: the apply waits for the end of the old backend.
  const [held, inside] = await Promise.all([d.call('reload', { apply: true }), sleep(300).then(() => g.call('start'))])
  assert.ok(!held.isError, held.content[0].text)
  assert.ok(!inside.isError, `a start during an apply: ${inside.content[0].text}`)
  const [, idI, tokI] = URL_RE.exec(inside.content[0].text)
  assert.equal(await status(`${base}/${idI}/?t=${tokI}`), 200, 'the page of the session that started during the apply')
  assert.ok(!(await g.call('stop')).isError)
})

// A config that start refuses: a check names the problem, an apply refuses it and stops nothing.
test('a reload refuses a config that start refuses', async () => {
  await running(asrCmd2)
  const asrNow = procsOf(asrCmd2)
  config({ asr: { command: cfg.asr.command } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.url missing\. A reload with apply refuses it\./)
  const badApply = await d.call('reload', { apply: true })
  assert.equal(badApply.isError, true, 'an apply of a config that start refuses')
  assert.match(badApply.content[0].text, /asr\.url missing\. Nothing was applied\./)
  await sleep(300)  // proves that no backend stops
  assert.deepEqual(procsOf(asrCmd2), asrNow, 'the refused apply stopped nothing')
  config({ asr: { ...cfg.asr, stream: null } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.stream is not an object/, 'null as asr.stream')
  config({ tts: { ...cfg.tts, ref_wav: tmp } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.ref_wav is not a file\./, 'a directory as ref_wav')
  config({ tts: { url: 'https://127.0.0.1:1' } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.url is not an http: URL/, 'an https URL for the /say contract')
  config({ tts: { url: 'localhost:8000', api: 'openai' } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.url is not an http: or https: URL/, 'a URL with no scheme for tts.api openai')
  config({ tts: { ...cfg.tts, gain_db: 100 } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.gain_db is 100: give a gain from -60 to \+40 dB\./, 'a gain out of range')
  config({ tts: { ...cfg.tts, gain_db: '-6' } })
  assert.match((await d.call('reload')).content[0].text, /is not valid: tts\.gain_db is not a number\./, 'a string as gain_db')
  const gs = await open('proj-gain')
  const startRefused = await gs.call('start')
  assert.equal(startRefused.isError, true, 'start refuses a config that a reload refuses: a gain_db of text is not a number')
  assert.match(startRefused.content[0].text, /tts\.gain_db is not a number/)
})

// An error in one step of an apply: the apply goes on and names the error. A later reload starts the backend.
test('an error in an apply is named; a later reload starts the backend', async () => {
  await running(asrCmd2)
  config()
  const asrLog = path.join(DATA, 'asr.log')
  fs.renameSync(asrLog, `${asrLog}.keep`)
  fs.mkdirSync(asrLog)  // the daemon cannot open the log of the new backend: EISDIR
  const broken = await d.call('reload', { apply: true })
  assert.ok(!broken.isError, broken.content[0].text)
  assert.match(broken.content[0].text, /^Applied: asr\.command\.$/m, broken.content[0].text)
  assert.match(broken.content[0].text, /^asr: EISDIR/m, broken.content[0].text)
  assert.deepEqual([asrs(), procsOf(asrCmd2)], [[], []], 'no ASR backend runs')
  fs.rmdirSync(asrLog)
  fs.renameSync(`${asrLog}.keep`, asrLog)
  const healed = (await d.call('reload', { apply: true })).content[0].text
  assert.match(healed, /^No change in .*\.$/m, healed)
  assert.match(healed, /^asr: started/m, 'a reload with no change starts the backend that did not start')
  assert.match(healed, /^Spoken language: English\.$/m, 'an apply with no change gives the spoken language too')
  await until('the ASR backend runs again', async () => asrs().length === 1 && await listening(asrPort))
})

// Two reload calls at the same time in one session: each gets its own answer.
test('two reload calls at the same time each get their own answer', async () => {
  await running(asrCmd)
  config({ language: 'German' })
  const tP = Date.now()
  const [pCheck, pApply] = await Promise.all([d.call('reload'), d.call('reload', { apply: true })])
  assert.ok(Date.now() - tP < 10000, `two reload calls took ${Date.now() - tP} ms`)
  assert.match(pCheck.content[0].text, /^Changes in .*: language\.$/m, pCheck.content[0].text)
  assert.match(pApply.content[0].text, /^Applied: language\.$/m, pApply.content[0].text)
  config()
  assert.match((await d.call('reload', { apply: true })).content[0].text, /^Applied: language\.$/m)
})
