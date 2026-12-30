// The helpers of the daemon tests of quiver: an HTTPS client for the pages of a world, and the event stream of a page.
import https from 'node:https'
import { sleep, world } from '../harness.mjs'

export const sub = (pageUrl, part) => { const u = new URL(pageUrl); return `${u.origin}${u.pathname}/${part}${u.search}` }
// One row for each at event, short enough to compare many: [name, view, newest]. In a row of this test helper, null
// in the place of the name says that the place has no name, and null in the place of newest that the name was dropped.
export const atsOf = ev => ev.ats().map(e => [e.form === 'view' ? null : e.name, e.view, e.head === 'dropped' ? null : e.newest])
// What /data says of the nodes of a view: their rows, their positions and their labels. The view id is not in it, so
// the data of two views can be compared.
export const nodesOfData = d => ({ nodes: d.nodes, positions: d.positions, nodeLabels: d.nodeLabels })
// The place of an at event: the event without its kind, its head and its SSE id.
export const placeOfAt = ({ kind, head, newest, id, ...place }) => place
export const closeAll = async (...evs) => { for (const ev of evs) ev.req.destroy(); await sleep(200) }

/** The HTTPS client of a world: it trusts the CA of that world. */
export function client(CA) {
  function request(url, { method = 'GET', body: data, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      https.request(url, { method, ca: CA, headers }, res => {
        let body = ''
        res.on('data', c => body += c).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
      }).on('error', reject).end(data)
    })
  }
  // A page's event stream: the parsed events so far, each with its SSE id (a string) when it has one. id is the place of the
  // SSE id, "<name>/<view>/<1 if newest>". raw is the whole SSE id, with the commit after it: a browser sends that one back.
  // lastId: the Last-Event-ID header that a browser sends when it opens the stream again after an error.
  function events(url, { lastId } = {}) {
    const parse = block => {
      const f = Object.fromEntries(block.split('\n').map(l => /^(id|data): (.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2]]))
      if (f.data == null) return null
      const e = { ...JSON.parse(f.data), ...(f.id == null ? {} : { id: f.id.replace(/^(.*\/[01])\/\d+$/, '$1') }) }
      return Object.defineProperty(e, 'raw', { value: f.id, enumerable: false })
    }
    const ev = { text: '', all: () => ev.text.split('\n\n').slice(0, -1).map(parse).filter(Boolean) }
    ev.ats = () => ev.all().filter(e => e.kind === 'at')
    ev.req = https.get(url, { ca: CA, headers: lastId == null ? {} : { 'Last-Event-ID': String(lastId) } }, res => { ev.status = res.statusCode; res.on('data', c => ev.text += c); res.on('end', () => { ev.ended = true }) })
    ev.req.on('error', () => {})
    return ev
  }
  // The answer of the session for a bare name with no view yet: the daemon answers 404 with no text.
  const noView = async url => { const r = await request(url); return r.status === 404 && /^no view named /.test(r.body) }
  const status = url => request(url).then(r => r.status, () => 0)
  return { request, events, noView, status }
}

/** A world with its HTTPS client. */
export async function daemonWorld() { const w = await world(); return { ...w, ...client(w.CA) } }
