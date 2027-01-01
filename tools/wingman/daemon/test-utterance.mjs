// An utterance and a reply stay in their session, and what the server does with an utterance:
// - the WAV goes to the ASR backend, its text to the channel, to the page and to timing.jsonl;
// - the speaker check: the WAV and the ASR text go to it, a dropped utterance stays out of the session,
//   a failed check lets the utterance through, push-to-talk is marked;
// - the state of LOCK goes with each message.
// The first two tests need an empty log: they compare the complete records of the TTS server, of the channels and of the
// speaker check. So they stay the first ones, in this order.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { sleep, until, listening, world } from '../harness.mjs'

const { asrPort, base, URL_RE, checked, request, sse, open, ttsLog, timingLines } = await world()

let a, b, idA, tokA, idB, tokB, evA, evB
before(async () => {
  a = await open('proj-alpha'); b = await open('proj-beta')
  ;[, idA, tokA] = URL_RE.exec((await a.call('start')).content[0].text)
  ;[, idB, tokB] = URL_RE.exec((await b.call('start')).content[0].text)
  evA = sse(`${base}/${idA}/events?t=${tokA}`); evB = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('both event streams open', () => evA.text.includes(': open') && evB.text.includes(': open'))
  await until('the ASR backend listens', () => listening(asrPort))
})
const say = (secs, more = '') => request(`${base}/${idB}/utt?t=${tokB}&end=0${more}`, { method: 'POST', body: Buffer.alloc(44 + 32000 * secs) })

test('a reply and its speech go to their own session', async () => {
  // A page is one that has its event stream open, not its audio stream: the audio stream of the /say contract breaks
  // while the TTS backend loads or starts again, and a reply of that time must still be spoken (#145).
  assert.equal((await a.call('reply', { text: 'only-for-A', speech: 'spoken-for-A' })).content[0].text, 'sent')
  await until('reply reaches A', () => evA.text.includes('only-for-A'))
  await sleep(500)  // proves that the reply does not reach B
  assert.ok(!evB.text.includes('only-for-A'), 'a reply must not reach the other session')
  assert.deepEqual((await ttsLog()).said, [{ s: idA, text: 'spoken-for-A' }], 'the speech goes to TTS with the session id, with no audio stream open')
})

test('the text of an utterance goes to its own session, and timing.jsonl has a line for it, also for a failed one', async () => {
  // One second of audio: a 44-byte WAV header, then 16 kHz of 16-bit samples.
  const utt = await request(`${base}/${idB}/utt?t=${tokB}&end=700`, { method: 'POST', body: Buffer.alloc(44 + 32000) })
  assert.equal(utt.status, 204)
  assert.equal(utt.headers['server-timing'], undefined, 'the timing goes only to timing.jsonl, not to the page')
  await until('the timing line is written', () => timingLines().length === 1)
  const timing = timingLines()
  assert.deepEqual(timing.map(t => [t.session, t.audio_s, t.end_ms, t.chars, t.error, ...['recv_ms', 'asr_ms', 'deliver_ms'].map(k => typeof t[k])]),
    [[idB, 1, 700, 5, undefined, 'number', 'number', 'number']], 'one timing line for the utterance, with the length of the audio and of the text')
  await until('the ASR text reaches B', () => evB.text.includes('"kind":"user","text":"hello"'))
  // A failed utterance is timed and logged too: the slow and failed ones are part of the wait.
  const failed = await request(`${base}/${idB}/utt?t=${tokB}`, { method: 'POST', body: 'FAIL' })
  assert.equal(failed.status, 502)
  // The page shows this line and adds none of its own for a 502: it is the only sign of the failure.
  await until('the error line of the failure reaches B', () => evB.text.includes('"kind":"error","text":"ASR: HTTP 500"'))
  await until('the timing line of the failure is written', () => timingLines().length === 2)
  const fail = timingLines()[1]
  assert.deepEqual([fail.chars, fail.error, typeof fail.asr_ms, 'deliver_ms' in fail, 'end_ms' in fail], [0, 'HTTP 500', 'number', false, false], 'the failure line names the error; a request without end has no end_ms')
  assert.ok(!evA.text.includes('hello'), 'the utterance of B must not reach A')
  assert.equal((await request(`${base}/${idA}/msg?t=${tokA}`, { method: 'POST', body: 'typed for A' })).status, 204)
  await until('the channel messages reach their sessions', () => a.channel.length && b.channel.length)
  assert.deepEqual(b.channel, [{ content: 'hello', meta: { via: 'voice', lock: 'off' } }], 'the ASR text goes into session B only')
  assert.deepEqual(a.channel, [{ content: 'typed for A', meta: { via: 'text', lock: 'off' } }], 'the /msg text goes into session A only')
  assert.deepEqual(checked, [{ text: 'hello', ptt: null, bytes: 44 + 32000, header: '1' }], 'the speaker backend gets the WAV, the ASR text and the header; a failed ASR is not checked')
  assert.deepEqual([timing[0].speaker, timing[0].score, timing[0].accept, typeof timing[0].speaker_ms], ['checking', 0.8, true, 'number'], 'the timing line has the check')
})

