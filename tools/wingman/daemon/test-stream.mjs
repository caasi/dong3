// Streaming ASR (#169): pieces of raw PCM, one request at a time; partial text only to the page; the final text from /finish.
// Each test passes alone, and compares only the records of its own streams.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { until, listening, world } from '../harness.mjs'

const { asrPort, base, URL_RE, checked, request, sse, open, timingLines } = await world()

let b, idB, tokB, evB
before(async () => {
  b = await open('proj-beta', { env: { WINGMAN_STREAM_IDLE_MS: '2000' } })
  ;[, idB, tokB] = URL_RE.exec((await b.call('start')).content[0].text)
  evB = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('the event stream opens', () => evB.text.includes(': open'))
  await until('the ASR backend listens', () => listening(asrPort))
})
const asrCalls = async id => (await (await fetch(`http://127.0.0.1:${asrPort}/calls`)).json()).filter(c => c[1] === `${idB}-${id}`).map(c => c.slice(0, 1).concat(c[2]))
const piece = (id, seq, bytes, more = '') => request(`${base}/${idB}/piece?t=${tokB}&id=${id}&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(bytes) })
const events = () => evB.text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))

test('a stream gives partial text to the page and the final text of /finish to the session', async () => {
  assert.equal((await request(`${base}/${idB}/utt?t=${tokB}`, { method: 'POST', body: Buffer.alloc(44 + 32000) })).status, 204)
  await until('the whole utterance is logged and reaches B', () => timingLines().length && b.channel.length)
  const lines = timingLines().length
  const ok = 'aaaa0000aaaa0000'
  for (const seq of [0, 1, 2]) assert.equal((await piece(ok, seq, 9600)).status, 204, `piece ${seq} is taken`)
  const before = b.channel.length, asked2 = checked.length
  assert.equal((await piece(ok, 3, 1000, '&last=1&end=700')).status, 204, 'the last piece answers as /utt does')
  await until('the streamed text reaches B', () => b.channel.length === before + 1)
  assert.deepEqual(b.channel.at(-1), { content: 'streamed', meta: { via: 'voice', lock: 'off' } }, 'the session gets the final text of /finish, trimmed')
  assert.deepEqual(await asrCalls(ok), [['stream', 9600], ['stream', 9600], ['stream', 9600], ['finish', 1000]], 'three pieces stream, the last one goes with /finish; no whole WAV')
  assert.deepEqual(events().filter(e => e.id === ok).map(e => [e.kind, e.text]), [['partial', 'part1'], ['partial', 'part2'], ['partial', 'part3'], ['partial-end', undefined]],
    'each piece gives partial text, and the end removes it')
  const finalAt = events().findIndex(e => e.kind === 'user' && e.text === 'streamed'), clearAt = events().findIndex(e => e.id === ok && e.kind === 'partial-end')
  assert.ok(finalAt >= 0 && finalAt < clearAt, 'the final text comes before the partial line goes: no gap on the page')
  assert.equal(checked[asked2]?.bytes, 44 + 3 * 9600 + 1000, 'the speaker check gets a WAV of all the pieces')
  await until('the stream timing line is written', () => timingLines().length === lines + 1)
  assert.deepEqual([timingLines().at(-1).stream, timingLines().at(-1).end_ms], [{ tag: 'streamed', pieces: 3 }, 700], 'timing.jsonl has the pieces of the stream')
  assert.deepEqual(timingLines()[lines - 1].stream, { tag: 'whole' }, 'an utterance of /utt is a whole WAV in timing.jsonl')
  const replay = sse(`${base}/${idB}/events?t=${tokB}`)
  await until('the replay arrives', () => replay.text.includes('"replay":true'))
  assert.ok(!/"kind":"partial(-end)?"/.test(replay.text), 'partial text and its end are not in the history')
  replay.req.destroy()
})

// A failed /stream, and a backend that lost a piece: the server sends the whole WAV of the pieces to the ASR.
test('a failed stream falls back to the whole WAV', async () => {
  const before = b.channel.length, lines = timingLines().length
  const failing = 'aaaa0000aaaaeeee', lost = 'aaaa0000aaaadddd'
  for (const id of [failing, lost]) {
    for (const seq of [0, 1]) assert.equal((await piece(id, seq, 9600)).status, 204, 'a failed backend step is not an error for the page')
    assert.equal((await piece(id, 2, 1000, '&last=1')).status, 204)
  }
  await until('both fallbacks reach B', () => b.channel.length === before + 2)
  assert.deepEqual(b.channel.slice(-2).map(m => m.content), ['hello', 'hello'], 'the fallback text comes from the whole WAV')
  assert.deepEqual(await asrCalls(failing), [['stream', 9600]], 'after a failed step, no more steps and no finish')
  assert.deepEqual(await asrCalls(lost), [['stream', 9600], ['stream', 9600], ['finish', 1000]], 'a short piece count is found at the finish')
  await until('the fallback timing lines are written', () => timingLines().length === lines + 2)
  assert.deepEqual(timingLines().slice(-2).map(t => [t.stream, t.audio_s]),
    [[{ tag: 'fallback', pieces: 0, why: 'stream: HTTP 500' }, 0.63], [{ tag: 'fallback', pieces: 2, why: 'the backend had 1 of 2 pieces' }, 0.63]],
    'timing.jsonl names the reason of each fallback')
})

test('a gap in the pieces is 409; a cancel reaches the backend', async () => {
  const before = b.channel.length
  assert.equal((await piece('bbbb0000bbbb0000', 1, 100)).status, 409, 'an unknown stream that does not start at 0')
  const gap = 'cccc0000cccc0000'
  assert.equal((await piece(gap, 0, 9600)).status, 204)
  assert.equal((await piece(gap, 2, 9600)).status, 409, 'a gap in the pieces')
  assert.equal((await piece(gap, 0, 0, '&cancel=1')).status, 204, 'a cancel')
  // The answer to a cancel does not wait for the backend. 1 s: after 2 s, the idle timer also sends a cancel.
  await until('the backend has the cancel', async () => (await asrCalls(gap)).length === 2, 1000)
  assert.deepEqual(await asrCalls(gap), [['stream', 9600], ['cancel', 0]], 'the cancel reaches the backend')
  assert.equal((await piece(gap, 1, 9600)).status, 409, 'a piece after the cancel')
  await until('the cancel removes the partial line', () => events().filter(e => e.id === gap).at(-1)?.kind === 'partial-end')
  assert.equal((await piece('NOT-AN-ID', 0, 100)).status, 404, 'a bad id')
  assert.equal(b.channel.length, before, 'a cancelled stream sends nothing to the session')
})

// LOCK (#170) on the streamed path: the state comes from the query of the last piece, as for /utt.
test('LOCK on the streamed path', async () => {
  const locked = 'aaaa0000aaaa7777', beforeLocked = b.channel.length
  for (const seq of [0, 1]) assert.equal((await piece(locked, seq, 9600)).status, 204)
  assert.equal((await piece(locked, 2, 1000, '&last=1&lock=1')).status, 204)
  await until('the streamed utterance of a locked page reaches B', () => b.channel.length === beforeLocked + 1)
  assert.deepEqual(b.channel.at(-1).meta, { via: 'voice', lock: 'on' }, 'a streamed utterance gives the state of its page too')
})

// The contract says 200 for /stream: another status, also a 2xx, is a failed step.
test('a /stream answer that is not 200 falls back to the whole WAV', async () => {
  const noText = 'aaaa0000aaaaffff'
  for (const seq of [0, 1]) assert.equal((await piece(noText, seq, 9600)).status, 204)
  assert.equal((await piece(noText, 2, 1000, '&last=1')).status, 204)
  await until('the fallback of the 204 stream is written', () => timingLines().at(-1)?.stream?.why === 'stream: HTTP 204')
  assert.deepEqual(await asrCalls(noText), [['stream', 9600]], 'a 204 of /stream is a failed step: no more steps and no finish')
})

// An empty guess of the backend reaches the page as empty text: only partial-end removes the line.
test('an empty guess reaches the page as empty text', async () => {
  const blank = 'aaaa0000aaaacccc'
  for (const seq of [0, 1]) assert.equal((await piece(blank, seq, 9600)).status, 204)
  assert.equal((await piece(blank, 2, 0, '&cancel=1')).status, 204)
  await until('the cancel of the blank stream reaches the page', () => events().some(e => e.id === blank && e.kind === 'partial-end'))
  assert.deepEqual(events().filter(e => e.id === blank).map(e => [e.kind, e.text]), [['partial', 'part1'], ['partial', ''], ['partial-end', undefined]],
    'an empty guess is sent as empty text')
})

// The final text of a stream can have no words (#258): the answer of the last piece says so, as /utt does.
test('a stream with no words in its final text stays out of the session, and the page learns of it', async () => {
  const silent = 'aaaa0000aaaa9999', before = b.channel.length, lines = timingLines().length
  for (const seq of [0, 1]) assert.equal((await piece(silent, seq, 9600)).status, 204)
  const last = await piece(silent, 2, 1000, '&last=1')
  assert.deepEqual([last.status, last.body], [200, 'empty'], 'not the 204 of a delivered utterance: the page plays no ACK')
  await until('the partial line of the silent stream goes', () => events().some(e => e.id === silent && e.kind === 'partial-end'))
  await until('the silent stream has its timing line', () => timingLines().length === lines + 1)
  assert.deepEqual([timingLines().at(-1).stream, timingLines().at(-1).chars], [{ tag: 'streamed', pieces: 2 }, 0], 'the stream ran to /finish: no fallback to the whole WAV')
  assert.equal(b.channel.length, before, 'no channel message')
})

// A stream whose page went away: its own timer drops it, with no other request (WINGMAN_STREAM_IDLE_MS is 2 s here).
test('an idle stream is dropped by its own timer', async () => {
  const idle = 'aaaa0000aaaa1111'
  assert.equal((await piece(idle, 0, 9600)).status, 204)
  await until('an idle stream is dropped with no other request', () => events().some(e => e.id === idle && e.kind === 'partial-end'), 5000)
  await until('the backend has the cancel', async () => (await asrCalls(idle)).length === 2)
  assert.deepEqual(await asrCalls(idle), [['stream', 9600], ['cancel', 0]], 'the drop of an idle stream reaches the backend')
  assert.equal((await piece(idle, 1, 9600)).status, 409, 'a piece after the drop')
})
