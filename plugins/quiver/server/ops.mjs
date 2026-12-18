// The ops of the eDSL: each op is an async host function that the code in the sandbox yields.
// The names here are the eDSL: g.* for graphs and homs, io.* for files, cam.* for the page camera.
// A change of a name changes the language that the agent writes, so change REFERENCE with it.
import fs from 'node:fs'
import { count, positionRows, LOOK } from './store.mjs'

const lateError = what => new Error(`${what} passed the deadline of the run`)
const late = (until, what) => { if (Date.now() > until) throw lateError(what) }
const CSV_LATE = 'the CSV read (read a part with io.readCsv {offset, limit}, or split the file)'

// RFC 4180: fields in double quotes can hold commas, quotes ("") and line breaks.
// A parser that takes the text in chunks: a field, a "" or a CRLF can cross the end of a chunk.
// It gives each row as {fields, line}: line is the line of the file where the row starts, so that an
// error names a line that the agent can find. Only an empty line is skipped: a line "" is a row with
// one empty field (in a file with one column, a row with no value).
function csvParser() {
  let row = [], field = '', quoted = false, quote = false, cr = false, first = true
  let line = 1, start = 1, chars = false, prev = '', opened = 0
  const end = rows => {
    row.push(field); field = ''
    if (chars) rows.push({ fields: row, line: start })
    row = []; chars = false; start = line
  }
  return {
    feed(text) {
      const rows = []
      for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (c === '\r' || (c === '\n' && prev !== '\r')) line++
        prev = c
        if (first) { first = false; if (c === '\ufeff') continue }  // a byte order mark
        if (cr) { cr = false; if (c === '\n') continue }
        if (quote) { quote = false; if (c === '"') { field += '"'; continue } quoted = false }
        if (quoted) { if (c === '"') quote = true; else field += c; continue }
        if (c === '\n' || c === '\r') { cr = c === '\r'; end(rows); continue }
        chars = true
        if (c === '"') { quoted = true; opened = line }
        else if (c === ',') { row.push(field); field = '' }
        else field += c
      }
      return rows
    },
    // A quote that is not closed made the rest of the file one field, with no error.
    end() {
      if (quoted && !quote) throw new Error(`the quote that opens a field on line ${opened} is not closed: the rest of the file would be one field`)
      const rows = []; if (chars) end(rows); return rows
    },
  }
}

export function parseCsv(text) {
  const p = csvParser()
  return [...p.feed(text), ...p.end()].map(r => r.fields)
}

// The rows of a CSV file, read in chunks, so a caller that stops early reads only the start of the file.
// The read is async: the event loop and the other pages go on, and the deadline aborts a read that waits.
// A regular file only, as REFERENCE says.
async function* csvRows(path, until) {
  if (!fs.statSync(path).isFile()) throw new Error(`${path} is not a regular file`)
  late(until, CSV_LATE)
  const signal = Number.isFinite(until) ? AbortSignal.timeout(Math.max(0, until - Date.now())) : undefined
  const p = csvParser()
  try {
    for await (const chunk of fs.createReadStream(path, { encoding: 'utf8', signal })) {
      late(until, CSV_LATE)
      yield* p.feed(chunk)
    }
  } catch (e) { throw signal?.aborted ? lateError(CSV_LATE) : e }
  let last
  try { last = p.end() } catch (e) { throw new Error(`${path}: ${e.message}`) }
  yield* last
}

// The names of the columns. A name that comes again gets a number, "k (2)": the second value overwrote the
// first with no error. A name that JavaScript gives a meaning to is refused, as the boundary refuses the key.
// columns: the columns that the caller reads. A name that the header does not have is refused: an import
// with a misspelled label column gave every node no label, with no error. A repeated name is refused there.
function headerOf(path, { fields, line }, columns = []) {
  for (const h of fields) if (h === 'toJSON' || h === '__proto__') throw new Error(`${path}: the column ${JSON.stringify(h)} has a name that JavaScript gives a meaning to: rename the column`)
  for (const c of columns) {
    const n = fields.filter(h => h === c).length
    if (n === 0) throw new Error(`${path} has no column ${JSON.stringify(c)}: its columns are ${fields.join(', ')}`)
    if (n > 1) throw new Error(`${path} has the column ${JSON.stringify(c)} ${n} times: rename one of them`)
  }
  // next: the number to try next for each name. A search from 2 for each repeat took quadratic time on the
  // host, out of reach of the deadline (4000 columns of one name: 0.6 s). pandas dedup_names keeps the same
  // counter; the names of the file are in used first, so a number never takes the name of a column.
  const used = new Set(fields), next = new Map()
  const names = fields.map(h => {
    if (!next.has(h)) { next.set(h, 2); return h }
    let k = next.get(h)
    while (used.has(`${h} (${k})`)) k++
    next.set(h, k + 1)
    used.add(`${h} (${k})`)
    return `${h} (${k})`
  })
  return { names, line }
}

// A row with another number of fields than the header is refused: an extra field was dropped and a missing
// one read as '', and a comma with no quotes shifts the fields of a row. ragged: true reads it as before.
const rowOf = (path, head, { fields, line }, ragged) => {
  if (fields.length !== head.names.length && !ragged) throw new Error(`${path}: the row on line ${line} has ${fields.length} fields, and the header (line ${head.line}) has ${head.names.length}: fix the file, or give ragged: true to read a missing field as '' and drop an extra one`)
  return Object.fromEntries(head.names.map((h, i) => [h, fields[i] ?? '']))
}

// The rows of a CSV file with a header line, as objects.
async function readCsv(path, { limit = Infinity, offset = 0, ragged = false } = {}, until = Infinity) {
  const out = []
  if (limit !== Infinity) count('limit', limit)
  let head = null, skip = count('offset', offset)
  if (limit === 0) return out
  for await (const r of csvRows(path, until)) {
    if (!head) { head = headerOf(path, r); continue }
    if (skip > 0) { skip--; continue }
    out.push(rowOf(path, head, r, ragged))
    if (out.length >= limit) break
  }
  return out
}

// The rows of a CSV file with a header line, as objects, in batches of `size`.
async function* csvBatches(path, until, columns, ragged, size = 5000) {
  let head = null, batch = []
  for await (const r of csvRows(path, until)) {
    if (!head) { head = headerOf(path, r, columns); continue }
    batch.push(rowOf(path, head, r, ragged))
    if (batch.length === size) { yield batch; batch = [] }
  }
  if (batch.length) yield batch
}

