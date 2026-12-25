// A reload that meets a restart of the daemon: the daemon starts again during the reload, or a change of the port makes the
// reload restart it. Sessions B and D run during all the tests; the last test moves the port and stops both.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { sleep, until, listening, freePort, world } from '../harness.mjs'

const {
  asrPort, URL_RE, config, status, open, daemons, asrs, hello, registered, daemonGone,
} = await world()
const [b, d] = [await open('proj-beta'), await open('proj-delta')]
let idL, tokL
before(async () => {
  ;[, idL, tokL] = URL_RE.exec((await d.call('start')).content[0].text)
  assert.ok(!(await b.call('start')).isError)
  await until('the ASR backend runs', async () => asrs().length === 1 && await listening(asrPort))
})

// A reload while the daemon starts again: an answer at once, not after the timeout.
test('a reload while the daemon starts again answers at once', async () => {
  const [dK] = daemons()
  process.kill(dK, 'SIGKILL')
  const tK = Date.now(), during = await d.call('reload')
  assert.ok(Date.now() - tK < 10000, `a reload during a daemon restart took ${Date.now() - tK} ms`)
  if (during.isError) assert.match(during.content[0].text, /starting again\. Try the reload again/)
  await until('the sessions register again', async () => daemons().length === 1 && (await hello())?.sessions === 2)
  await registered(b, d)
})

// A full restart whose next daemon does not come back: the result says so, not a URL that does not work.
test('a full restart that does not come back says so', async () => {
  const g = await open('proj-gamma2', { env: { WINGMAN_RELINK_MS: '2000' } })
  assert.ok(!(await g.call('start')).isError)
  const blocker = net.createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => blocker.on('listening', resolve))
  blocker.unref()  // a test that fails before the close must end too
  config({ port: blocker.address().port })
  // Session g runs it, and stops while a second reload waits in its queue: the queued call fails cleanly,
  // and the server of g keeps running.
  const stuckP = g.call('reload', { apply: true })
  await sleep(300)  // the first reload runs, so the next one waits in the queue
  const queuedP = Promise.race([g.call('reload'), new Promise(done => setTimeout(done, 10000, null).unref())])
  await sleep(300)  // the second reload is in the queue
  assert.ok(!(await g.call('stop')).isError)
  const [stuck, queued] = await Promise.all([stuckP, queuedP])
  assert.ok(queued, 'the queued reload after a stop answers')
  assert.equal(queued.isError, true)
  assert.match(queued.content[0].text, /wingman is not running/, queued.content[0].text)
  await sleep(500)  // proves that the server of g does not end
  assert.equal(g.child.exitCode, null, 'the server of g still runs')
  assert.ok(!stuck.isError, stuck.content[0].text)
  assert.match(stuck.content[0].text, /^Full restart: the daemon did not come back within 2 seconds\./m, stuck.content[0].text)
  assert.doesNotMatch(stuck.content[0].text, /The URL of this page is/)
  config()
  await until('the sessions register again on the port of the config', async () => daemons().length === 1 && (await hello())?.sessions === 2, 20000)
  await registered(d)
  // The port stays held until the sessions are back: a daemon that read the config with the held port could bind it
  // after a close, and its exit would remove the control socket of the daemon on the port of the config.
  blocker.close()
})

// host, port or tls: a full restart. The id and the token stay; the URL changes to the new port.
test('a reload of the port restarts the daemon; the session keeps its id and token on the new URL', async () => {
  const port2 = await freePort()
  config({ port: port2 })
  const full = (await d.call('reload')).content[0].text
  assert.match(full, /^Full restart:/m, full)
  const moved = await d.call('reload', { apply: true })
  assert.ok(!moved.isError, moved.content[0].text)
  assert.ok(moved.content[0].text.includes(`https://127.0.0.1:${port2}/${idL}/?t=${tokL}`), moved.content[0].text)
  assert.equal(await status(`https://127.0.0.1:${port2}/${idL}/?t=${tokL}`), 200, 'the page answers on the new port')
  config()
  for (const s of [b, d]) assert.ok(!(await s.call('stop')).isError)
  await daemonGone('after the reloads')
})