test('the speaker check: a dropped utterance stays out of the session, a failed check lets it through', async () => {
  const n = b.channel.length, lines = timingLines().length
  assert.equal((await say(1, '&ptt=1&dev=0123456789ab&mic=Headset%20(BT)')).status, 204)
  await until('the push-to-talk utterance reaches B', () => b.channel.length === n + 1)
  assert.deepEqual(b.channel[n], { content: 'hello', meta: { via: 'voice', lock: 'off', ptt: 'true' } }, 'push-to-talk is marked for the session')
  assert.equal(checked.at(-1).ptt, '1', 'and for the speaker backend')
  const dropped = await say(0.5)
  assert.deepEqual([dropped.status, dropped.body], [200, 'dropped'], 'the page learns of a drop, to play its own sound')
  await until('the dropped utterance is shown', () => evB.text.includes('"kind":"drop","score":0.12,"text":"hello"'))
  assert.equal((await say(0.25)).status, 204)
  await until('the failed check is shown', () => evB.text.includes('Speaker check: HTTP 500. The utterance was not checked.'))
  await until('the unchecked utterance reaches B', () => b.channel.length === n + 2)
  await sleep(300)  // proves that the dropped utterance does not come late
  assert.equal(b.channel.length, n + 2, 'the dropped utterance does not reach the session')
  await until('the timing lines of the checks are written', () => timingLines().length === lines + 3)
  const checks = timingLines().slice(lines)
  assert.deepEqual(checks.map(t => [t.accept, t.score, t.chars]), [[true, 0.8, 5], [false, 0.12, 5], [undefined, undefined, 5]], 'a dropped utterance is logged with its score; a failed check without one')
  // A malformed answer and a stuck backend fail open, as a failed status does.
  assert.equal((await say(0.125)).status, 204)
  await until('the malformed answer is shown', () => evB.text.includes('Speaker check: no accept in the answer.'))
  await until('the unchecked utterance reaches B', () => b.channel.length === n + 3)
  const t0 = Date.now()
  assert.equal((await say(0.0625)).status, 204)
  assert.ok(Date.now() - t0 < 5000, 'a stuck check ends after its timeout')
  await until('the timeout is shown', () => evB.text.includes('Speaker check: no answer in 2 s.'))
  assert.equal(b.channel.length, n + 4, 'the utterance of a stuck check reaches the session')
  await until('each utterance of this test has its timing line', () => timingLines().length === lines + 5)
  assert.deepEqual([checks[0].dev, checks[0].mic, 'dev' in checks[1]], ['0123456789ab', 'Headset (BT)', false], 'the device id and the name of the microphone go to timing.jsonl when the page sends them')
})