// A force layout: springs on edges, repulsion between near nodes on a grid. It is O(n + m) for each
// round, so it is usable for tens of thousands of nodes, not for millions (plan 024, step 8).
// until: a time (ms) after which the layout throws. The layout runs on the host, out of reach of the deadline of the sandbox.
export function forceLayout(ids, edges, { rounds = 200, seed = 1, fixed = new Map(), until = Infinity } = {}) {
  const n = ids.length, index = new Map(ids.map((id, i) => [id, i]))
  const x = new Float64Array(n), y = new Float64Array(n)
  let s = seed >>> 0
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const side = Math.sqrt(n) * 10
  for (let i = 0; i < n; i++) {
    const f = fixed.get(ids[i])
    if (f) { x[i] = f[0]; y[i] = f[1] } else { x[i] = (rnd() - 0.5) * side; y[i] = (rnd() - 0.5) * side }
  }
  const pairs = edges.map(([a, b]) => [index.get(a), index.get(b)]).filter(([a, b]) => a !== undefined && b !== undefined && a !== b)
  const L = 10, cell = 2 * L, CROWD = 16
  const dx = new Float64Array(n), dy = new Float64Array(n)
  for (let r = 0; r < rounds; r++) {
    if (Date.now() > until) throw new Error(`the layout passed the deadline of the run after ${r} rounds: use fewer rounds`)
    const temp = side * 0.1 * (1 - r / rounds) + 0.5
    dx.fill(0); dy.fill(0)
    // The grid: node indexes sorted by cell, and for each cell the range in that order. Number keys, no strings.
    const key = new Float64Array(n), order = new Int32Array(n)
    for (let i = 0; i < n; i++) { key[i] = (Math.floor(x[i] / cell) + 2 ** 20) * 2 ** 21 + Math.floor(y[i] / cell) + 2 ** 20; order[i] = i }
    order.sort((a, b) => key[a] - key[b])
    // A crowded cell acts as one mass at its centroid, so a round costs at most 9 * CROWD checks for each node.
    const range = new Map()
    for (let k = 0; k < n;) {
      let e = k, cx = 0, cy = 0
      while (e < n && key[order[e]] === key[order[k]]) { cx += x[order[e]]; cy += y[order[e]]; e++ }
      range.set(key[order[k]], [k, e, cx / (e - k), cy / (e - k)])
      k = e
    }
    const push = (i, ex, ey, mass) => {
      let d2 = ex * ex + ey * ey
      if (d2 < 1e-6) { ex = rnd() - 0.5; ey = rnd() - 0.5; d2 = 0.01 }
      if (d2 > cell * cell) return
      const f = mass * (L * L) / d2
      dx[i] += ex * f; dy[i] += ey * f
    }
    for (let i = 0; i < n; i++) {
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        const r = range.get(key[i] + ox * 2 ** 21 + oy)
        if (!r) continue
        if (r[1] - r[0] > CROWD) { push(i, x[i] - r[2], y[i] - r[3], r[1] - r[0]); continue }
        for (let p = r[0]; p < r[1]; p++) { const j = order[p]; if (j !== i) push(i, x[i] - x[j], y[i] - y[j], 1) }
      }
    }
    for (const [a, b] of pairs) {
      const ex = x[a] - x[b], ey = y[a] - y[b], d = Math.sqrt(ex * ex + ey * ey) || 0.01
      const f = d / L
      dx[a] -= ex * f; dy[a] -= ey * f; dx[b] += ex * f; dy[b] += ey * f
    }
    for (let i = 0; i < n; i++) {
      if (fixed.has(ids[i])) continue
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i])
      if (d > 0) { const m = Math.min(d, temp) / d; x[i] += dx[i] * m; y[i] += dy[i] * m }
    }
  }
  return ids.map((id, i) => [id, Math.round(x[i] * 100) / 100, Math.round(y[i] * 100) / 100])
}

const ALL = { limit: 1e9 }

// A paged read with no limit reads 1000 rows. An agent that lists or counts the nodes with g.nodes('G') read
// the first 1000 as the whole graph, so with no limit, more rows are an error, not a cut.
const PAGE = 1000
// count: the op that gives the number of these rows, when there is one.
function paged(what, opts = {}, read, count = '') {
  if (opts.limit !== undefined) return read(opts)
  const rows = read({ ...opts, limit: PAGE + 1 })
  if (rows.length > PAGE) throw new Error(`${what} gives more than ${PAGE} rows: give limit (and offset) to read a page${count && `; ${count}`}`)
  return rows
}

// An absent value is a case of a sum type (dong3 CLAUDE.md). The store gives null for "no value";
// the ops change it into none here, so no null reaches the code of the sandbox.
export const some = value => ({ tag: 'some', value })
export const none = Object.freeze({ tag: 'none' })
const option = v => v == null ? none : some(v)
// A place of view.pages and of behind in the result of a run: name and newest as an Option, and the path of the place, which a
// cam op takes (parsePlace).
export const placeOut = p => ({ path: pathOf(p), name: option(p.name), view: p.view, newest: option(p.newest), pages: p.pages })

// A place that a cam op names is the path of a page URL after the session id, without the token: /g/<graph>/<name>/:<id>,
// /g/<graph>/:<id> (a view with no name) or /g/<graph>/<name> (view null: the name at any view, or its newest view). The
// same form as the routes of the page server, so that the agent can copy it from a URL that the user gives. A query is
// refused, so that the token does not go into the code of a run.
const PLACE = /^\/g\/([A-Za-z0-9_-]{1,64})\/(?:([A-Za-z0-9_-]{1,64})(?:\/:([1-9][0-9]{0,15}))?|:([1-9][0-9]{0,15}))$/
export function parsePlace(path) {
  const m = PLACE.exec(path)
  if (!m || m[2] === 'v') {
    const why = path.includes('?') ? ': give the path without the token (?t=...)' : ''
    throw new Error(`${path} is not a place: give /g/<graph>/<name>, /g/<graph>/<name>/:<id> or /g/<graph>/:<id>${why}`)
  }
  const id = m[3] ?? m[4]
  return { graph: m[1], name: m[2] ?? null, view: id == null ? null : Number(id) }
}
export const pathOf = p => `/g/${p.graph}/${p.name == null ? '' : p.name}${p.name != null && p.view != null ? '/' : ''}${p.view == null ? '' : `:${p.view}`}`
const edgeOut = e => ({ ...e, label: option(e.label) })
const isPlain = v => typeof v === 'object' && v !== null && !Array.isArray(v)

// A patch is {set?: {key: value}, remove?: [key]}, with the shape checked (SHAPES). The store takes
// {key: value | null}, where null removes.
const patchesIn = (what, patches) => {
  return patches.map(([id, p]) => {
    const of = `the patch of ${what} ${id}`
    const { set = {}, remove = [] } = p
    for (const k of remove) if (Object.hasOwn(set, k)) throw new Error(`${of} sets and removes ${k}`)
    return [id, { ...Object.fromEntries(remove.map(k => [k, null])), ...set }]
  })
}

