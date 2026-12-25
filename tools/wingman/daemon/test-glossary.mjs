// The glossary: the terms of the config, of the session and of the start call go in X-Wingman-Glossary on each ASR request.
// The tool changes the next request, and a reload keeps the edits.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { until, listening, world } from '../harness.mjs'

const { asrPort, base, URL_RE, cfg, config, request, open } = await world()
const [d, gl] = [await open('proj-delta'), await open('proj-glossary')]
before(async () => {
  assert.ok(!(await d.call('start')).isError)
  await until('the ASR backend listens', () => listening(asrPort))
})
const glossOn = (list, more = {}) => config({ asr: { ...cfg.asr, ...(list && { glossary: list }), ...more } })

test('the glossary goes on each ASR request; the tool changes the next request; a reload keeps the edits; no header when it is empty', async () => {
  const glossaries = async () => (await (await fetch(`http://127.0.0.1:${asrPort}/glossaries`)).json())
  const lastHeader = async () => { const g = await glossaries(); return g.at(-1) }
  const decode = h => JSON.parse(decodeURIComponent(h))
  const [, idG, tokG] = URL_RE.exec((await gl.call('start', { terms: [' wingman ', '/wingman:start', '', '   ', 'wingman', 7] })).content[0].text)
  const whole = async () => assert.equal((await request(`${base}/${idG}/utt?t=${tokG}`, { method: 'POST', body: 'RIFF' })).status, 204)
  await whole()
  assert.deepEqual(await lastHeader(), ['/', encodeURIComponent(JSON.stringify(['wingman', '/wingman:start']))], 'start terms: trimmed, no empty, no duplicate')
  assert.match((await lastHeader())[1], /^[\x21-\x7e]+$/, 'the header value is ASCII')
  const gloss = (await gl.call('glossary')).content[0].text
  assert.match(gloss, /^Glossary in use \(2\): wingman, \/wingman:start$/, 'no argument: the list in use')
  glossOn(['quiver', '台北鼓動', 'wingman'])
  assert.ok(!(await gl.call('reload', { apply: true })).isError)
  await whole()
  assert.deepEqual(decode((await lastHeader())[1]), ['quiver', '台北鼓動', 'wingman', '/wingman:start'], 'config terms first, then start terms; a term once')
  assert.ok(!(await gl.call('glossary', { add: ['WinMan', ' Breeze '], remove: ['quiver'] })).isError)
  await whole()
  assert.deepEqual(decode((await lastHeader())[1]), ['台北鼓動', 'wingman', 'WinMan', 'Breeze', '/wingman:start'], 'the edits: session terms after config terms, before start terms')
  const pieceG = (seq, more = '') => request(`${base}/${idG}/piece?t=${tokG}&id=aaaa0000aaaa0000&seq=${seq}${more}`, { method: 'POST', body: Buffer.alloc(9600) })
  glossOn(['台北鼓動', ' wingman ', 'Qwen'], { stream: {} })
  assert.ok(!(await gl.call('reload', { apply: true })).isError)
  assert.equal((await pieceG(0)).status, 204)
  assert.equal((await pieceG(1, '&last=1')).status, 204)
  const sent = (await glossaries()).filter(([path]) => path === '/stream' || path === '/finish')
  assert.deepEqual(sent.map(g => g[0]), ['/stream', '/finish'], 'the stream steps are in the record')
  assert.ok(sent.every(g => g[1] !== null && decode(g[1]).join() === '台北鼓動,wingman,Qwen,WinMan,Breeze,/wingman:start'), 'each stream step carries the list: the new config terms, trimmed, and the session edits that the reload kept')
  assert.ok(!(await gl.call('glossary', { add: ['quiver'], remove: ['WinMan', 'Breeze', '台北鼓動', 'wingman', 'Qwen', '/wingman:start'] })).isError)
  assert.ok(!(await gl.call('glossary', { remove: ['quiver'] })).isError)
  assert.equal((await gl.call('glossary')).content[0].text, 'The glossary is empty.')
  await whole()
  assert.equal((await lastHeader())[1], null, 'no header when the list is empty')
  assert.ok(!(await gl.call('stop')).isError)
  config()
  assert.ok(!(await d.call('reload', { apply: true })).isError)
})

test('a bad asr.glossary is refused, by a reload and by a start', async () => {
  glossOn(['ok', '  ', 'x'])
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.glossary is not an array of non-empty strings/, 'an empty string in asr.glossary')
  glossOn('wingman')
  assert.match((await d.call('reload')).content[0].text, /is not valid: asr\.glossary is not an array of non-empty strings/, 'a string as asr.glossary')
  const gs2 = await open('proj-glossary-bad')
  const glossRefused = await gs2.call('start')
  assert.equal(glossRefused.isError, true, 'start refuses an asr.glossary that a reload refuses')
  assert.match(glossRefused.content[0].text, /asr\.glossary is not an array of non-empty strings/)
  config()
})
