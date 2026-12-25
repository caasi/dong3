// The ready state (#176): the daemon sends the full state of the ASR and the TTS backend, and the session gives it to
// the page as the SSE event ready. Not in the history: a new /events connection gets the state of now, one event.
// test-broken-link.mjs has a command with a broken link.
// The tests wait for loads and for restarts, so they run at the same time, each one in its own world.
import { test, describe } from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sleep, until, listening, freePort, world } from '../harness.mjs'

const [lamps, foreign, giveUp, noStart] = [await world(), await world(), await world(), await world()]
const ttsPortR = await freePort()  // the fake TTS backend of the harness answers on the port of the configuration
const urlOf = p => `http://127.0.0.1:${p}`
const READY_ENV = { WINGMAN_READY_MS: '250', WINGMAN_READY_UP_MS: '1000' }  // the defaults are 2 s and 30 s
const readyOf = ev => ev.readies()
const tagsOf = (ev, name) => readyOf(ev).map(e => e[name]?.tag).filter((t, i, all) => t !== all[i - 1])

describe('the ready state', { concurrency: true }, () => {
  test('it goes from off to starting to up; a new page gets the state of now; it comes back to up after an end and after a reload', async () => {
    const { asrPort, base, URL_RE, config, backend, sse, open, procsOf, daemonGone } = lamps
    const asr = { url: urlOf(asrPort), command: backend('asr', asrPort, '1200') }  // it loads long enough for some checks
    config({ asr, tts: { url: urlOf(ttsPortR), command: backend('tts', ttsPortR, '900') } })
    // A long interval while both are up: a lamp that changes back within it comes from a check that a change started.
    const r1 = await open('proj-rho', { env: { ...READY_ENV, WINGMAN_READY_UP_MS: '60000' } })
    const [, idR1, tokR1] = URL_RE.exec((await r1.call('start')).content[0].text)
    const evR1 = sse(`${base}/${idR1}/events?t=${tokR1}`)
    await until('both backends are up in the ready event', () => readyOf(evR1).at(-1)?.asr?.tag === 'up' && readyOf(evR1).at(-1)?.tts?.tag === 'up', 15000)
    assert.deepEqual(readyOf(evR1)[0].asr, { tag: 'off' }, 'the register reply gives the state: the ASR waits for the TTS backend')
    assert.deepEqual(tagsOf(evR1, 'asr'), ['off', 'starting', 'up'], 'the ASR goes off, starting, up')
    assert.ok(tagsOf(evR1, 'tts').at(-1) === 'up' && !tagsOf(evR1, 'tts').includes('failed'), `the TTS backend goes starting, up: ${tagsOf(evR1, 'tts')}`)
    const evR2 = sse(`${base}/${idR1}/events?t=${tokR1}`)
    await until('a new connection gets the ready event', () => readyOf(evR2).length >= 1)
    await sleep(300)  // proves that no second event comes
    assert.deepEqual(readyOf(evR2).map(({ kind, asr, tts }) => ({ kind, asr, tts })), [{ kind: 'ready', asr: { tag: 'up' }, tts: { tag: 'up' } }], 'one event with the state of now, not the history of states')
    evR2.req.destroy()
    // A watched backend ends while both are up: the end shows, and the restarted backend shows up again before the next
    // slow check. The check that sees the end sets the next one to the short interval.
    const fromE = readyOf(evR1).length
    process.kill(procsOf(asr.command)[0], 'SIGKILL')
    await until('the restarted ASR is up again', () => readyOf(evR1).length > fromE + 1 && readyOf(evR1).at(-1).asr.tag === 'up', 20000)
    assert.ok(readyOf(evR1).slice(fromE).some(e => e.asr.tag === 'starting'), `the end of the ASR shows: ${tagsOf(evR1, 'asr')}`)
    // A reload that restarts the TTS backend: its lamp leaves up at once, and comes back.
    const fromT = readyOf(evR1).length
    config({ asr, tts: { url: urlOf(ttsPortR), command: backend('tts', ttsPortR, '1000') } })
    assert.ok(!(await r1.call('reload', { apply: true })).isError)
    await until('the restarted TTS backend leaves up', () => readyOf(evR1).slice(fromT).some(e => e.tts.tag !== 'up'), 3000)
    await until('the restarted TTS backend is up again', () => readyOf(evR1).at(-1).tts.tag === 'up', 20000)
    assert.ok(!(await r1.call('stop')).isError)
    evR1.req.destroy()
    await daemonGone('after the ready state')
  })

  // A backend that the daemon did not start or adopt (another command line) answers, then ends. Nothing restarts it: failed.
  test('it is failed for a backend that ended and that nobody restarts', async () => {
    const { asrPort, ttsPort, base, URL_RE, config, backend, sse, open, procsOf, daemonGone } = foreign
    const foreignAsr = spawn(process.execPath, backend('asr', asrPort, '0', 'foreign').slice(1), { stdio: 'ignore', detached: true })
    await until('the foreign ASR backend listens', () => listening(asrPort))
    const own = backend('asr', asrPort, '0')
    config({ asr: { url: urlOf(asrPort), command: own }, tts: { url: urlOf(ttsPort) } })
    const r2 = await open('proj-sigma', { env: READY_ENV })
    const [, idR2, tokR2] = URL_RE.exec((await r2.call('start')).content[0].text)
    const evF = sse(`${base}/${idR2}/events?t=${tokR2}`)
    await until('the foreign backend is up', () => readyOf(evF).at(-1)?.asr?.tag === 'up')
    assert.deepEqual(procsOf(own), [], 'the daemon did not start or adopt it')
    process.kill(-foreignAsr.pid, 'SIGKILL')
    await until('the ended backend that nobody restarts is failed', () => readyOf(evF).at(-1)?.asr?.tag === 'failed', 8000)
    assert.equal(readyOf(evF).at(-1).tts.tag, 'up', 'the other backend is still up')
    assert.ok(!(await r2.call('stop')).isError)
    evF.req.destroy()
    await daemonGone('after the foreign backend')
  })

  // The give-up: a backend that ends at once, over and over. After the restarts the state is failed, not starting.
  test('it is failed after the give-up', async () => {
    const { tmp, asrPort, ttsPort, base, URL_RE, config, sse, open, daemonGone, daemonLog } = giveUp
    config({ asr: { url: urlOf(asrPort), command: [process.execPath, '-e', 'setTimeout(() => process.exit(1), 100)', tmp] }, tts: { url: urlOf(ttsPort) } })
    const r3 = await open('proj-phi', { env: READY_ENV })
    const [, idR3, tokR3] = URL_RE.exec((await r3.call('start')).content[0].text)
    const evG = sse(`${base}/${idR3}/events?t=${tokR3}`)
    await until('the ASR is failed after the give-up', () => readyOf(evG).at(-1)?.asr?.tag === 'failed', 15000)
    assert.ok(tagsOf(evG, 'asr').includes('starting') || tagsOf(evG, 'asr')[0] === 'failed', `the ASR was starting before it failed: ${tagsOf(evG, 'asr')}`)
    assert.match(daemonLog(), /asr: the backend ended again after 5 restarts/)
    assert.ok(!(await r3.call('stop')).isError)
    evG.req.destroy()
    await daemonGone('after the give-up')
  })

  test('it is failed, not off, for a command that does not start', async () => {
    const { tmp, asrPort, ttsPort, base, URL_RE, config, sse, open, daemonGone } = noStart
    config({ asr: { url: urlOf(asrPort), command: [path.join(tmp, 'no-such-command')] }, tts: { url: urlOf(ttsPort) } })
    const r4 = await open('proj-chi', { env: READY_ENV })
    const [, idR4, tokR4] = URL_RE.exec((await r4.call('start')).content[0].text)
    const evN = sse(`${base}/${idR4}/events?t=${tokR4}`)
    await until('the ASR is failed when its command does not start', () => readyOf(evN).at(-1)?.asr?.tag === 'failed', 5000)
    assert.ok(!(await r4.call('stop')).isError)
    evN.req.destroy()
    await daemonGone('after the command that does not start')
  })
})
