// The speech of one session from an OpenAI-compatible server (POST /v1/audio/speech, streamed PCM), for
// tts.api "openai" in config.json. It does what the example TTS server with --engine openai-speech does for
// the /say contract: one request at a time, in order, and a stop that drops the requests of the replies that
// are not sent yet and closes the open request of a reply. A long reply is more than one request (requests()).
// The PCM goes to the page at the rate of the server: the page reads the rate from the X-Wingman-Rate header.
// tts.gain_db sets the loudness here, after the model: a gain on the reference recording also changes how the model
// speaks and clips, so it cannot set the loudness by itself (README, "Calibrate a voice").
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'

// The page aborts an audio stream that sends no bytes for 20 s (WATCHDOG_MS in page.html).
const KEEPALIVE_MS = 15000
// When the page runs out of audio, it plays the next chunk LEAD s after it arrives (page.html).
const PAGE_LEAD_S = 1.0

// A sentence ends at 。！？；!?; or a newline, or at . followed by white space (so "v1.2" stays whole). The closing quotes
// and brackets directly after such a mark belong to the sentence: or a request starts with the 」 of the request
// before it, after the pause. A piece with no
// letter and no digit ("!" of "?!", a closing quote at the end of a line, "...") joins the piece before it, or the
// piece after it when it is the first: a server makes a sound for such a piece (IndexTTS: 1.3 s for "!"). A text with
// no letter and no digit gives no sentence. The same rules are in examples/tts/ttslib.py.
// spans() gives [start, end] of each sentence in text, so that a request is a part of the text as it is.
const SAYS = /[\p{L}\p{N}]/u
const SPACE = /\s/
const ENDS = '。！？；!?;', CLOSERS = '"\'”’」』）)]】》〉»'
function spans(text) {
  const raw = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\n') { raw.push([start, i]); start = i + 1 }
    else if (ENDS.includes(c) || c === '.') {
      let j = i + 1
      while (j < text.length && CLOSERS.includes(text[j])) j++
      if (c !== '.' || (j < text.length && SPACE.test(text[j]))) { raw.push([start, j]); start = j; i = j - 1 }
    }
  }
  raw.push([start, text.length])
  const out = []
  let lead = -1
  for (let [a, b] of raw) {
    while (a < b && SPACE.test(text[a])) a++
    while (b > a && SPACE.test(text[b - 1])) b--
    if (a === b) continue
    if (SAYS.test(text.slice(a, b))) { out.push([lead < 0 ? a : lead, b]); lead = -1 }
    else if (out.length) out.at(-1)[1] = b
    else if (lead < 0) lead = a
  }
  return out
}
export const sentences = text => spans(text).map(([a, b]) => text.slice(a, b))

// The length of a request. An engine loses or changes the end of a text of more than about 25 s of audio (IndexTTS:
// 81 English words and 155 Chinese characters were right, 111 words and 192 characters were not), and it says a text
// of a few words slowly. So a reply goes out in as few requests as its length permits:
// - Sentences fill a request up to BUDGET units, about half of that length. A Chinese, Japanese or Korean character
//   is 1 unit, another run of letters and digits is 2 units.
// - A request of less than SHORT units then joins a neighbour, when the two have at most LIMIT units.
// - One sentence that is longer than this is a request of its own.
// A request is a part of the text as it is, from the start of its first sentence to the end of its last one: a reply
// of one request goes to the server with no change. The same rules are in examples/tts/ttslib.py.
const BUDGET = 80, SHORT = 16, LIMIT = 100
const CJK = '\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af'
const UNIT = new RegExp(`[${CJK}]|(?:(?![${CJK}])[\\p{L}\\p{N}])+`, 'gu')
const ONE = new RegExp(`^[${CJK}]$`)
const units = text => (text.match(UNIT) || []).reduce((n, u) => n + (ONE.test(u) ? 1 : 2), 0)
export function requests(text) {
  const packed = []  // [start, end, units]
  for (const [a, b] of spans(text)) {
    const n = units(text.slice(a, b)), last = packed.at(-1)
    if (last && last[2] + n <= BUDGET) { last[1] = b; last[2] += n } else packed.push([a, b, n])
  }
  const out = []
  for (let i = 0; i < packed.length; i++) {
    const r = packed[i], before = out.at(-1), after = packed[i + 1]
    if (r[2] < SHORT && before && before[2] + r[2] <= LIMIT) { before[1] = r[1]; before[2] += r[2] }
    else if (r[2] < SHORT && after && after[2] + r[2] <= LIMIT) { after[0] = r[0]; after[2] += r[2] }
    else out.push(r)
  }
  return out.map(([a, b]) => text.slice(a, b))
}
// Between two requests of one reply: an engine gives almost no silence at the start and the end of a request, so two
// requests would play with no pause (0.14 s or less, where one request has 0.5 to 1 s between two sentences).
const PAUSE_S = 0.5