// The shape of each argument of each op. A JS run has no type check, so without this a misspelled option
// ({limt: 1}) or a key in the wrong place was ignored with no error. A check gives `want` for its error;
// a param or a key whose name ends with ? can be left out. test-ops.mjs checks the names against edsl.d.ts.
class Bad extends Error { constructor(path, why) { super(why); this.path = path } }
const want = (text, test) => Object.assign((v, p) => { if (!test(v, p)) throw new Bad(p, text) }, { want: text })
// The boundary (runtime.mjs) refuses a string with half of a character, at each depth.
const str = Object.assign(want('must be a string', v => typeof v === 'string'), { ts: 'string' })
const num = Object.assign(want('must be a number', v => typeof v === 'number'), { ts: 'number' })
const viewId = Object.assign(want('must be a number', v => typeof v === 'number'), { ts: 'ViewId' })
// A view name, or a view id: a write on an id moves no name, as a commit on a detached HEAD of git.
const ref = Object.assign(want('must be a view name (a string) or a view id (a number)', v => typeof v === 'string' || typeof v === 'number'), { ts: 'Ref' })
const place = Object.assign(want('must be a place: a string such as /g/<graph>/<name>/:<id>', v => typeof v === 'string'), { ts: 'Place', place: true })
const bool = Object.assign(want('must be a boolean', v => typeof v === 'boolean'), { ts: 'boolean' })
const scalar = Object.assign(want('must be a string, a number or a boolean', v => ['string', 'number', 'boolean'].includes(typeof v)), { ts: 'Scalar' })
const words = ks => ks.length < 2 ? ks.join('') : `${ks.slice(0, -1).join(', ')} or ${ks.at(-1)}`
// item, items, fields and ts (the type of a leaf in edsl.d.ts): test-ops.mjs reads them to compare SHAPES with edsl.d.ts.
const listOf = item => Object.assign(want('must be a list', (v, p) => Array.isArray(v) && (v.forEach((x, i) => item(x, [...p, i])), true)), { item })
const tuple = (...items) => Object.assign(want(`must be a list of ${items.length}`, (v, p) => Array.isArray(v) && v.length === items.length && (items.forEach((f, i) => f(v[i], [...p, i])), true)), { items })
const mapOf = item => Object.assign(want('must be an object', (v, p) => isPlain(v) && (Object.keys(v).forEach(k => item(v[k], [...p, k])), true)), item.ts ? { ts: `{ [k: string]: ${item.ts} }` } : {})
const obj = fields => {
  const keys = Object.keys(fields).map(k => k.replace(/\?$/, ''))
  return Object.assign(want('must be an object', (v, p) => {
    if (!isPlain(v)) return false
    for (const k of Object.keys(v)) if (!keys.includes(k)) throw new Bad([...p, k], `is not a key of it: use ${words(keys)}`)
    for (const [key, f] of Object.entries(fields)) {
      const k = key.replace(/\?$/, '')
      if (Object.hasOwn(v, k)) f(v[k], [...p, k])
      else if (!key.endsWith('?')) throw new Bad([...p, k], `is missing: it ${f.want}`)
    }
    return true
  }), { fields })
}
// The values are JSON: the boundary checked them. A value that is exactly some(v) or none is refused: the code
// meant "a value" or "no value", and the store would keep the Option as a value. A value of another shape is kept.
const keysAre = (v, ks) => { const own = Object.keys(v).sort(); return own.length === ks.length && ks.every((k, i) => own[i] === k) }
const isOption = v => isPlain(v) && (v.tag === 'none' && keysAre(v, ['tag']) || v.tag === 'some' && keysAre(v, ['tag', 'value']))
const props = Object.assign(mapOf(want('is an Option: for some(v) give v, and for none leave the key out (in a patch, remove the key)', v => !isOption(v))), { ts: 'Props' })
const page = { 'limit?': num, 'offset?': num }
const read = obj({ 'label?': str, 'where?': mapOf(scalar), 'version?': num, ...page })
const patch = tuple(str, obj({ 'set?': props, 'remove?': listOf(str) }))
// The type of a check, from its parts. A union gives each object the keys of the others as never, as
// edsl.d.ts does, so the type of a union comes from its checks and not from a copy of the d.ts text.
const tsOf = c => c.ts ?? (c.fields ? `{ ${Object.entries(c.fields).map(([k, f]) => `${k}: ${tsOf(f)}`).join('; ')} }`
  : c.item ? `(${tsOf(c.item)})[]` : `[${c.items.map(tsOf).join(', ')}]`)
const unionTs = variants => variants.map(c => {
  if (!c.fields) return tsOf(c)
  const own = Object.keys(c.fields).map(k => k.replace(/\?$/, ''))
  const never = [...new Set(variants.flatMap(o => Object.keys(o.fields ?? {}).map(k => k.replace(/\?$/, ''))))].filter(k => !own.includes(k))
  return tsOf({ fields: { ...c.fields, ...Object.fromEntries(never.map(k => [`${k}?`, { ts: 'never' }])) } })
}).join(' | ')
const hom = obj({ hom: str })
const target = Object.assign(want('must be a string or an object', (v, p) => typeof v === 'string' || (isPlain(v) && hom(v, p) === undefined)), { ts: unionTs([str, hom]) })
const position = tuple(str, num, num)
// A look (0.7). A field given as none removes the value that the item had, so the page uses its default.
const isNone = v => isPlain(v) && v.tag === 'none' && keysAre(v, ['tag'])
const orNone = c => Object.assign(want(`${c.want}, or none`, (v, p) => {
  if (isNone(v)) return true
  try { c(v, p); return true } catch (e) { if (e instanceof Bad) return false; throw e }
}), { ts: `${c.ts} | None` })
const size = Object.assign(want('must be a finite number of 0 or more', v => typeof v === 'number' && Number.isFinite(v) && v >= 0), { ts: 'number' })
const color = Object.assign(want('must be a hex color: #rgb, #rrggbb or #rrggbbaa', v => typeof v === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)), { ts: 'Color' })
const title = Object.assign(want('must be a string of at most 1024 characters', v => typeof v === 'string' && v.length <= 1024), { ts: 'string' })
const nodeLook = obj({ id: str, 'radius?': orNone(size), 'color?': orNone(color), 'title?': orNone(title) })
const edgeLook = obj({ id: str, 'width?': orNone(size), 'color?': orNone(color), 'title?': orNone(title) })
const item = Object.assign(want('must be a node id (a string) or an object {id, radius?, color?, title?}', (v, p) => typeof v === 'string' || (isPlain(v) && nodeLook(v, p) === undefined)), { ts: unionTs([str, nodeLook]) })
const pairs = listOf(tuple(str, str))
const ends = { path: str, 'id?': str, 'label?': str, 'ragged?': bool }
const toNode = obj({ node: str, zoom: num, 'ms?': size }), toPoint = obj({ x: num, y: num, zoom: num, 'ms?': size })
const flyTo = Object.assign(want('must be an object', (v, p) => isPlain(v) && (Object.hasOwn(v, 'node') ? toNode : toPoint)(v, p) === undefined),
  { ts: unionTs([toNode, toPoint]) })
