// The daemon starts a backend again that ended by itself. test-restart-race.mjs has the races of the restart timer.
// Most of the time is the wait for the daemon, which looks at its backends each second. So the tests run at the same time,
// each one in its own world.
import { test, describe } from 'node:test'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { sleep, until, listening, world } from '../harness.mjs'

const [gaveUp, adopted] = [await world(), await world()]

describe('a restart of a backend', { concurrency: true }, () => {
  // A backend that ends by itself: the daemon starts it again. After 6 ends in 5 minutes it gives up, and the page shows an error.
  test('the daemon starts a backend again that ended by itself, and gives up after 6 ends', async () => {
    const { asrPort, base, URL_RE, request, sse, open, daemons, asrs, hello, registered, daemonGone } = gaveUp
    const d = await open('proj-delta')
    const [, idR, tokR] = URL_RE.exec((await d.call('start')).content[0].text)
    await until('the ASR backend listens', () => listening(asrPort))
    // First a new daemon, which adopts the running ASR backend: an adopted backend is watched too.
    const [dOld] = daemons()
    process.kill(dOld, 'SIGKILL')
    await until('a new daemon, and the session registered again', async () => daemons().length === 1 && !daemons().includes(dOld) && (await hello())?.sessions === 1)
    await registered(d)  // the daemon answers after its check of the backends, which adopts the ASR backend
    const evR = sse(`${base}/${idR}/events?t=${tokR}`)
    let pid = asrs()[0]
    process.kill(pid, 'SIGKILL')
    await until('the daemon starts the ASR backend again', async () => asrs().length === 1 && asrs()[0] !== pid && await listening(asrPort))
    assert.equal((await request(`${base}/${idR}/utt?t=${tokR}`, { method: 'POST', body: 'RIFF' })).status, 204, '/utt works again')
    for (let i = 2; i <= 6; i++) {
      pid = asrs()[0]
      process.kill(pid, 'SIGKILL')
      if (i < 6) await until(`start ${i} of the ASR backend`, () => asrs().length === 1 && asrs()[0] !== pid)
    }
    await until('the page gets an error', () => evR.data().some(e => e.kind === 'error' && /^asr: the backend ended again after 5 restarts in 5 minutes, /.test(e.text)))
    await sleep(1500)  // proves that no start comes: the daemon looks each second, and the wait of a restart is 200 ms
    assert.deepEqual(asrs(), [], 'the daemon does not start the backend again after it gave up')
    evR.req.destroy()
    assert.ok(!(await d.call('stop')).isError)
    await daemonGone('after the restarts')
    // The backend that the exit stops is not started again.
    assert.ok(!(await d.call('start')).isError)
    await until('the ASR backend runs', () => asrs().length === 1)
    assert.ok(!(await d.call('stop')).isError)
    await daemonGone('after the stop')
    await sleep(500)  // proves that no start comes: the wait of a restart is 200 ms
    assert.deepEqual(asrs(), [], 'no backend starts again after the exit of the daemon')
  })

  // Rule 15 counts only a spawn by a restart timer. Here the timer adopts a process that a person started while the
  // timer waited. The count shows in the wait of the next restart: 1000 ms when it is 0, 4000 ms when it is 1.
  test('a restart timer that adopts a process started by hand does not count it', async () => {
    const { asrPort, asrCmd, open, asrs, daemonGone, daemonLog } = adopted
    const m = await open('proj-mu', { env: { WINGMAN_BACKOFF_MS: '1000,4000' } })
    const adoptFrom = daemonLog().length, adoptLog = () => daemonLog().slice(adoptFrom)
    assert.ok(!(await m.call('start')).isError)
    await until('the ASR backend runs', async () => asrs().length === 1 && await listening(asrPort))
    process.kill(asrs()[0], 'SIGKILL')
    await until('the restart timer waits', () => /asr: backend group \d+ ended; start it again in 1000 ms/.test(adoptLog()))
    const hand = spawn(asrCmd[0], asrCmd.slice(1), { stdio: 'ignore', detached: true })
    await sleep(1700)  // proves that the timer starts nothing: it fires 1000 ms after its log line and adopts the process
    assert.deepEqual(asrs(), [hand.pid], `the daemon starts no process of its own:\n${adoptLog()}`)
    assert.equal([...adoptLog().matchAll(/asr: started \(pid \d+\)$/gm)].length, 1, `only the start of the session spawned:\n${adoptLog()}`)
    hand.kill('SIGKILL')
    await until('the adopted process is restarted', () => new RegExp(`asr: backend group ${hand.pid} ended; start it again in \\d+ ms`).test(adoptLog()))
    assert.match(adoptLog(), new RegExp(`asr: backend group ${hand.pid} ended; start it again in 1000 ms`), `an adopt is not counted:\n${adoptLog()}`)
    assert.ok(!(await m.call('stop')).isError)
    await daemonGone('after the adopt')
  })
})