// The one check of tts.url, for start, a reload and the client. It reads the URL as the clients request it, with a
// path after it: a space at the end is then inside the URL. node:http throws for another protocol, and a URL with
// no scheme ("localhost:8000") parses with the host as the protocol. The /say contract goes over node:http only.
export function urlProblem(tts) {
  const allowed = tts.api === 'openai' ? ['http:', 'https:'] : ['http:']
  let protocol = ''
  try { protocol = new URL(`${tts.url.replace(/\/$/, '')}/say`).protocol } catch { /* not a string or not a URL: no protocol to allow */ }
  if (allowed.includes(protocol)) return null
  return tts.api === 'openai' ? 'tts.url is not an http: or https: URL' : 'tts.url is not an http: URL (the /say contract has no TLS; a server with https needs tts.api "openai")'
}

// The one check of tts.gain_db, for start, a reload and the client. Text such as "loud" would scale each sample by
// NaN, 1e5 dB by Infinity, -1000 dB by 0: each time the page would play silence with no error.
export function gainProblem(gainDb) {
  if (gainDb == null) return null
  if (!Number.isFinite(gainDb)) return 'tts.gain_db is not a number'
  if (gainDb < -60 || gainDb > 40) return `tts.gain_db is ${gainDb}: give a gain from -60 to +40 dB`
  return null
}

