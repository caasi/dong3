// The speech of a reply, for both TTS contracts: tts.api "openai", where the session talks to the speech server itself, and
// the /say contract. A reply is spoken only while a page of the session is open (#145).
// Each test starts session D, and ends with its stop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { sleep, until, listening, world } from '../harness.mjs'

const {
  CA, port, base, URL_RE, cfg, config, request, sse, open, ttsLog, daemons, hello, daemonGone,
} = await world()

const speechReqs = []
const speechServer = http.createServer((req, res) => {
  if (req.url === '/v1/audio/voices') { res.end(JSON.stringify({ voices: ['default'], uploaded_voices: [{ name: 'up1' }] })); return }
  if (req.method !== 'POST') { res.writeHead(404).end(); return }  // the daemon checks the URL of the TTS backend with a GET (#176)
  let raw = ''
  req.on('data', c => raw += c).on('end', () => {
    const rec = { path: req.url, body: JSON.parse(raw), closed: false }
    speechReqs.push(rec)
    res.writeHead(200)
    if (rec.body.input === 'slow') { const i = setInterval(() => res.write(Buffer.alloc(200, 1)), 50); res.on('close', () => { clearInterval(i); rec.closed = true }); return }
    res.end(Buffer.from([1, 2, 3, 4]))
  })
})
await new Promise(resolve => speechServer.listen(0, '127.0.0.1', resolve))
speechServer.unref()  // the test process can end while it listens
const speechUrl = `http://127.0.0.1:${speechServer.address().port}`
const openai = { api: 'openai', url: speechUrl, rate: 22050, request: { voice: 'v' } }
const d = await open('proj-delta')
const saidBy = async id => (await ttsLog()).said.filter(x => x.s === id).map(x => x.text)
// The daemon ends, and the session registers with the next one, which reads config.json again. The event stream of the page
// broke with the daemon, so the page connects again: gives its new event stream.
const relinked = async (what, id, tok) => {
  const [pid] = daemons()
  process.kill(pid, 'SIGKILL')
  await until(`the killed daemon is gone (${what})`, () => !daemons().includes(pid))
  await until(`the session registers again (${what})`, async () => listening(port) && (await hello())?.sessions === 1)
  const ev = sse(`${base}/${id}/events?t=${tok}`)
  await until(`the event stream of the page opens again (${what})`, () => ev.text.includes(': open'))
  return ev
}

// tts.api "openai": the session talks to the speech server itself. The speech of a reply goes to POST /v1/audio/speech,
// the page gets its PCM with the rate in a header, and a barge-in closes the open request.
test('tts.api "openai": the speech goes to the server, the page gets the rate, a barge-in closes the request', async () => {
  config({ tts: { api: 'nope', url: speechUrl } })
  const nope = await d.call('start')
  assert.equal(nope.isError, true, 'start refuses an unknown tts.api')
  assert.match(nope.content[0].text, /tts\.api/, 'the error names tts.api')
  config({ tts: openai })
  const [, idO, tokO] = URL_RE.exec((await d.call('start')).content[0].text)
  const capsO = (await d.call('reload')).content[0].text
  assert.match(capsO, /^TTS voices on the server: up1\. Built-in names: default\.$/m, capsO)
  assert.match(capsO, /^TTS languages: not given/m, capsO)
  config()
  // No page is open yet: no request goes to the speech server (#145).
  const unheardO = await d.call('reply', { text: 'x', speech: 'nobody' })
  assert.match(unheardO.content[0].text, /^sent\nTTS: no page listens/, 'the reply result says that the speech was not made')
  await sleep(500)  // proves that no request comes
  assert.equal(speechReqs.length, 0, 'with no page, the speech does not go to the speech server')
  const evO = sse(`${base}/${idO}/events?t=${tokO}`)
  await until('the event stream of the page opens', () => evO.text.includes(': open'))
  const auO = { headers: null, bytes: [] }
  auO.req = https.get(`${base}/${idO}/audio?t=${tokO}`, { ca: CA }, res => { auO.headers = res.headers; res.on('data', c => auO.bytes.push(...c)) })
  auO.req.on('error', () => {})
  await until('the audio stream of the page opens', () => auO.headers)
  assert.equal(auO.headers['x-wingman-rate'], '22050', 'the page gets the rate of the speech server')
  assert.ok(!(await d.call('reply', { text: 'x', speech: 'hello' })).isError)
  await until('the speech reaches the page', () => auO.bytes.join(',').includes('1,2,3,4'))
  assert.deepEqual(speechReqs.map(r => [r.path, r.body.input, r.body.voice, r.body.response_format]), [['/v1/audio/speech', 'hello', 'v', 'pcm']])
  assert.ok(!(await d.call('reply', { text: 'x', speech: 'slow' })).isError)
  await until('the slow speech starts', () => speechReqs.length === 2)
  // A reload that does not change tts keeps the speech client: the speech goes on.
  config({ language: 'Japanese', tts: openai })
  assert.ok(!(await d.call('reload', { apply: true })).isError)
  config()
  await sleep(500)  // proves that the speech does not end
  assert.equal(speechReqs[1].closed, false, 'a reload of the language does not end the speech')
  assert.equal((await request(`${base}/${idO}/stop?t=${tokO}`, { method: 'POST' })).status, 204)
  await until('the barge-in closes the open request', () => speechReqs[1].closed, 3000)
  auO.req.destroy()
  evO.req.destroy()
  assert.ok(!(await d.call('stop')).isError)
  await daemonGone('after tts.api openai')
})

