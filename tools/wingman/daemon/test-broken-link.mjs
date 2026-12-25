// A venv whose python links to a removed Python: the daemon starts no process, the ready state is failed, and the note in the
// start result names the link, the version and the repair. Each test passes alone, and ends with no daemon.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { until, procs, freePort, world } from '../harness.mjs'

const { tmp, ttsPort, base, URL_RE, config, backend, sse, open, procsOf, daemonGone } = await world()
const asrPortG = await freePort()
const urlOf = p => `http://127.0.0.1:${p}`
const READY_ENV = { WINGMAN_READY_MS: '250', WINGMAN_READY_UP_MS: '1000' }  // the defaults are 2 s and 30 s
const readyOf = ev => ev.readies()
const lostVenv = path.join(tmp, 'lost-venv')
fs.mkdirSync(path.join(lostVenv, 'bin'), { recursive: true })
const lostPy = path.join(lostVenv, 'bin', 'python'), lostTarget = path.join(tmp, 'removed-python3.12')
fs.symlinkSync(lostTarget, lostPy)
fs.symlinkSync('python', path.join(lostVenv, 'bin', 'python3'))  // a chain: the note names its missing end
// How python -m venv and uv write the version of the Python.
const cfgOf = { venv: 'home = /usr/bin\nversion = 3.12.3\n', uv: 'home = /usr/bin\nversion_info = 3.12.3\n' }
const writtenBy = tool => fs.writeFileSync(path.join(lostVenv, 'pyvenv.cfg'), cfgOf[tool])
// The note for a path in the venv that a command of a backend names.
const noteOf = (name, link) => `${name}: wingman does not start the backend. ${link} links to ${lostTarget}, which does not exist. It is the Python of the venv ${lostVenv}, which needs Python 3.12. Run \`uv python install 3.12\` and \`uv venv --allow-existing --managed-python --python 3.12 ${lostVenv}\``
const directCmd = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', lostPy]

test('a broken link in the ASR command: no spawn, and the ready state is failed', async () => {
  writtenBy('venv')
  const lostCmd = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', path.join(lostVenv, 'bin', 'python3')]
  config({ asr: { url: urlOf(asrPortG), command: lostCmd }, tts: { url: urlOf(ttsPort) } })
  const r5 = await open('proj-psi', { env: READY_ENV })
  const startLost = (await r5.call('start')).content[0].text
  const [, idR5, tokR5] = URL_RE.exec(startLost)
  const evV = sse(`${base}/${idR5}/events?t=${tokR5}`)
  await until('the ASR is failed when an argument links to a missing file', () => readyOf(evV).at(-1)?.asr?.tag === 'failed', 5000)
  const lostNote = noteOf('asr', path.join(lostVenv, 'bin', 'python3'))
  assert.ok(startLost.includes(lostNote), `the start reply names the link, the version and the repair:\n${startLost}`)
  assert.ok(!procs().some(p => p.args === lostCmd.join(' ')), 'no backend process with the broken link')
  assert.ok(!(await r5.call('stop')).isError)
  evV.req.destroy()
  await daemonGone('after the broken link')
})

// The incident: the TTS backend never answers, so the ASR would wait 120 s for it. A broken link does not wait.
test('a broken link in the ASR command is in the start result also when the TTS backend does not answer', async () => {
  writtenBy('uv')
  const ttsSilent = [process.execPath, '-e', 'setTimeout(() => {}, 60000)', 'silent-tts']
  config({ asr: { url: urlOf(asrPortG), command: directCmd }, tts: { url: urlOf(await freePort()), command: ttsSilent } })
  const r6 = await open('proj-omega', { env: { ...READY_ENV, WINGMAN_TTS_FIRST_MS: '60000' } })
  const waitFrom = Date.now()
  const startWait = (await r6.call('start')).content[0].text
  assert.ok(startWait.includes(noteOf('asr', lostPy)), `with a TTS backend that does not answer, the start reply still names the broken link:\n${startWait}`)
  assert.ok(Date.now() - waitFrom < 15000, `the start reply does not wait for the TTS backend: ${Date.now() - waitFrom} ms`)
  assert.ok(!(await r6.call('stop')).isError)
  await daemonGone('after the broken ASR link with a silent TTS backend')
})

// The two commands exchanged: the TTS backend cannot start, so the ASR backend does not wait for it.
test('a broken link in the TTS command: the ASR backend starts at once', async () => {
  writtenBy('uv')
  const asrPortL = await freePort(), asrCmdL = backend('asr', asrPortL, '0', 'broken-tts')
  config({ asr: { url: `${urlOf(asrPortL)}/`, command: asrCmdL }, tts: { url: urlOf(await freePort()), command: directCmd } })
  const r7 = await open('proj-alpha2', { env: { ...READY_ENV, WINGMAN_TTS_FIRST_MS: '60000' } })
  const startTtsLost = (await r7.call('start')).content[0].text
  assert.ok(startTtsLost.includes(noteOf('tts', lostPy)), `the start reply names the broken link of the TTS command:\n${startTtsLost}`)
  assert.doesNotMatch(startTtsLost, /asr: starts when the TTS backend answers/, 'the ASR backend does not wait for a TTS backend that cannot start')
  await until('the ASR backend starts with a broken TTS link', () => procsOf(asrCmdL).length === 1, 10000)
  assert.ok(!(await r7.call('stop')).isError)
  await daemonGone('after the broken TTS link')
})