export function openaiSpeech(tts, { onError = () => {}, keepaliveMs = KEEPALIVE_MS, leadS = PAGE_LEAD_S } = {}) {
  // A daemon that starts again without a reload gives the session a config that no check has read.
  const problem = urlProblem(tts) ?? gainProblem(tts.gain_db)
  if (problem) throw new Error(problem)
  const url = new URL(`${tts.url.replace(/\/$/, '')}/v1/audio/speech`)
  const client = url.protocol === 'https:' ? https : http
  const rate = tts.rate || 24000
  const gain = 10 ** ((tts.gain_db ?? 0) / 20)
  const fields = { ...tts.request }
  // "stream": null leaves the field out: speech.cpp refuses each field that it does not know.
  const sendStream = fields.stream !== null
  delete fields.stream
  if (tts.ref_wav) fields.ref_audio = `data:audio/wav;base64,${fs.readFileSync(tts.ref_wav).toString('base64')}`
  // The server can load its model for minutes, and the daemon starts it at the same time as the session.
  const waitMs = (tts.wait ?? 900) * 1000, timeoutMs = (tts.timeout ?? 300) * 1000

  // No keep-alive: the server closes an idle connection after a few seconds (vLLM-Omni: 5 s, with no Keep-Alive
  // header), the same time as the idle timeout of the default agent. A text sent at that moment goes out on a closed
  // connection, fails with ECONNRESET, and is not spoken. A new connection for each text costs one local connect.
  const agent = new client.Agent({ keepAlive: false })
  const listeners = new Set(), queue = []
  // gen counts the stops. A text of the replies carries the gen of its time; a warm-up text carries null:
  // a stop does not drop it, or the first reply in its language waits for the slow first request.
  // After close(), every text is stale: a warm-up text too, also one that waits for the server.
  let gen = 0, open = null, working = false, closed = false, idle
  // The pauses that the page heard since the last pauses(): the page itself does not report them to the session.
  // ends: when the page plays the end of all audio so far, in s of performance.now(); 0 after a stop. One clock for
  // the whole stream, as on the page: a text does not start its own.
  let paused = { count: 0, seconds: 0 }, ends = 0
  const stale = mine => closed || (mine !== null && mine !== gen)
  // Silence only on an idle stream: a TCP read can join it to speech, and the page plays it as a gap.
  const send = b => { for (const l of listeners) l.write(b); clearTimeout(idle); idle = setTimeout(send, keepaliveMs, silence) }
  const silence = Buffer.alloc(2 * Math.round(rate / 100))  // 10 ms; the page skips a chunk that is all zero
  // Samples of value 1: the page plays them, and no one hears them. Exact zeros would be skipped as a keep-alive.
  const pause = Buffer.alloc(2 * Math.round(PAUSE_S * rate))
  for (let i = 0; i < pause.length; i += 2) pause.writeInt16LE(1, i)
  send(silence)

  // Resolves when the text is said, stopped or failed: a failed text must not stop the texts after it.
  // Also resolves to false when the text failed: work() then drops the other requests of its reply.
  const speak = (text, out, mine, queued) => new Promise(resolve => {
    const until = Date.now() + waitMs
    let finished = false, failed = false
    const done = () => { if (!finished) { finished = true; open = null; resolve(!failed) } }
    const fail = message => { failed = true; onError(message) }
    let req
    const request = () => {
      if (stale(mine)) return done()
      let timedOut = false
      req = client.request(url, { agent, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        if (res.statusCode !== 200) {
          let msg = ''
          res.on('data', c => { msg += c })
          res.on('close', () => { if (!stale(mine) && !timedOut) fail(`TTS: HTTP ${res.statusCode}: ${msg.slice(0, 300)}`); done() })
          return
        }
        let odd = Buffer.alloc(0)  // a chunk can end inside a sample
        let first = true
        res.on('data', c => {
          if (stale(mine) || !out) return
          const all = odd.length ? Buffer.concat([odd, c]) : c, n = all.length & ~1
          odd = all.subarray(n)
          if (!n) return
          // The play-out of the page, without the network to the page. With no page, nothing plays; the page skips
          // a chunk of exact zeros (the keep-alive), also one of speech. The page gets the scaled audio, so count that.
          const now = performance.now() / 1000, pcm = scaled(all.subarray(0, n), gain)
          if (!listeners.size) ends = 0
          else if (pcm.some(x => x)) {
            if (now > ends) {
              // A text that came after all audio had played waited for the agent, not for the server: no pause.
              if (ends && !(first && queued > ends)) { paused.count++; paused.seconds += now + leadS - ends }
              ends = now + leadS
            }
            ends += n / 2 / rate
            first = false  // a text starts with its first chunk that plays, not with a chunk of zeros
          }
          send(pcm)
        })
        res.on('close', () => {
          if (!res.complete && !stale(mine) && !timedOut) fail(`TTS: ${url} closed the stream of a text before its end`)
          done()
        })
      })
      // Idle time of the socket: no answer, or no next chunk.
      req.setTimeout(timeoutMs, () => { timedOut = true; fail(`TTS: no audio for ${timeoutMs / 1000} s from ${url}`); req.destroy() })
      req.on('error', e => {
        if (stale(mine) || timedOut) return done()
        if (e.code === 'ECONNREFUSED' && Date.now() < until) return setTimeout(attempt, 1000)
        fail(`TTS: ${e.message}`)
        done()
      })
      open = { req, mine }
      req.end(JSON.stringify({ ...fields, input: text, ...(sendStream && { stream: true }), stream_format: 'audio', response_format: 'pcm' }))
    }
    // node:http throws for a value that it cannot use (a URL, a timeout). A throw must not reject speak(): work()
    // has no catch, so Node would end the process. The text fails, and the next one is tried.
    const attempt = () => {
      try { request() } catch (e) {
        req?.removeAllListeners('error').on('error', () => {}).destroy()  // a destroy with no listener throws its error
        if (!stale(mine)) fail(`TTS: ${e.message}`)
        done()
      }
    }
    attempt()
  })

  // A copy: the buffer belongs to the response. Clipped to 16 bits, because the page plays what it gets.
  function scaled(pcm, g) {
    if (g === 1) return pcm
    const out = Buffer.alloc(pcm.length)
    for (let i = 0; i < pcm.length; i += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * g))), i)
    return out
  }

  async function work() {
    if (working) return
    working = true
    while (queue.length && !closed) {
      const { text, out, mine, queued, reply } = queue.shift()
      if (stale(mine)) continue
      if (await speak(text, out, mine, queued)) {
        if (!out || stale(mine) || queue[0]?.reply !== reply) continue
        // Sent now, not with the first audio of the next request: the page then plays it while that request starts.
        // When that request fails, the reply ends with the pause, which nobody hears.
        // The page plays the pause as audio, so it is on the clock of pauses(), as a chunk of a request is: when the
        // request ended after the page had played its audio, the page ran out, and that is a pause.
        const now = performance.now() / 1000
        if (listeners.size) {
          if (now > ends) {
            if (ends) { paused.count++; paused.seconds += now + leadS - ends }
            ends = now + leadS
          }
          ends += PAUSE_S
        }
        send(pause)
        continue
      }
      // One error line and one wait for a reply: with a server that is down, each request would wait tts.wait.
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].reply === reply) queue.splice(i, 1)
    }
    working = false
  }
  // reply: the same object for the requests of one reply. A warm-up text is a reply of its own.
  const add = (text, out, mine, reply = {}) => { queue.push({ text, out, mine, reply, queued: performance.now() / 1000 }); work() }

  // The first request in a language can be slow (index-tts-platform took 40 s for the first English text).
  for (const text of tts.warm_up || []) add(text, false, null)

  return {
    rate,
    say: text => { const reply = {}; for (const r of requests(text)) add(r, true, gen, reply) },
    pauses() {
      if (!paused.count) return null
      const p = paused
      paused = { count: 0, seconds: 0 }
      return p
    },
    stop() {  // barge-in: the server sees the closed connection and stops
      gen++
      ends = 0  // the page drops its audio, and starts again with the next text
      if (open && stale(open.mine)) open.req.destroy()
    },
    listen(res) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Wingman-Rate': String(rate) })
      res.write(silence)  // Node sends the headers with the first bytes: the page must not wait for the first keep-alive
      listeners.add(res)
      ends = 0  // a new page has none of the audio of an old one
      res.on('close', () => { listeners.delete(res); if (!listeners.size) ends = 0 })
    },
    close() {
      closed = true
      this.stop()
      open?.req.destroy()  // also a warm-up text
      clearTimeout(idle)
      for (const l of listeners) l.end()
      listeners.clear()
    },
  }
}
