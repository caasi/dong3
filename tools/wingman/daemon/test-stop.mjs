// The end of a session, of the daemon and of its backends:
// - the daemon exits after the grace when the last session left, and stops the backends that run its commands;
// - the session ends with the stop tool or with the end of stdin: the same cleanup.
// test-end.mjs has the end with a signal and a stop during a start.
// Each test starts and ends with no daemon.
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { GRACE, until, listening, world } from '../harness.mjs'

const { DATA, port, asrPort, ttsPort, asrCmd, open, sessionFiles, asrs, daemonGone, endsClean } = await world({ asr: ['0', 'stop-1500'] })
const c = await open('proj-gamma')

// A backend that a person started with the exact configured command line: the daemon adopts it and stops it.
// The TTS backend of the test has a different command line: it keeps running.
test('after the last stop and the grace, the daemon exits and stops the backends that run its commands', async () => {
  const a = await open('proj-alpha')
  for (const s of [a, c]) assert.ok(!(await s.call('start')).isError)
  a.child.kill('SIGKILL')
  await until('the daemon starts the ASR backend', () => listening(asrPort))
  assert.ok(!(await c.call('stop')).isError)
  await daemonGone('the last stop')
  assert.deepEqual(asrs(), [], 'the daemon stopped the ASR backend')
  const byHand = spawn(asrCmd[0], asrCmd.slice(1), { stdio: 'ignore', detached: true })
  await until('the hand-started ASR backend listens', () => listening(asrPort))
  assert.ok(!(await c.call('start')).isError)
  const stoppedAt = Date.now()  // after the start: the limit is for the exit, not for the start of a daemon
  assert.ok(!(await c.call('stop')).isError)
  assert.deepEqual(sessionFiles(), [], 'sockets and url files removed, also those of the killed session')
  await daemonGone('the last stop')
  assert.ok(Date.now() - stoppedAt < GRACE + 3000, 'the daemon exits within the grace and the backend stop')
  assert.equal(await listening(port), false, 'port released')
  assert.equal(fs.existsSync(path.join(DATA, 'daemon.sock')), false, 'the control socket is removed')
  await until('the adopted ASR backend is stopped', async () => byHand.exitCode !== null || byHand.signalCode !== null)
  assert.equal(await listening(ttsPort), true, 'a backend with a different command line keeps running')
})

test('the server stops and exits when its client goes away', async () => {
  assert.ok(!(await c.call('start')).isError)
  await until('the daemon starts the ASR backend', () => listening(asrPort))
  c.child.stdin.end()  // Claude Code ends the server without the stop tool
  await endsClean(c, 'stdin end')
})