export const SHAPES = {
  'g.addGraph': [['id', str]],
  'g.graphs': [],
  'g.count': [['graph', str], ['o?', obj({ 'version?': num })]],
  'g.addNodes': [['graph', str], ['nodes', listOf(obj({ id: str, 'labels?': listOf(str), 'props?': props }))]],
  'g.addEdges': [['graph', str], ['edges', listOf(obj({ id: str, src: str, tgt: str, 'label?': str, 'props?': props }))]],
  'g.removeNodes': [['graph', str], ['ids', listOf(str)]],
  'g.removeEdges': [['graph', str], ['ids', listOf(str)]],
  'g.setNodeProps': [['graph', str], ['patches', listOf(patch)]],
  'g.setEdgeProps': [['graph', str], ['patches', listOf(patch)]],
  'g.nodes': [['graph', str], ['o?', read]],
  'g.edges': [['graph', str], ['o?', read]],
  'g.neighbors': [['graph', str], ['id', str], ['o?', obj(page)]],
  'g.addHom': [['id', str], ['dom', str], ['cod', str], ['o?', obj({ 'from?': str })]],
  'g.mapNodes': [['hom', str], ['pairs', pairs]],
  'g.mapEdges': [['hom', str], ['pairs', pairs]],
  'g.homs': [],
  'g.mapOf': [['hom', str]],
  'g.checkHom': [['hom', str]],
  'g.undo': [['target?', target]],
  'g.history': [['target?', target]],
  'view.make': [['graph', str], ['o?', obj({ 'ids?': listOf(item), 'from?': viewId, 'version?': num, 'positions?': listOf(position), 'edges?': listOf(edgeLook) })]],
  'view.show': [['graph', str], ['ref', ref], ['ids', listOf(item)], ['o?', obj({ 'edges?': listOf(edgeLook) })]],
  'view.add': [['graph', str], ['ref', ref], ['ids', listOf(item)], ['o?', obj({ 'edges?': listOf(edgeLook) })]],
  'view.look': [['graph', str], ['ref', ref], ['o', obj({ 'nodes?': listOf(nodeLook), 'edges?': listOf(edgeLook) })]],
  'view.remove': [['graph', str], ['ref', ref], ['ids', listOf(str)]],
  'view.place': [['graph', str], ['ref', ref], ['rows', listOf(position)]],
  'view.layout': [['graph', str], ['ref', ref], ['o?', obj({ 'rounds?': num, 'keep?': bool, 'seed?': num })]],
  'view.refresh': [['graph', str], ['ref', ref]],
  'view.name': [['graph', str], ['name', str], ['view', viewId]],
  'view.drop': [['graph', str], ['name', str]],
  'view.of': [['graph', str], ['name', str], ['o?', obj({ 'version?': num })]],
  'view.names': [['graph?', str]],
  'view.get': [['graph', str], ['ref', ref]],
  'view.nodes': [['graph', str], ['ref', ref], ['o?', obj(page)]],
  'view.nodeLooks': [['graph', str], ['ref', ref], ['o?', obj(page)]],
  'view.edgeLooks': [['graph', str], ['ref', ref], ['o?', obj(page)]],
  'view.pages': [['graph', str]],
  'io.readCsv': [['path', str], ['o?', obj({ ...page, 'ragged?': bool })]],
  'io.importCsv': [['graph', str], ['o', obj({ 'nodes?': obj(ends), 'edges?': obj({ path: str, 'src?': str, 'tgt?': str, 'id?': str, 'label?': str, 'ragged?': bool }) })]],
  'cam.go': [['from', place], ['to', place]],
  'cam.fly': [['at', place], ['target', flyTo]],
  'cam.viewport': [['at', place]],
}
const placeOf = path => path.map(k => typeof k === 'number' ? `[${k}]` : /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`).join('')
function checkArgs(op, params, args) {
  let n = args.length
  while (n && args[n - 1] === undefined) n--
  if (n > params.length) throw new Error(params.length ? `${op} takes up to ${params.length} arguments, not ${n}` : `${op} takes no argument, not ${n}`)
  params.forEach(([name, check], i) => {
    const of = `argument ${i + 1} of ${op}`
    if (i >= n) { if (!name.endsWith('?')) throw new Error(`${of} is missing: it ${check.want}`); return }
    try { check(args[i], []) } catch (e) {
      if (!(e instanceof Bad)) throw e
      throw new Error(`${of}${e.path.length ? ` at ${placeOf(e.path)}` : ''} ${e.message}`)
    }
  })
}

// The look of an item after the fields that the agent gave (a nodeLook or an edgeLook of SHAPES): a field
// given as none goes, a field given with a value replaces the old one, and a field not given keeps the old one.
// old and the result are pairs in the order of fields (LOOK of store.mjs).
function lookOf(fields, old, given) {
  const was = new Map(old)
  return fields.flatMap(f => Object.hasOwn(given, f) ? (isNone(given[f]) ? [] : [[f, given[f]]]) : was.has(f) ? [[f, was.get(f)]] : [])
}
// Two items of one id in one op act as one, in their order.
const byItemId = items => { const m = new Map(); for (const it of items) m.set(it.id, { ...m.get(it.id), ...it }); return m }
// The looks of a new view, for makeView: each row ([id, x, y, look?]) keeps its look, and the items of the
// agent go over it. oldEdges: the edge looks of the old view, carried unless the agent gave the edge.
function looksOf(rows, nodeItems, edgeItems, oldEdges) {
  const given = byItemId(nodeItems), gave = byItemId(edgeItems)
  const ids = new Set(rows.map(row => row[0]))
  for (const id of given.keys()) if (!ids.has(id)) throw new Error(`look of node ${JSON.stringify(id)}, which is not in the view`)
  const before = new Map(oldEdges)
  return {
    looks: rows.map(row => [row[0], given.has(row[0]) ? lookOf(LOOK.node, row[3] ?? [], given.get(row[0])) : row[3] ?? []]).filter(([, l]) => l.length),
    edges: [...gave].map(([id, e]) => [id, lookOf(LOOK.edge, before.get(id) ?? [], e)]),
    carried: oldEdges.filter(([id]) => !gave.has(id)),
  }
}
const split = items => ({ ids: items.map(i => typeof i === 'string' ? i : i.id), looks: items.filter(i => typeof i !== 'string') })
// A look for the code of the sandbox: each field of the kind, as its value or none. This is the shape that a
// write takes (nodeLook, edgeLook), not an Option, so the code can write back a look that it read.
const lookOut = (fields, pairs) => { const m = new Map(pairs); return Object.fromEntries(fields.map(f => [f, m.has(f) ? m.get(f) : none])) }

// store: from openStore. cam: { pages, go, fly, viewport } from the page server (quiver.mjs); each row of pages has
// its graph, for the path of the row.
// until: the deadline of the run, for the ops that loop on the host. warn: gets each warning of the run (a view
// that does not match its graph), once for each view: makeOps is called once for each run. used: gets each graph
// that an op of the run names, for behind in the result of the run.
// committed: called after each commit of the store (the end of an outer task, and an undo), so that the pages move before the next op.
export function makeOps(store, cam, { until = Infinity, warn = () => {}, used = () => {}, committed = () => {} } = {}) {
  const s = store
  // A read of a view gives what it can, and the warnings of the view (store.mjs, mismatch). A view never changes,
  // so one check for each view in a run is enough, also for a paged read.
  const checked = new Set()
  const checkView = w => { if (!checked.has(w)) { checked.add(w); s.viewProblems(w).forEach(warn) } return w }
  // A view that this run made matched when it was made, and the commit checks each write after it. So it is not
  // checked again: in a loop of writes on a name, each write reads the view that the write before it made.
  const makeView = (graph, opts) => { const w = s.makeView(graph, opts); checked.add(w); return w }
  // The view of a ref: a name gives the view that it points to (or null when it has none), an id gives itself.
  const viewOfRef = (graph, r) => {
    if (typeof r === 'string') return s.viewOf(graph, r)
    const g = s.view(r).graph
    if (g !== graph) throw new Error(`view ${r} is a view of graph ${g}, not of ${graph}`)
    return r
  }
  // All rows of a view with their looks: [[id, x, y, look]].
  const rowsOf = w => { checkView(w); const looks = new Map(s.viewNodeLooks(w, ALL)); return s.viewNodes(w, ALL).map(row => [...row, looks.get(row[0]) ?? []]) }
  const mustHave = (graph, r, w) => { if (w == null) throw new Error(`no view named ${r} in graph ${graph}`); return w }
  // A write on a ref: f gets the rows of the old view ([[id, x, y, look]], x and y null for a node with no position),
  // the version of the new view, and all rows of the old view, and gives the rows of the new one. A name gives a view of the newest
  // version, with the old nodes that the newest version still has, and moves to it. An id keeps its version
  // and moves no name. The new view is made also when it has the same rows: its id is the result.
  // f changes no look: a node keeps the look that it had in the old view, and the looks of the old edges go to
  // the new view (makeView drops an edge that left). looks and edges: the items of the agent, merged over the
  // old looks (lookOf).
  const rewrite = (graph, r, f, { create = false, looks = [], edges = [] } = {}) => {
    const old = viewOfRef(graph, r)
    if (old == null && !create) mustHave(graph, r, old)
    const all = old == null ? [] : rowsOf(old)
    let rows = all, version
    if (typeof r === 'string') {
      const alive = new Set(s.present(graph, rows.map(row => row[0])))
      rows = rows.filter(row => alive.has(row[0]))
    } else version = s.view(old).version
    const next = f(rows, version, all)
    const had = new Map(all.map(row => [row[0], row[3]]))
    const w = makeView(graph, { ids: next.map(row => row[0]), version, positions: next.filter(row => row[1] != null),
      ...looksOf(next.map(row => [row[0], row[1], row[2], had.get(row[0]) ?? []]), looks, edges, old == null ? [] : s.viewEdgeLooks(old, ALL)) })
    if (typeof r === 'string') s.nameView(graph, r, w)
    return w
  }
  // A page reads only committed views: a cam op in a task would send the pages to the committed view, not to the writes of the
  // task, also for a name selector. So a cam op refuses to run while a task is open.
  const outside = op => { if (s.openTasks()) throw new Error(`${op} cannot run inside a task: a page reads only committed views, so call the cam op after the task ends`) }
  const ops = {
    begin: name => s.begin(name), commit: () => { s.commit(); if (!s.openTasks()) committed() }, rollback: () => s.rollback(),
    'g.addGraph': id => s.addGraph(id),
    'g.addNodes': (graph, nodes) => s.addNodes(graph, nodes),
    'g.addEdges': (graph, edges) => s.addEdges(graph, edges),
    'g.removeNodes': (graph, ids) => s.removeNodes(graph, ids),
    'g.removeEdges': (graph, ids) => s.removeEdges(graph, ids),
    'g.setNodeProps': (graph, patches) => s.setNodeProps(graph, patchesIn('node', patches)),
    'g.setEdgeProps': (graph, patches) => s.setEdgeProps(graph, patchesIn('edge', patches)),
    'g.addHom': (id, dom, cod, opts) => s.addHom(id, dom, cod, opts),
    'g.mapNodes': (hom, pairs) => s.mapNodes(hom, pairs),
    'g.mapEdges': (hom, pairs) => s.mapEdges(hom, pairs),
    'g.checkHom': hom => s.checkHom(hom),
    'g.graphs': () => s.graphs(),
    'g.homs': () => s.homs(),
    'g.mapOf': hom => s.mapOf(hom),
    'g.count': (graph, opts) => s.count(graph, opts),
    'g.nodes': (graph, opts) => paged('g.nodes', opts, o => s.nodes(graph, o), 'g.count gives the number of nodes of the graph'),
    'g.edges': (graph, opts) => paged('g.edges', opts, o => s.edges(graph, o), 'g.count gives the number of edges of the graph').map(edgeOut),
    'g.neighbors': (graph, id, opts) => paged('g.neighbors', opts, o => s.neighbors(graph, id, o)).map(edgeOut),
    'g.history': graph => s.history(graph).map(c => ({ ...c, undo: option(c.undo) })),
    'g.undo': graph => { const r = option(s.undo(graph)); committed(); return r },
    // The view ops. A view never changes: each write makes a new view (rewrite).
    // from copies the positions and the looks of a view, for the nodes and the edges of the new one.
    'view.make': (graph, { ids: items, from, version, positions = [], edges = [] } = {}) => {
      let { ids, looks } = items == null ? { looks: [] } : split(items)
      if (from == null) return makeView(graph, { ids, version, positions, ...looksOf((ids ?? []).map(id => [id]), looks, edges, []) })
      const source = s.view(from).graph
      if (source !== graph) throw new Error(`view ${from} is a view of graph ${source}, not of ${graph}`)
      ids ??= s.nodes(graph, { ...ALL, version }).map(n => n.id)
      const inView = new Set(ids)
      const prior = new Map(rowsOf(from).filter(r => inView.has(r[0])).map(r => [r[0], r]))
      const copied = [...prior.values()].filter(r => r[1] != null)
      const rows = ids.map(id => prior.get(id) ?? [id, null, null])
      return makeView(graph, { ids, version, positions: [...copied, ...positionRows(positions)], ...looksOf(rows, looks, edges, s.viewEdgeLooks(from, ALL)) })
    },
    // The positions and the looks of the nodes that stay are kept. makeView refuses an id that the version does not have.
    'view.show': (graph, r, items, { edges = [] } = {}) => {
      const { ids, looks } = split(items)
      return rewrite(graph, r, rows => {
        const at = new Map(rows.map(row => [row[0], row]))
        return [...new Set(ids)].map(id => at.get(id) ?? [id, null, null])
      }, { create: true, looks, edges })
    },
    'view.add': (graph, r, items, { edges = [] } = {}) => {
      const { ids, looks } = split(items)
      return rewrite(graph, r, rows => {
        const have = new Set(rows.map(row => row[0]))
        return [...rows, ...[...new Set(ids)].filter(id => !have.has(id)).map(id => [id, null, null])]
      }, { create: true, looks, edges })
    },
    // The looks of the items change, and the positions stay. On a name, the new view is of the newest version, as
    // for every write on a name: a node that the newest version does not have leaves. On an id, the nodes stay.
    'view.look': (graph, r, { nodes = [], edges = [] }) => rewrite(graph, r, rows => rows, { looks: nodes, edges }),
    // An id that the old view does not have is an error, as in view.place. A node that the newest version
    // removed is still in the old view, so its removal is not an error.
    'view.remove': (graph, r, ids) => rewrite(graph, r, (rows, version, all) => {
      const had = new Set(all.map(row => row[0]))
      const missing = ids.find(id => !had.has(id))
      if (missing != null) throw new Error(`node ${JSON.stringify(missing)} is not in the view`)
      const gone = new Set(ids)
      return rows.filter(row => !gone.has(row[0]))
    }),
    'view.place': (graph, r, rows) => rewrite(graph, r, old => {
      const placed = new Map(positionRows(rows).map(row => [row[0], row]))
      const inView = new Set(old.map(row => row[0]))
      for (const id of placed.keys()) if (!inView.has(id)) throw new Error(`position of node ${JSON.stringify(id)}, which is not in the view`)
      return old.map(row => placed.get(row[0]) ?? row)
    }),
    'view.layout': (graph, r, opts = {}) => rewrite(graph, r, (rows, version) => {
      const ids = rows.map(row => row[0])
      const edges = s.edgesAmong(graph, ids, { version })
      const fixed = new Map(opts.keep ? rows.filter(row => row[1] != null).map(row => [row[0], [row[1], row[2]]]) : [])
      const pos = forceLayout(ids, edges, { rounds: opts.rounds, seed: opts.seed, fixed, until })
      late(until, 'the layout (use fewer rounds)')
      return pos
    }),
    // A name: the nodes of its view that the newest version still has (rewrite). An id: the same, as a new view of the newest version.
    'view.refresh': (graph, r) => {
      if (typeof r === 'string') return rewrite(graph, r, rows => rows)
      const all = rowsOf(viewOfRef(graph, r))
      const alive = new Set(s.present(graph, all.map(row => row[0])))
      const rows = all.filter(row => alive.has(row[0]))
      return makeView(graph, { ids: rows.map(row => row[0]), positions: rows.filter(row => row[1] != null), ...looksOf(rows, [], [], s.viewEdgeLooks(viewOfRef(graph, r), ALL)) })
    },
    'view.name': (graph, name, view) => s.nameView(graph, name, view),
    'view.drop': (graph, name) => s.dropName(graph, name),
    'view.of': (graph, name, opts) => option(s.viewOf(graph, name, opts)),
    'view.names': graph => graph == null ? s.allNames() : s.names(graph).map(n => ({ graph, ...n })),
    'view.get': (graph, r) => s.view(checkView(mustHave(graph, r, viewOfRef(graph, r)))),
    'view.nodes': (graph, r, opts) => {
      const w = checkView(mustHave(graph, r, viewOfRef(graph, r)))
      return paged('view.nodes', opts, o => s.viewNodes(w, o), 'view.get(graph, ref).nodes gives the number of nodes of the view').map(([id, x, y]) => [id, x == null ? none : some({ x, y })])
    },
    'view.nodeLooks': (graph, r, opts) => {
      const w = checkView(mustHave(graph, r, viewOfRef(graph, r)))
      return paged('view.nodeLooks', opts, o => s.viewNodeLooks(w, o)).map(([id, l]) => [id, lookOut(LOOK.node, l)])
    },
    'view.edgeLooks': (graph, r, opts) => {
      const w = checkView(mustHave(graph, r, viewOfRef(graph, r)))
      return paged('view.edgeLooks', opts, o => s.viewEdgeLooks(w, o)).map(([id, l]) => [id, lookOut(LOOK.edge, l)])
    },
    'view.pages': graph => cam.pages(graph).map(placeOut),
    'io.readCsv': (path, opts) => readCsv(path, opts, until),
    // Many rows in one op: a row through the sandbox costs about 11 us with the boundary check (100k nodes built and
    // sent in one op, 2026-12-11, on one machine; another machine measured 16 us; about 5 to 10 us without the
    // check), and its memory is limited. The copy of the boundary counts in the limit of a step (2 s): 200000 rows
    // passed it on one machine, and 50000 rows of 40 props did not, so REFERENCE gives a number of values (runtime.mjs).
    'io.importCsv': async (graph, { nodes, edges } = {}) => {
      let n = 0, m = 0
      if (nodes) {
        const idCol = nodes.id ?? 'id', labelCol = nodes.label
        // An empty name is a name: a check for a value would read label: '' as no label column.
        for await (const batch of csvBatches(nodes.path, until, [idCol, labelCol].filter(c => c !== undefined), nodes.ragged)) {
          s.addNodes(graph, batch.map(r => {
            const { [idCol]: id, ...props } = r
            if (labelCol !== undefined) delete props[labelCol]
            return { id, labels: labelCol !== undefined && r[labelCol] ? [r[labelCol]] : [], props }
          }))
          n += batch.length
        }
      }
      if (edges) {
        const srcCol = edges.src ?? 'src', tgtCol = edges.tgt ?? 'tgt', idCol = edges.id, labelCol = edges.label
        for await (const batch of csvBatches(edges.path, until, [srcCol, tgtCol, idCol, labelCol].filter(c => c !== undefined), edges.ragged)) {
          s.addEdges(graph, batch.map((r, k) => {
            const props = { ...r }
            for (const c of [srcCol, tgtCol, idCol, labelCol]) if (c !== undefined) delete props[c]
            return { id: idCol !== undefined ? r[idCol] : `e${m + k}`, src: r[srcCol], tgt: r[tgtCol], ...(labelCol !== undefined && r[labelCol] ? { label: r[labelCol] } : {}), props }
          }))
          m += batch.length
        }
      }
      return { nodes: n, edges: m }
    },
    'cam.go': (from, to) => (outside('cam.go'), cam.go(parsePlace(from), parsePlace(to))),
    'cam.fly': (at, target) => (outside('cam.fly'), cam.fly(parsePlace(at), target)),
    'cam.viewport': at => (outside('cam.viewport'), cam.viewport(parsePlace(at))),
  }
  for (const [op, params] of Object.entries(SHAPES)) {
    const fn = ops[op]
    // g.undo names its graph in target: an undo that commits nothing (refused, or nothing to undo) still uses the graph.
    const named = params[0]?.[0].startsWith('graph') || op === 'g.undo'
    // A cam op names its graphs in its places: a go to another graph uses both graphs, so behind can name the page there.
    const places = params.flatMap(([, check], i) => check.place ? [i] : [])
    ops[op] = (...args) => {
      checkArgs(op, params, args)
      if (named && typeof args[0] === 'string') used(args[0])
      for (const i of places) used(parsePlace(args[i]).graph)
      return fn(...args)
    }
  }
  return ops
}

// The eDSL for the description of the run tool. Keep it short: it is in every session that has quiver.
// The signatures are edsl.d.ts, the file that a run with lang 'ts' is checked against, so they cannot disagree.
const TYPES = fs.readFileSync(new URL('./edsl.d.ts', import.meta.url), 'utf8').replace(/^[^\n]*\n/, '').trim()
export const REFERENCE = `The code is the body of a generator function, in strict mode. Get the result of an op with yield*: const n = yield* g.nodes('G'). A plain yield also runs the op. yield* a task. The code can run for 2 s between two ops, and the run for 120 s: build and send at most about 300000 values in one op (10000 rows of 30 props).
With lang 'ts' the code is TypeScript: the host checks it against the types below before the run (strict: an index of a list or a key of a map can be undefined, and an option that you give cannot be undefined, so leave it out), and a type error stops the run before any op. With lang 'js' (the default) no types are checked.
Writes must run in a task: yield* task('name', function* () { ... }). A task is one undo unit; a nested task joins the outer one; a task that throws rolls back.
The writes of a task run at its next read or at its end. So the error of a write (for example a missing node) comes from that read, or from the end of the task, and it drops every write since the last read. To catch the error of some writes and go on, put them in a nested task and catch that task. The start of a nested task also runs the writes kept before it, so a read just before the nested task keeps their errors out of that catch.
Values cross to the host as JSON. No value is null, with one exception: a store of 0.4 can hold a null inside a prop value, and an older version can hold a prop whose value is null. So can the newest version, when a session of 0.4 writes it while this session runs: the next open of the store removes such a prop. An op gives such a null as it is, and the run cannot return it or send it back: remove the key with {remove: [key]}, or return a part of the value. Otherwise: an absent value is some(value) or none (Option below), and some and none are defined. A field of a look is the exception: it is its value or none, in reads too, because a write takes that shape (Looks below). A trailing argument that you do not give is left out. A field that you do not give must not be in the object: an op refuses undefined at any depth, and null, Infinity, NaN, a function, a Set, a Map, other objects that are not plain and a value deeper than 500 levels, with the place of the value; so does the result of the run. An op also refuses a key that is not in its type, an argument of another shape, and an extra argument, with the place. At any depth, a key named toJSON or __proto__ is refused, and so is a string (a value or a key) with half of a character (a lone surrogate): do not cut a string with slice in the middle of an emoji. Data that an older version stored can hold such a key or string: an op gives it, and the run cannot send it back. A prop value that is exactly some(v) or none is refused: give v, or leave the key out. The types allow it, so a TypeScript run fails there at run time. A recursion deeper than about 600 levels of yield* (about 1300 levels of a plain function) throws InternalError: stack overflow: walk a deep graph with a loop and a list of the nodes to visit. A yield in the head of a for...of, as in for (const x of yield* op) or for (const e of Object.entries(yield* op)), stops the run before its first op with an InternalError (stack underflow or nip_catch), also in a function that is never called: write const xs = yield* op; for (const x of xs).
Each task makes a version of the graphs that it wrote. The reads give the latest version; g.nodes, g.edges and g.count take {version} to read an older one.
Graphs: ids are strings; parallel edges and self-loops are fine; a repeated id in g.removeNodes is fine. A patch cannot set and remove the same key. A where value matches a prop of the same JSON type and value: true does not match 1, and '1' does not match 1. A limit or an offset is an integer of 0 or more. With no limit, g.nodes, g.edges, g.neighbors and view.nodes give up to 1000 rows, and throw when there are more: give limit to read a page.
Words: a data graph holds facts: its nodes are things, and its edges are relations between them. A type graph is a graph too: its nodes are kinds of nodes (Person, District), and its edges are kinds of edges (Person -registered in-> District). A hom (homomorphism) maps the nodes and edges of one graph to another graph (Homomorphisms below). A typing of a data graph is a hom into a type graph: the kind of a node or an edge is its image, and a node or an edge that the hom does not map has no kind. Any graph can be a type graph, and a data graph can have more than one typing.
Homomorphisms: a map can be partial. A mapped edge must go to an edge whose ends are the images of its ends, or the task rolls back. A hom stays on the versions of dom and cod at the end of its task: later writes to the graphs do not change it. For newer versions, make a new hom ({from} copies the map). In the task that makes a hom, the versions of g.checkHom are final only at the end of the task.
Undo: g.undo (outside a task) takes back the last task of this session, or with a graph or {hom: id} the last task that wrote it, also of an ended session. An undo is a new version, listed by g.history. It is refused when a later task wrote another graph or hom of that task. A task that only makes views changes no graph: g.history() does not list it, g.undo() does not take it back, and its views stay. The copy of a store of 0.2 is not taken back. Nor is the first open of 0.4, which made a view named main of each graph that had positions, or an open of 0.5 that removed the null props of 0.4 ("remove the null props of 0.4" in g.history): an undo of such a graph stops there, also for the tasks before it.
Views: a page shows a view, never the whole graph. A view is a subgraph with positions, pinned to a version of its graph, and it never changes: each write gives a new view. It shows the edges of that version whose two ends are in it. Work on a view name, as the human does: with a name as ref, view.show, view.add, view.look, view.remove, view.place, view.layout and view.refresh make a view of the newest version, with the nodes of the old view that the newest version still has, and move the name to it. Each page of the name at the old view goes to the new view (see Pages). view.show and view.add make a name that does not exist. view.remove refuses a node that the view does not have. A view id as ref works as a detached HEAD of git: the new view keeps the version of that view, and no name moves (view.name moves a name to it later). view.refresh is the exception: on an id too, it makes a view of the newest version. Use an id only when the work needs an older version, or a view that no page shows yet. Each write gives the id of the new view, and needs a task. view.make makes a view with no name: with no ids it takes all nodes; with no version it is pinned to the newest version of the graph; from copies the positions and the looks of a view. view.drop removes a name: its views stay, and g.undo(graph) gives the name back. view.names() lists the names of all graphs. view.pages: see Pages. All views of a graph use the coordinates of the graph: view.layout starts each layout around the origin, and its size grows with the number of nodes (a side of about 10 × √n), so two layouts overlap but do not cover the same area. keep holds placed nodes where they are. The layout stops at the deadline of the run: 120 s. A name is 1 to 64 letters, digits, "_" or "-", and not "v". A move of a name is a write of the graph, so g.undo(graph) moves it back, to a new view id: a copy of the older view, with the same nodes, positions, looks and version. In view.get, version is the version of the graph that the view shows, and made is the commit that made the view, which g.history() does not list when its task only made views.
Looks: a view holds a look for each node and edge that has one: a radius, a color and a title for a node, and a width, a color and a title for an edge. A radius and a width are in the units of the view, so they grow when the human zooms in. A color is #rgb, #rrggbb or #rrggbbaa. With no look, the page draws a node as a point in the color of its first label, with its id, and an edge as a line. The page draws the edges between the same two nodes side by side, and an edge from a node to itself as a drop out of the node, in the widest free angle around it, that grows with the radius. Each parallel edge, each loop, each edge that has a look and each edge that ends at a node with a radius stops a few px before the rim of each node; only a plain edge alone between two nodes with no radius goes from center to center. A radius or a width of 0 draws 1 CSS px: a disc of radius 1 px, a stroke 1 px wide. The page hides such an edge when it would show less than 6 px, and draws a short mark across the line between the two nodes. Between two nodes that touch or overlap, a straight edge, and a parallel edge in a group with no width, hide at every zoom; a parallel edge in a group with widths bends by those widths and can show. When the view is close, the mark shows the title of the edge when one edge hides and it has a title, and else +N (the number of hidden edges between the two nodes). view.make, view.show and view.add take {id, ...look} in place of an id, and {edges: [{id, ...look}]}; view.look changes the looks of items that are in the view. A field that you leave out keeps its value, and none removes it. A write on a view keeps the looks of the nodes and edges that stay; an edge that leaves the view, or that the newest version does not have, loses its look. A look of an item that is not in the view is refused. A view that a task makes after a write of its graph is pinned to the version of the task, so a later write of the same task must keep it whole: the task fails at its end when that write removes a node of the view, or removes or replaces the edge of an edge look of the view so that the edge is gone or has an end outside the view, also for a look that a write on a view carried from the old view. A view that a task makes before its first write of the graph is pinned to the version before the task, and the later writes do not change it. view.nodeLooks and view.edgeLooks give the items that have a look, with each field as its value or none: the shape that a write takes, so view.look(graph, ref, {nodes: [{id, ...look}]}) writes back a look that you read. The title of a node replaces its id on the page; the title of an edge shows at its middle when the view is close.
Files: with no edge id column, the edge ids are e0, e1, ...: a second such import into the same graph fails. The paths are read with the file access of this session, and must be regular files. readCsv reads only the rows that offset and limit need. importCsv refuses a column name (id, src, tgt, label) that the header does not have. Both CSV ops refuse a row with another number of fields than the header, with its line in the file; ragged: true reads a missing field as '' and drops an extra one. Only an empty line is skipped: a line "" is a row. A quote that is not closed is refused, with its line. A column name that comes again gets a number (k, k (2)), and importCsv refuses such a name as a column that it reads. A column named toJSON or __proto__ is refused. The CSV ops stop at the deadline of the run.
Pages: the URL of a page is the fact: the page shows the view of its URL, a view name and a view id (/g/city/main/:12), or a view id alone (/g/city/:12). When a name moves from a view to another, each page of that name at the old view goes to the new view, and the other pages stay. A Back that the human pressed shows an older view: it changes no graph and no name. Start each write from the newest view of a name (the name as ref). Start from an older view only when the user names its id, as in "I am at :12, start from here": words such as "here" or "what I see" do not name a view. Then make the new view from that view id, and move the name to it with view.name, as git revert does: the user asked to go on from there, and g.undo(graph) moves the name back. view.pages(graph) gives one row for each place that has an open page: {path, name, view, newest, pages}. path is the place in the form that a cam op takes. name is none for a page of one view. newest is the newest view of the name, or none when the name was dropped. For a page of one view, newest comes from the name that moved away from that view last: the view of that name now, or none when that name was dropped. When no name moved away from the view, newest is the view itself. pages is the number of pages at that place. When a page of a graph that the run used is not at its newest view, the result of the run has behind: the rows of view.pages, each with its graph, where newest is not some(view). With no such page, the result has no behind key. When the result has behind, tell the user which page is not at the newest view, and give the URL of the name (the view tool with name gives it). For a row with no name, give the URL of its newest view (the view tool with view). When newest is none, the name was dropped and no newer view exists: tell the user so, and give no URL. Move the page with cam.go only when the user agrees. A cam op names a place with the path of its page URL after the session id, without the token: /g/<graph>/<name> (each page of the name, at any view), /g/<graph>/<name>/:<id> (the pages of the name at that view), or /g/<graph>/:<id> (the pages of that view with no name). When the user gives a page URL, take the part from /g/ to the ?. cam.go(from, to) sends the pages of from to the place to, in the same graph or in another graph: /g/<graph>/<name> is the newest view of the name. It pushes a new history entry, so Back returns, and it gives the number of pages that it sent. The camera does not move at a go (a page that shows no node fits the new view), and the graphs of a session do not share coordinates: after a go to another graph, use cam.fly to show the part that the user must see. cam.fly(at, target) moves the camera of the pages of at to an absolute target: {x, y, zoom}, or {node, zoom}, where each page goes to the position of the node in its own view. zoom is the zoom of the camera (cam.viewport gives the zoom now). A page plays the flies one after another, each in target.ms milliseconds (700 by default; 0 jumps), so a run can show a path with the camera. A pan or zoom of the human stops the flies that wait. cam.viewport(at) gives the newest viewport of those pages, or none. The human can pan and zoom.
A run that fails gives {error, committed, rolledBack, logs}, also when the type check fails: committed lists the tasks of the run that ended before the error, and they stay; rolledBack lists the open tasks that the error took back.
The writes keep each view in step with its version, but a store that an older version or another program wrote can break that. An op that reads a view (view.get, view.nodes, view.nodeLooks, view.edgeLooks, and each write on a view, which reads the old view) then gives what it can read, and the result of the run, also of a failed run, gets warnings: a list of lines before logs, one for each kind of problem of each view (a node or an edge look that the version of the view does not have, an edge look with an end outside the view), with the first 5 ids. The page of the view shows a "!". A run with no such problem has no warnings key. Decide with the user what to do: view.refresh on a name makes a view with only the nodes and the looks that the newest version has.
log(...values) adds a line to the result, and shows each value as it is (undefined, NaN, a Set), to a depth of 100 levels: it is not a boundary. return gives the result.
Types:
${TYPES}`
