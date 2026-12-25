// The end of a session with a signal, the end of a daemon that no session connects to, and a stop during a start.
// Each test starts and ends with no daemon.
import { test } from 'node:test'
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { PLUGIN, WINGMAN_DAEMON, VERSION, GRACE, until, listening, world } from '../harness.mjs'

const {
  DATA, asrPort, cfg, config, backend, open, sessionFiles, procsOf, asrs, hello, daemonGone, endsClean, daemonLog,
} = await world({ asr: ['0', 'stop-500'] })  // the daemon waits for the end of the backend
const [d, e] = [await open('proj-delta'), await open('proj-epsilon')]

// A signal ends the server: a terminal hangup reaches it, because it shares the process group of claude.
// With two signals and stdin end together, the cleanup runs once and completes.
test('a signal stops the server; the cleanup runs once', async () => {
  for (const [s, end, what] of [
    [d, () => d.child.kill('SIGTERM'), 'SIGTERM'],
    [e, () => { e.child.kill('SIGHUP'); e.child.kill('SIGTERM'); e.child.stdin.end() }, 'SIGHUP, SIGTERM and stdin end'],
  ]) {
    assert.ok(!(await s.call('start')).isError)
    await until('the daemon starts the ASR backend', () => listening(asrPort))
    end()
    await endsClean(s, what)
  }
})

// A daemon whose session ended before it connected: the grace runs from the start, so it exits by itself.
test('a daemon that no session connects to exits after the grace', async () => {
  // The copy that a session makes: the daemon runs from the data directory.
  fs.mkdirSync(path.join(DATA, 'daemon'), { recursive: true })
  fs.copyFileSync(path.join(PLUGIN, 'server/daemon.mjs'), path.join(DATA, 'daemon', `daemon-v${VERSION}.mjs`))
  const lone = spawn(process.execPath, [path.join(DATA, 'daemon', `daemon-v${VERSION}.mjs`), DATA, PLUGIN],
    { stdio: 'ignore', env: { ...process.env, WINGMAN_GRACE_MS: String(GRACE) } })
  await until('the lone daemon listens', () => fs.existsSync(path.join(DATA, 'daemon.sock')))
  await until('the lone daemon exits after the grace', () => lone.exitCode !== null, GRACE + 3000)
  assert.equal(lone.exitCode, 0)
})

// A stop while start waits for a backend: the stop waits for the start, then ends the session, so no url file stays.
// The TTS URL accepts connections and never answers, so the backend check waits for its 2 s timeout.
test('a stop during start leaves no url file; a daemon in its exit starts no backend', async () => {
  const b = await open('proj-beta')
  // The daemon exits while its check of the TTS URL still waits. An ASR backend that takes 2.5 s to stop makes the exit last
  // past that wait. It runs before the start: the daemon would not start it before the TTS backend answers.
  const slowCmd = backend('asr', asrPort, '0', 'stop-2500')
  spawn(slowCmd[0], slowCmd.slice(1), { stdio: 'ignore', detached: true })
  await until('the hand-started ASR backend listens', () => listening(asrPort))
  const silent = net.createServer(() => {})
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve))
  silent.unref()  // a failed assertion must not keep the process of this file alive
  config({ asr: { ...cfg.asr, command: slowCmd }, tts: { ...cfg.tts, url: `http://127.0.0.1:${silent.address().port}` } })
  const starting = b.call('start')
  await until('the daemon has the register of the session', async () => (await hello())?.sessions === 1)
  const stopping = b.call('stop')
  assert.match(execFileSync(process.execPath, [WINGMAN_DAEMON, 'stop', DATA]).toString(), /stopped/, 'wingman-daemon stop')
  const [cut, stopped] = await Promise.all([starting, stopping])
  config()
  assert.ok(!cut.isError, `the start ends before the stop: ${cut.content[0].text}`)
  assert.ok(!stopped.isError, stopped.content[0].text)
  assert.deepEqual(sessionFiles(), [], 'no url file for a stopped session')
  await daemonGone('after the stop during start')
  silent.close()
  // The start registers again with the next daemon, which may start the backend: look only at the daemon that exited.
  const exiting = [...daemonLog().matchAll(/\[(\d+)\] exit requested/g)].at(-1)[1]
  assert.doesNotMatch(daemonLog(), new RegExp(`\\[${exiting}\\] tts: started`), 'a daemon in its exit starts no backend')
  assert.deepEqual(procsOf(slowCmd), [], 'no backend after the exit')
  assert.deepEqual(asrs(), [], 'no backend after the exit')
})
