// A start when the port is not free: a different program holds it, the port is free a moment later, or a daemon in its exit
// holds it. Each test passes alone, and ends with no session running.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { GRACE, until, world } from '../harness.mjs'

const { DATA, port, URL_RE, status, open, sessionFiles, daemons, hello, daemonGone } = await world({ asr: ['0', 'stop-1500'] })
const [b, d] = [await open('proj-beta'), await open('proj-delta')]

// No daemon runs, and a different program holds the port: its URL would reach that program.
test('start fails when a different program holds the port', async () => {
  const other = net.createServer(s => s.destroy())
  await new Promise(resolve => other.listen(port, '127.0.0.1', resolve))
  other.unref()  // a start that rejects must not keep the process of this file alive
  const taken = await b.call('start')
  other.close()
  assert.equal(taken.isError, true, 'start fails when a different program holds the port')
  assert.match(taken.content[0].text, new RegExp(`port ${port} .*in use by another program`), 'the error names the port')
  assert.doesNotMatch(taken.content[0].text, /not wingman/, 'the holder can be wingman from another install')
  assert.deepEqual(sessionFiles(), [], 'a failed start leaves no files')
  assert.deepEqual(daemons(), [], 'no daemon stays')
})

// The port comes free a moment later, as when a daemon is in its exit: start binds it on a later try.
test('start tries the port again before it fails', async () => {
  await daemonGone('before the port is taken')
  const brief = net.createServer(s => s.destroy())
  await new Promise(resolve => brief.listen(port, '127.0.0.1', resolve))
  setTimeout(() => brief.close(), 200)
  const late = await b.call('start')
  assert.ok(!late.isError, late.content[0].text)
  assert.equal(await status(URL_RE.exec(late.content[0].text)[0]), 200, 'the page works after the later try')
  assert.ok(!(await b.call('stop')).isError)
})

// A daemon in its exit has closed daemon.sock and still stops its backends, so it holds the port.
// A session that starts now must get the next daemon, and the old daemon must not remove the socket of the next one.
// A connect would restart the grace, so watch the socket file: the exit removes it first.
test('a session that starts while a daemon exits gets the next daemon; its socket stays', async () => {
  assert.ok(!(await b.call('start')).isError)
  assert.ok(!(await b.call('stop')).isError)
  await until('the daemon starts its exit', () => daemons().length === 1 && !fs.existsSync(path.join(DATA, 'daemon.sock')), GRACE + 3000)
  const [exiting] = daemons()
  const next = await b.call('start')
  assert.ok(!next.isError, next.content[0].text)
  await until('the old daemon ends its exit', () => !daemons().includes(exiting))
  assert.equal(daemons().length, 1, 'one daemon')
  assert.ok(await hello(), 'the next daemon still answers on daemon.sock')
  const sd = await d.call('start')
  assert.ok(!sd.isError, sd.content[0].text)
  assert.equal((await hello()).sessions, 2, 'a further session registers with the next daemon')
  assert.ok(!(await d.call('stop')).isError)
  assert.ok(!(await b.call('stop')).isError)
})
