// What a start does and what its result says (test-port.mjs has a start when the port is not free):
// - two start calls at the same time; a session with a newer daemon, which replaces an older running daemon;
// - a host that is not an address of this machine, a certificate that expires soon, a changed config.json, the name of the agent.
// Each test ends with no session running. A test that needs that no daemon runs waits for its exit first.
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { PLUGIN, WINGMAN_DAEMON, MARK, VERSION, sleep, until, listening, world } from '../harness.mjs'

const {
  tmp, DATA, asrPort, URL_RE, cfg, config, status, open, sessionFiles, sockets, daemons, asrs, hello, daemonGone,
} = await world({ asr: ['0', 'stop-1500'] })
const [b, c, d] = [await open('proj-beta'), await open('proj-gamma'), await open('proj-delta')]

// Two start calls at the same time: one session, and both calls get its URL.
test('two start calls at the same time make one session', async () => {
  const [s1, s2] = await Promise.all([b.call('start'), b.call('start')])
  assert.ok(!s1.isError, s1.content[0].text)
  assert.equal(s2.content[0].text, s1.content[0].text, 'the second call gets the result of the first')
  assert.equal(sockets().length, 1, 'one socket')
  assert.ok(!(await b.call('stop')).isError)
})

// The configured host is no longer an address of this machine (192.0.2.1 is for documentation only).
test('start explains a host that is not an address of this machine', async () => {
  await daemonGone('before a config change')  // the daemon reads config.json when it starts
  config({ host: '192.0.2.1' })
  const gone = await b.call('start')
  config()
  assert.equal(gone.isError, true, 'start fails when the host is not an address of this machine')
  assert.match(gone.content[0].text, /192\.0\.2\.1.*\/wingman:init/, 'the error names the host and points to /wingman:init')
  assert.deepEqual(sessionFiles(), [], 'a failed start leaves no files')
  assert.deepEqual(daemons(), [], 'no daemon stays')
})

// A server certificate that expires within 30 days: start says so and points to /wingman:init.
test('start reports a server certificate that expires soon, and a config change', async () => {
  await daemonGone('before a config change')
  const short = path.join(tmp, 'short')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=short',
    '-keyout', `${short}-key.pem`, '-out', `${short}.pem`], { stdio: 'ignore' })
  config({ tls: { ...cfg.tls, cert: `${short}.pem`, key: `${short}-key.pem` } })
  const expiring = await b.call('start')
  config()
  assert.ok(!expiring.isError, expiring.content[0].text)
  assert.match(expiring.content[0].text, /certificate expires .*\/wingman:init/, 'start reports a certificate that expires soon')
  // config.json changed back while this daemon runs: a session that starts now is told.
  const changed = await d.call('start')
  assert.match(changed.content[0].text, /changed after the wingman daemon started/, 'start reports a config change that the daemon does not use yet')
  assert.ok(!(await d.call('stop')).isError)
  assert.ok(!(await b.call('stop')).isError)
  await daemonGone('after the short certificate')
})

// config.json `self`: how the session refers to itself. The session reads it at each start.
test('start gives how the session refers to itself', async () => {
  for (const [self, want] of [['model', 'your model name (for example Opus or Sonnet)'], ['Wingman', 'Wingman']]) {
    config({ self })
    const r = await d.call('start')
    config()
    assert.ok(r.content[0].text.split('\n').includes(`Refer to yourself as: ${want}.`), `self ${self}: ${r.content[0].text}`)
    assert.ok(!(await d.call('stop')).isError)
  }
})

// A session from a newer plugin brings a newer daemon: the running daemon exits, the newer copy starts,
// and the session that runs registers again with it.
test('a session with a newer daemon replaces the older daemon; the older session registers again', async () => {
  const sc = await c.call('start')
  assert.ok(!sc.isError, sc.content[0].text)
  const urlC = URL_RE.exec(sc.content[0].text)[0]
  const V2 = path.join(tmp, 'plugin-v2')
  fs.mkdirSync(path.join(V2, 'server'), { recursive: true })
  fs.symlinkSync(path.join(PLUGIN, 'node_modules'), path.join(V2, 'node_modules'))
  for (const f of ['voice.mjs', 'speech.mjs', 'page.html']) fs.copyFileSync(path.join(PLUGIN, 'server', f), path.join(V2, 'server', f))
  fs.writeFileSync(path.join(V2, 'server/daemon.mjs'),
    fs.readFileSync(path.join(PLUGIN, 'server/daemon.mjs'), 'utf8').replace(MARK, `const DAEMON_VERSION = ${VERSION + 1}`))
  const f = await open('proj-phi', { server: path.join(V2, 'server/voice.mjs') })
  const [old] = daemons()
  const sf = await f.call('start')
  assert.ok(!sf.isError, sf.content[0].text)
  assert.equal((await hello()).version, VERSION + 1, 'the newer daemon runs')
  assert.match(execFileSync(process.execPath, [WINGMAN_DAEMON, 'status', DATA]).toString(), new RegExp(`running, pid \\d+, version ${VERSION + 1}`), 'wingman-daemon status')
  await until('C registers again with the newer daemon', async () => (await hello()).sessions === 2)
  assert.equal(await status(urlC), 200, 'the URL of the older session works with the newer daemon')
  assert.equal(await status(URL_RE.exec(sf.content[0].text)[0]), 200, 'the URL of the newer session works')
  assert.ok(!daemons().includes(old), 'the older daemon exited')
  const [newer] = daemons()
  await sleep(1500)  // proves that no other daemon replaces it
  assert.deepEqual(daemons(), [newer], 'one daemon, and it stays: an older session starts the newest copy too')
  await until('the ASR backend runs again', async () => asrs().length === 1 && await listening(asrPort))
  assert.ok(!(await f.call('stop')).isError)
  assert.ok(!(await c.call('stop')).isError)
})
