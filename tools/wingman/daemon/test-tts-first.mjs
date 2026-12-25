// The ASR backend starts after the TTS backend answers (ttsFirst in daemon.mjs): a vLLM ASR backend that measures the
// free GPU memory while a TTS model loads stops. The start does not wait for it; a reload that starts both does the same.
// The tests wait for loads and for limits, so they run at the same time, each one in its own world.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { until, listening, freePort, world } from '../harness.mjs'

const LOAD = '2000'  // ms: the load of the TTS model. The daemon looks each second whether the TTS backend answers.
// A world with its own TTS port: the fake TTS backend of the harness answers on the port of the configuration.
async function place() {
  const w = await world(), ttsPortT = await freePort()
  const asrUrl = `http://127.0.0.1:${w.asrPort}/`, ttsUrl = `http://127.0.0.1:${ttsPortT}`
  const asrCmdT = w.backend('asr', w.asrPort)
  // A session whose two backends run and answer: the start for the tests of a reload.
  async function running(env) {
    w.config({ asr: { url: asrUrl, command: asrCmdT }, tts: { url: ttsUrl, command: w.backend('tts', ttsPortT) } })
    const t = await w.open('proj-tau', { env })
    assert.ok(!(await t.call('start')).isError)
    await until('both backends answer', async () => await listening(w.asrPort) && await listening(ttsPortT), 10000)
    return t
  }
  return { ...w, ttsPortT, asrUrl, ttsUrl, asrCmdT, running }
}
const [start, both, onlyTheTts, limit, noCommand] = [await place(), await place(), await place(), await place(), await place()]

describe('the ASR backend and the load of the TTS backend', { concurrency: true }, () => {
  test('a start does not wait for the TTS model, and the ASR backend starts after the TTS backend answers', async () => {
    const { ttsPortT, asrUrl, ttsUrl, asrCmdT, config, backend, open, procsOf, daemonGone } = start
    config({ asr: { url: asrUrl, command: asrCmdT }, tts: { url: ttsUrl, command: backend('tts', ttsPortT, LOAD) } })
    const t = await open('proj-tau', { env: { WINGMAN_TTS_FIRST_MS: '20000' } })
    const tStart = await t.call('start')
    assert.ok(!tStart.isError, tStart.content[0].text)
    assert.match(tStart.content[0].text, /tts: started/, 'the start starts the TTS backend')
    assert.match(tStart.content[0].text, /asr: starts when the TTS backend answers/, 'the start does not wait for the TTS model')
    assert.deepEqual(procsOf(asrCmdT), [], 'no ASR backend while the TTS backend loads')
    await until('the ASR backend starts', () => procsOf(asrCmdT).length === 1, 10000)
    assert.ok(await listening(ttsPortT), 'the ASR backend starts after the TTS backend answers')
    assert.ok(!(await t.call('stop')).isError)
    await daemonGone('after the TTS-first start')
  })

  test('a reload that starts both backends does the same', async () => {
    const { asrPort, ttsPortT, asrUrl, ttsUrl, config, backend, procsOf, daemonGone, running } = both
    const t = await running({ WINGMAN_TTS_FIRST_MS: '20000' })
    const ttsCmdT2 = backend('tts', ttsPortT, LOAD, 'second'), asrCmdT2 = backend('asr', asrPort, '0', 'second')
    config({ asr: { url: asrUrl, command: asrCmdT2 }, tts: { url: ttsUrl, command: ttsCmdT2 } })
    const tReload = await t.call('reload', { apply: true })
    assert.ok(!tReload.isError, tReload.content[0].text)
    assert.match(tReload.content[0].text, /asr: starts when the TTS backend answers/, 'the reload does not wait for the TTS model')
    assert.deepEqual(procsOf(asrCmdT2), [], 'no new ASR backend while the new TTS backend loads')
    await until('the new ASR backend starts', () => procsOf(asrCmdT2).length === 1, 15000)
    assert.ok(await listening(ttsPortT), 'the new ASR backend starts after the new TTS backend answers')
    assert.ok(!(await t.call('stop')).isError)
    await daemonGone('after the reload of both')
  })

  test('a reload that changes only the TTS backend gives no note that the ASR backend starts later', async () => {
    const { ttsPortT, asrUrl, ttsUrl, asrCmdT, config, backend, procsOf, daemonGone, running } = onlyTheTts
    const t = await running()
    const ttsCmdT3 = backend('tts', ttsPortT, LOAD, 'third')
    config({ asr: { url: asrUrl, command: asrCmdT }, tts: { url: ttsUrl, command: ttsCmdT3 } })
    const onlyTts = await t.call('reload', { apply: true })
    assert.ok(!onlyTts.isError, onlyTts.content[0].text)
    assert.doesNotMatch(onlyTts.content[0].text, /asr: starts when/, 'the ASR backend runs: no note that it starts later')
    assert.equal(procsOf(asrCmdT).length, 1, 'the ASR backend keeps running')
    assert.ok(!(await t.call('stop')).isError)
    await daemonGone('after the reload of TTS')
  })

  test('when the TTS backend never answers, the ASR backend starts at the limit of the wait', async () => {
    const { asrPort, ttsPortT, asrUrl, ttsUrl, config, backend, procsOf, daemonGone, daemonLog, running } = limit
    const t = await running({ WINGMAN_TTS_FIRST_MS: '3000' })
    const ttsNever = backend('tts', ttsPortT, '600000', 'never'), asrCmdT3 = backend('asr', asrPort, '0', 'third')
    config({ asr: { url: asrUrl, command: asrCmdT3 }, tts: { url: ttsUrl, command: ttsNever } })
    const neverFrom = daemonLog().length, never = await t.call('reload', { apply: true })
    assert.match(never.content[0].text, /asr: starts when the TTS backend answers/, never.content[0].text)
    const tNever = Date.now()
    await until('the ASR backend starts at the limit of the wait', () => procsOf(asrCmdT3).length === 1, 15000)
    assert.ok(Date.now() - tNever > 1500, `the ASR backend waited ${Date.now() - tNever} ms, not the limit`)
    assert.match(daemonLog().slice(neverFrom), /asr: the TTS backend did not answer in 3 s/)
    assert.ok(!(await t.call('stop')).isError)
    await daemonGone('after the limit')
  })

  // No ASR command (an ASR server of its own): a start does not wait for the TTS backend. The TTS backend never
  // answers, so a start that waits writes "did not answer" before it answers: no timing in this check.
  test('a start with no ASR command does not wait for the TTS backend', async () => {
    const { ttsPortT, asrUrl, ttsUrl, config, backend, open, daemonGone, daemonLog, running } = noCommand
    const t = await running({ WINGMAN_TTS_FIRST_MS: '3000' })
    config({ asr: { url: asrUrl }, tts: { url: ttsUrl, command: backend('tts', ttsPortT, '600000', 'fifth') } })
    assert.ok(!(await t.call('reload', { apply: true })).isError)
    const u = await open('proj-upsilon')
    const uFrom = daemonLog().length, uStart = await u.call('start')
    assert.ok(!uStart.isError, uStart.content[0].text)
    assert.doesNotMatch(daemonLog().slice(uFrom), /the TTS backend did not answer/, 'a start with no ASR command does not wait for the TTS backend')
    assert.doesNotMatch(uStart.content[0].text, /asr: starts when/, uStart.content[0].text)
    assert.ok(!(await u.call('stop')).isError)
    assert.ok(!(await t.call('stop')).isError)
    await daemonGone('after the start with no ASR command')
  })
})