// The switch for a guest: with check=0 the backend is not asked, so nothing is dropped and nothing is learned.
test('an utterance with check=0 is not checked', async () => {
  const n = b.channel.length, lines = timingLines().length
  const asked = checked.length
  assert.equal((await say(0.5, '&check=0&ptt=1')).status, 204, 'an utterance that the check would drop passes')
  await until('the unchecked utterance reaches B', () => b.channel.length === n + 1)
  assert.equal(checked.length, asked, 'the speaker backend is not asked, so it learns nothing')
  assert.deepEqual(b.channel[n].meta, { via: 'voice', lock: 'off', ptt: 'true', speaker: 'off' }, 'the session learns that a guest can be speaking')
  await until('its timing line is written', () => timingLines().length === lines + 1)
  assert.equal(timingLines().at(-1).speaker, 'off', 'timing.jsonl records that the check was off')
})

// LOCK (#170): each message says whether the page that sent it is in the mode, and a change of the mode is a notice.
// The server keeps no state for it: the query of the utterance and the notice carry it.
test('LOCK: each message gives the state of the page that sent it, and a change is a notice', async () => {
  const n = b.channel.length, lines = timingLines().length
  assert.equal((await say(1, '&lock=1')).status, 204)
  await until('the utterance of a locked page reaches B', () => b.channel.length === n + 1)
  assert.deepEqual(b.channel[n].meta, { via: 'voice', lock: 'on' }, 'the session learns that the user cannot see the page')
  for (const on of ['1', '0']) assert.equal((await request(`${base}/${idB}/lock?t=${tokB}&on=${on}`, { method: 'POST' })).status, 204)
  await until('the two notices reach B', () => b.channel.length === n + 3)
  assert.deepEqual(b.channel.slice(n + 1).map(m => m.meta), [{ via: 'page', lock: 'on' }, { via: 'page', lock: 'off' }], 'a change of the mode is a notice from the page')
  assert.ok(/cannot see the page/.test(b.channel[n + 1].content) && /can see the page/.test(b.channel[n + 2].content), 'the notice says what the state means')
  assert.equal((await request(`${base}/${idB}/lock?t=${tokB}&on=yes`, { method: 'POST' })).status, 400, 'a state that is not 1 or 0 is refused')
  assert.equal(b.channel.length, n + 3, 'and gives no notice')
  assert.equal((await say(1)).status, 204)
  await until('the next utterance reaches B', () => b.channel.length === n + 4)
  assert.equal(b.channel[n + 3].meta.lock, 'off', 'the server keeps no state: the message after a notice gives the state of its own page')
  await until('the two utterances have their timing lines, and a notice has none', () => timingLines().length === lines + 2)
  // The events of this session are in order, so the line of a notice would be there before the ping below comes back.
  assert.equal((await request(`${base}/${idB}/msg?t=${tokB}`, { method: 'POST', body: 'after the notices' })).status, 204)
  await until('the next line reaches the page', () => evB.text.includes('after the notices'))
  assert.ok(!evB.text.includes('LOCK is'), 'a notice is not a message of the user: the page shows no line for it')
})

test('an utterance with no words stays out of the session, and the page learns of it (#258)', async () => {
  const n = b.channel.length, lines = timingLines().length, users = evB.text.split('"kind":"user"').length
  const empty = await request(`${base}/${idB}/utt?t=${tokB}&end=0`, { method: 'POST', body: 'EMPTY' })
  assert.deepEqual([empty.status, empty.body], [200, 'empty'], 'not the 204 of a delivered utterance: the page plays no ACK')
  await until('the empty utterance has its timing line', () => timingLines().length === lines + 1)
  const line = timingLines().at(-1)
  assert.deepEqual([line.chars, line.error, 'speaker' in line], [0, undefined, false], 'no text, no error, and no speaker check')
  assert.equal((await say(1)).status, 204)
  await until('the next utterance reaches B', () => b.channel.length === n + 1)
  assert.equal(b.channel[n].content, 'hello', 'the empty utterance sent no channel message')
  await until('the next utterance reaches the page', () => evB.text.split('"kind":"user"').length > users)
  assert.equal(evB.text.split('"kind":"user"').length, users + 1, 'and the page got no line for the empty one')
})
