// Rule 15 of daemon.mjs (tools/wingman/tla/Restart.tla, #146): a restart timer whose watched object was replaced starts
// nothing. The daemon of these tests waits 1.5 s before each restart. The tests run at the same time, each one in its own world.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { sleep, until, world } from '../harness.mjs'

const [chain, race] = [await world(), await world()]
const WAIT = 1500, env = { WINGMAN_BACKOFF_MS: String(WAIT) }
const waits = new RegExp(`asr: backend group \\d+ ended; start it again in ${WAIT} ms`)

describe('a restart timer whose backend was started again', { concurrency: true }, () => {
  // The ASR backend here ends 500 ms after its start without a listen, as a backend that cannot bind its port.
  // The reload apply below, with no change, starts its own process about 1.4 s before the first timer fires. That process also
  // ends before it. Without rule 15, the first timer then starts one more process, in a second restart chain (measured:
  // this test fails with the daemon.mjs of version 8).
  test('a restart timer whose backend a reload started again starts nothing: one restart chain', async () => {
    const { tmp, cfg, config, open, daemonGone, daemonLog } = chain
    const dieCmd = [process.execPath, '-e', 'setTimeout(() => process.exit(1), 500)', tmp]  // tmp: the cleanup finds it
    config({ asr: { ...cfg.asr, command: dieCmd } })
    const h = await open('proj-eta', { env })
    const logFrom = daemonLog().length, logNow = () => daemonLog().slice(logFrom)
    assert.ok(!(await h.call('start')).isError)
    await until('the first restart timer waits', () => waits.test(logNow()), 5000)
    const [, groupA] = /asr: backend group (\d+) ended; start it again/.exec(logNow())
    const chained = await h.call('reload', { apply: true })
    assert.ok(!chained.isError, chained.content[0].text)
    const starts = () => [...new Set([...logNow().matchAll(/asr: started \(pid (\d+)\)/g)].map(m => m[1]))]  // a timer logs each start twice
    assert.equal(starts().length, 2, `the apply starts the ASR backend: ${logNow()}`)
    const stale = `asr: no restart for backend group ${groupA}: it is no longer the watched backend`
    await until('the first timer fires', () => logNow().includes(stale) || starts().length > 2, 6000)
    assert.ok(logNow().includes(stale) && starts().length === 2, `the first timer starts nothing:\n${logNow()}`)
    // The one chain that is left still restarts: the timer of the apply's object starts the backend again.
    await until('the timer of the new object starts the backend again', () => starts().length === 3, 8000)
    config()
    assert.ok(!(await h.call('reload', { apply: true })).isError)
    assert.ok(!(await h.call('stop')).isError)
    await daemonGone('after the restart chain')
  })

  // Rule 15, the register race (Restart.tla with Regs = 1): a session that registers during the await of answers() in
  // the ensure of a restart timer. The ASR URL here goes to a server that accepts each connection and never answers,
  // so each answers() takes its 2 s timeout. The first timer fires 1.5 s after its log line, at T. The second session
  // registers so that its own ensure spawns at about T + 0.85 s, and the test fails if the spawn is not between T and
  // T + 1.5 s. That process ends 300 ms after its start, plus the startup of Node. The first timer resumes at T + 2 s.
  // With the check before the await (daemon.mjs version 9), it then starts a third process. A later spawn by the
  // register could still run at T + 2 s: a version 9 timer would then adopt it and pass this test.
  test('a restart timer whose backend a register started again during its await starts nothing', async () => {
    const { tmp, config, open, daemonGone, daemonLog } = race
    const hole = net.createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise(r => hole.once('listening', r))
    hole.unref()  // a test that fails before the close must end too
    const quickDie = [process.execPath, '-e', 'setTimeout(() => process.exit(1), 300)', tmp]
    config({ asr: { url: `http://127.0.0.1:${hole.address().port}/`, command: quickDie } })
    const h = await open('proj-eta', { env }), k = await open('proj-kappa')
    const regFrom = daemonLog().length, regLog = () => daemonLog().slice(regFrom)
    assert.ok(!(await h.call('start')).isError)
    await until('the first restart timer waits', () => waits.test(regLog()), 8000)
    const [, setAt, groupR] = /^(\S+) \[\d+\] asr: backend group (\d+) ended; start it again/m.exec(regLog())
    const fireAt = Date.parse(setAt) + WAIT
    await sleep(fireAt - 1150 - Date.now())  // the register's answers() ends about 0.85 s after T
    const joinedK = k.call('start')
    const regStarts = () => [...regLog().matchAll(/^(\S+) \[\d+\] asr: started \(pid (\d+)\)$/gm)].map(m => ({ at: Date.parse(m[1]), pid: m[2] }))
    const skipped = `asr: no restart for backend group ${groupR}: it is no longer the watched backend`
    await until('the first timer resumes', () => regLog().includes(skipped) || regStarts().length > 2, 8000)
    assert.ok(!(await joinedK).isError)
    const [, byReg] = regStarts()
    assert.ok(byReg && byReg.at > fireAt && byReg.at < fireAt + 1500, `the register starts the backend inside the window of the race:\n${regLog()}`)
    assert.ok(regLog().includes(skipped) && regStarts().length === 2, `the first timer starts nothing:\n${regLog()}`)
    // With rule 15, the timer logs the skip after its 2 s answers(). A check when the timer fires logs it at T.
    // 50 ms: the rounding of the timers. Limit: the test sees only the time that the timer was set for, not when its
    // callback starts. If the callback starts more than about 2 s late, a check when the timer fires also passes this
    // assert. Restart.tla (Guard "fire") covers that case.
    const skippedAt = Date.parse(regLog().split('\n').find(l => l.endsWith(skipped)).split(' ')[0])
    assert.ok(skippedAt >= fireAt + 2000 - 50, `the timer checks after its answers(), not when it fires:\n${regLog()}`)
    await until('the timer of the register\'s object starts the backend again', () => regStarts().length === 3, 10000)
    config()
    assert.ok(!(await h.call('reload', { apply: true })).isError)
    for (const s of [h, k]) assert.ok(!(await s.call('stop')).isError)
    hole.close()
    await daemonGone('after the register race')
  })
})
