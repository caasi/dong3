// The speech of one session from an OpenAI-compatible server (POST /v1/audio/speech, streamed PCM), for
// tts.api "openai" in config.json. It does what the example TTS server with --engine openai-speech does for
// the /say contract: one text at a time, in order, and a stop that drops the texts of the replies and closes
// the open request of a reply.
// The PCM goes to the page at the rate of the server: the page reads the rate from the X-Wingman-Rate header.
// tts.gain_db sets the loudness here, after the model: a gain on the reference recording also changes how the model
// speaks and clips, so it cannot set the loudness by itself (README, "Calibrate a voice").
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import https from 'node:https'

// The page aborts an audio stream that sends no bytes for 20 s (WATCHDOG_MS in page.html).
const KEEPALIVE_MS = 15000
// When the page runs out of audio, it plays the next chunk LEAD s after it arrives (page.html).
const PAGE_LEAD_S = 1.0

// The one check of tts.gain_db, for start, a reload and the client. Text such as "loud" would scale each sample by
// NaN, 1e5 dB by Infinity, -1000 dB by 0: each time the page would play silence with no error.
export function gainProblem(gainDb) {
  if (gainDb == null) return null
  if (!Number.isFinite(gainDb)) return 'tts.gain_db is not a number'
  if (gainDb < -60 || gainDb > 40) return `tts.gain_db is ${gainDb}: give a gain from -60 to +40 dB`
  return null
}

export function openaiSpeech(tts, { onError = () => {}, keepaliveMs = KEEPALIVE_MS, leadS = PAGE_LEAD_S } = {}) {
  const url = new URL(`${tts.url.replace(/\/$/, '')}/v1/audio/speech`)
  const client = url.protocol === 'https:' ? https : http
  const rate = tts.rate || 24000
  // A daemon that starts again without a reload gives the session a config that no check has read.
  const problem = gainProblem(tts.gain_db)
  if (problem) throw new Error(problem)
  const gain = 10 ** ((tts.gain_db ?? 0) / 20)
  const fields = { ...tts.request }
  // "stream": null leaves the field out: speech.cpp refuses each field that it does not know.
  const sendStream = fields.stream !== null
  delete fields.stream
  if (tts.ref_wav) fields.ref_audio = `data:audio/wav;base64,${fs.readFileSync(tts.ref_wav).toString('base64')}`
  // The server can load its model for minutes, and the daemon starts it at the same time as the session.
  const waitMs = (tts.wait ?? 900) * 1000, timeoutMs = (tts.timeout ?? 300) * 1000

  // No keep-alive: an idle connection of this client would count as a request of another client in serverClients().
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
  send(silence)

  // Resolves when the text is said, stopped or failed: a failed text must not stop the texts after it.
  const speak = (text, out, mine, queued) => new Promise(resolve => {
    const until = Date.now() + waitMs
    let finished = false
    const done = () => { if (!finished) { finished = true; open = null; resolve() } }
    const attempt = () => {
      if (stale(mine)) return done()
      let timedOut = false
      const req = client.request(url, { agent, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        if (res.statusCode !== 200) {
          let msg = ''
          res.on('data', c => { msg += c })
          res.on('close', () => { if (!stale(mine) && !timedOut) onError(`TTS: HTTP ${res.statusCode}: ${msg.slice(0, 300)}`); done() })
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
      const { text, out, mine, queued } = queue.shift()
      if (!stale(mine)) await speak(text, out, mine, queued)
    }
    working = false
  }
  const add = (text, out, mine) => { queue.push({ text, out, mine, queued: performance.now() / 1000 }); work() }

  // The first request in a language can be slow (index-tts-platform took 40 s for the first English text).
  for (const text of tts.warm_up || []) add(text, false, null)

  return {
    rate,
    say: text => add(text, true, gen),
    pauses() {
      if (!paused.count) return null
      const p = paused
      paused = { count: 0, seconds: 0 }
      return p
    },
    ownPort: () => open?.req.socket?.localPort,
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

// The open connections to the server of url, without the one from exceptPort: for a TTS server, the requests that
// run now, from every client. Linux only (/proc/net/tcp). null when not known: another system, a host that is not
// this machine, or no socket of this machine listens on the port (the server is down).
// A client that keeps an idle connection open counts as a request.
export function serverClients(url, exceptPort) {
  const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, '')
  const addresses = () => { try { return Object.values(os.networkInterfaces()).flat() } catch { return [] } }  // throws on some systems
  const here = ['localhost', os.hostname().toLowerCase()].includes(host) || /^127\./.test(host) || host === '::1'
    || addresses().some(i => i.address === host)
  if (!here) return null
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  const rows = []
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try { rows.push(...fs.readFileSync(f, 'utf8').trim().split('\n').slice(1)) } catch {}
  }
  const portOf = a => parseInt(a.split(':')[1], 16)
  const socks = rows.map(r => r.trim().split(/\s+/)).map(([, l, r, st]) => ({ l: portOf(l), r: portOf(r), st }))
  if (!socks.some(s => s.st === '0A' && s.l === port)) return null  // 0A: LISTEN
  return socks.filter(s => s.st === '01' && s.l === port && s.r !== exceptPort).length  // 01: ESTABLISHED
}
