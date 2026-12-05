// The speech of one session from an OpenAI-compatible server (POST /v1/audio/speech, streamed PCM), for
// tts.api "openai" in config.json. It does what the example TTS server with --engine openai-speech does for
// the /say contract: one text at a time, in order, and a stop that drops the texts of the replies and closes
// the open request of a reply.
// The PCM goes to the page at the rate of the server: the page reads the rate from the X-Wingman-Rate header.
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'

// The page aborts an audio stream that sends no bytes for 20 s (WATCHDOG_MS in page.html).
const KEEPALIVE_MS = 15000

export function openaiSpeech(tts, { onError = () => {}, keepaliveMs = KEEPALIVE_MS } = {}) {
  const url = new URL(`${tts.url.replace(/\/$/, '')}/v1/audio/speech`)
  const client = url.protocol === 'https:' ? https : http
  const rate = tts.rate || 24000
  const fields = { ...tts.request }
  // "stream": null leaves the field out: speech.cpp refuses each field that it does not know.
  const sendStream = fields.stream !== null
  delete fields.stream
  if (tts.ref_wav) fields.ref_audio = `data:audio/wav;base64,${fs.readFileSync(tts.ref_wav).toString('base64')}`
  // The server can load its model for minutes, and the daemon starts it at the same time as the session.
  const waitMs = (tts.wait ?? 900) * 1000, timeoutMs = (tts.timeout ?? 300) * 1000

  const listeners = new Set(), queue = []
  // gen counts the stops. A text of the replies carries the gen of its time; a warm-up text carries null:
  // a stop does not drop it, or the first reply in its language waits for the slow first request.
  // After close(), every text is stale: a warm-up text too, also one that waits for the server.
  let gen = 0, open = null, working = false, closed = false, idle
  const stale = mine => closed || (mine !== null && mine !== gen)
  // Silence only on an idle stream: a TCP read can join it to speech, and the page plays it as a gap.
  const send = b => { for (const l of listeners) l.write(b); clearTimeout(idle); idle = setTimeout(send, keepaliveMs, silence) }
  const silence = Buffer.alloc(2 * Math.round(rate / 100))  // 10 ms; the page skips a chunk that is all zero
  send(silence)

  // Resolves when the text is said, stopped or failed: a failed text must not stop the texts after it.
  const speak = (text, out, mine) => new Promise(resolve => {
    const until = Date.now() + waitMs
    let finished = false
    const done = () => { if (!finished) { finished = true; open = null; resolve() } }
    const attempt = () => {
      if (stale(mine)) return done()
      let timedOut = false
      const req = client.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        if (res.statusCode !== 200) {
          let msg = ''
          res.on('data', c => { msg += c })
          res.on('close', () => { if (!stale(mine) && !timedOut) onError(`TTS: HTTP ${res.statusCode}: ${msg.slice(0, 300)}`); done() })
          return
        }
        let odd = Buffer.alloc(0)  // a chunk can end inside a sample
        res.on('data', c => {
          if (stale(mine) || !out) return
          const all = odd.length ? Buffer.concat([odd, c]) : c, n = all.length & ~1
          odd = all.subarray(n)
          if (n) send(all.subarray(0, n))
        })
        res.on('close', () => {
          if (!res.complete && !stale(mine) && !timedOut) onError(`TTS: ${url} closed the stream of a text before its end`)
          done()
        })
      })
      // Idle time of the socket: no answer, or no next chunk.
      req.setTimeout(timeoutMs, () => { timedOut = true; onError(`TTS: no audio for ${timeoutMs / 1000} s from ${url}`); req.destroy() })
      req.on('error', e => {
        if (stale(mine) || timedOut) return done()
        if (e.code === 'ECONNREFUSED' && Date.now() < until) return setTimeout(attempt, 1000)
        onError(`TTS: ${e.message}`)
        done()
      })
      open = { req, mine }
      req.end(JSON.stringify({ ...fields, input: text, ...(sendStream && { stream: true }), stream_format: 'audio', response_format: 'pcm' }))
    }
    attempt()
  })

  async function work() {
    if (working) return
    working = true
    while (queue.length && !closed) {
      const { text, out, mine } = queue.shift()
      if (!stale(mine)) await speak(text, out, mine)
    }
    working = false
  }
  const add = (text, out, mine) => { queue.push({ text, out, mine }); work() }

  // The first request in a language can be slow (index-tts-platform took 40 s for the first English text).
  for (const text of tts.warm_up || []) add(text, false, null)

  return {
    rate,
    say: text => add(text, true, gen),
    stop() {  // barge-in: the server sees the closed connection and stops
      gen++
      if (open && stale(open.mine)) open.req.destroy()
    },
    listen(res) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Wingman-Rate': String(rate) })
      res.write(silence)  // Node sends the headers with the first bytes: the page must not wait for the first keep-alive
      listeners.add(res)
      res.on('close', () => listeners.delete(res))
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