// The daemon starts again and reads config.json again: tts.api is gone then. The session follows the config of
// the new daemon, so its page gets the stream of the /say contract, and a reply no longer reaches the speech server.
test('a daemon restart with a changed config changes the TTS contract of the session', async () => {
  config({ tts: openai })
  const [, idO, tokO] = URL_RE.exec((await d.call('start')).content[0].text)
  config()
  const asked = speechReqs.length
  const evS = await relinked('without tts.api', idO, tokO)
  const auS = https.get(`${base}/${idO}/audio?t=${tokO}`, { ca: CA }).on('error', () => {})
  await until('after the daemon restart, the audio stream of the page comes from the /say server', async () => (await ttsLog()).audio.includes(idO))
  assert.equal((await d.call('reply', { text: 'x', speech: 'after' })).content[0].text, 'sent')
  await until('with a page, the speech goes to the /say server', async () => (await saidBy(idO)).length)
  assert.deepEqual(await saidBy(idO), ['after'])
  assert.equal(speechReqs.length, asked, 'after the daemon restart, a reply does not go to the speech server')
  auS.destroy(); evS.req.destroy()
  assert.ok(!(await d.call('stop')).isError)
})

test('a /say request that fails gives an error line on the page, and later speech still goes out', async () => {
  const [, idO, tokO] = URL_RE.exec((await d.call('start')).content[0].text), saidO = () => saidBy(idO)
  const evS = sse(`${base}/${idO}/events?t=${tokO}`)
  await until('the event stream of the page opens', () => evS.text.includes(': open'))
  // A /say answer that is not 2xx (#184): the page gets an error line, and later speech still goes out.
  assert.equal((await d.call('reply', { text: 'x', speech: 'SAY-500' })).content[0].text, 'sent')
  await until('the page gets an error line for the failed /say', () => evS.data().some(e => e.kind === 'error' && e.text === 'TTS: /say answered 500'))
  // The body of that answer does not end: the status is the whole answer, so the session closes the connection.
  await until('the session closes the /say connection', async () => (await ttsLog()).cut === 1, 4000)
  // Speech that is not text is refused, and the server lives: req.end() throws for it, and an unhandled rejection ends Node.
  const notText = await d.call('reply', { text: 'x', speech: 42 })
  assert.equal(notText.isError, true, 'a number as speech is refused')
  assert.match(notText.content[0].text, /speech is not text/)
  assert.equal((await d.call('reply', { text: 'x', speech: 'still here' })).content[0].text, 'sent')
  await until('the speech after a refused reply goes to the /say server', async () => (await saidO()).includes('still here'))
  // A URL that http.request refuses: start and a reload refuse it, but a daemon that starts again gives it to the
  // session with no check. The request throws, the page gets an error line, and the server lives.
  config({ tts: { ...cfg.tts, url: 'https://127.0.0.1:1' } })
  const evT = await relinked('an https URL', idO, tokO)
  assert.equal((await d.call('reply', { text: 'x', speech: 'thrown' })).content[0].text, 'sent')
  await until('the page gets an error line for the request that throws', () => evT.data().some(e => e.kind === 'error' && /^TTS: Protocol "https:" not supported/.test(e.text)))
  config()
  const evU = await relinked('the /say URL again', idO, tokO)
  assert.equal((await d.call('reply', { text: 'x', speech: 'after the throw' })).content[0].text, 'sent')
  await until('the speech after a request that throws goes to the /say server', async () => (await saidO()).includes('after the throw'))
  for (const ev of [evS, evT, evU]) ev.req.destroy()
  assert.ok(!(await d.call('stop')).isError)
})

test('with no page, the speech does not go to the /say server', async () => {
  const [, idO, tokO] = URL_RE.exec((await d.call('start')).content[0].text), saidO = () => saidBy(idO)
  const evS = sse(`${base}/${idO}/events?t=${tokO}`)
  await until('the event stream of the page opens', () => evS.text.includes(': open'))
  // The last page closes: the session counts it no more, and the speech does not go to TTS (#145).
  evS.req.destroy()
  await until('the session sees the closed page', async () => /^sent\nTTS: no page listens/.test((await d.call('reply', { text: 'x', speech: 'gone' })).content[0].text))
  // A reply of that wait can come before the session sees the close: it goes to the /say server, so it does not count.
  const others = async () => (await saidO()).filter(t => t !== 'gone'), saidBefore = await others()
  assert.match((await d.call('reply', { text: 'x', speech: 'unheard' })).content[0].text, /^sent\nTTS: no page listens/)
  await sleep(500)  // proves that no request comes
  assert.deepEqual(await others(), saidBefore, 'with no page, the speech does not go to the /say server')
  assert.ok(!(await d.call('stop')).isError)
})
