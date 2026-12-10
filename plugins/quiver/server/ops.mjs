// The ops of the eDSL: each op is an async host function that the code in the sandbox yields.
// The names here are the eDSL: g.* for graphs and homs, io.* for files, cam.* for the page camera.
// A change of a name changes the language that the agent writes, so change REFERENCE with it.
import fs from 'node:fs'

const lateError = what => new Error(`${what} passed the deadline of the run`)
const late = (until, what) => { if (Date.now() > until) throw lateError(what) }
const CSV_LATE = 'the CSV read (read a part with io.readCsv {offset, limit}, or split the file)'

// RFC 4180: fields in double quotes can hold commas, quotes ("") and line breaks.
// A parser that takes the text in chunks: a field, a "" or a CRLF can cross the end of a chunk.
function csvParser() {
  let row = [], field = '', quoted = false, quote = false, cr = false, first = true
  const end = rows => { row.push(field); field = ''; if (row.length > 1 || row[0] !== '') rows.push(row); row = [] }
  return {
    feed(text) {
      const rows = []
      for (let i = 0; i < text.length; i++) {
        let c = text[i]
        if (first) { first = false; if (c === '\ufeff') continue }  // a byte order mark
        if (cr) { cr = false; if (c === '\n') continue }
        if (quote) { quote = false; if (c === '"') { field += '"'; continue } quoted = false }
        if (quoted) { if (c === '"') quote = true; else field += c; continue }
        if (c === '"') quoted = true
        else if (c === ',') { row.push(field); field = '' }
        else if (c === '\n' || c === '\r') { cr = c === '\r'; end(rows) }
        else field += c
      }
      return rows
    },
    end() { const rows = []; if (field !== '' || row.length) end(rows); return rows },
  }
}

export function parseCsv(text) {
  const p = csvParser()
  return [...p.feed(text), ...p.end()]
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
  yield* p.end()
}

// The rows of a CSV file with a header line, as objects.
async function readCsv(path, { limit = Infinity, offset = 0 } = {}, until = Infinity) {
  const out = []
  let head = null, skip = offset
  if (limit <= 0) return out
  for await (const r of csvRows(path, until)) {
    if (!head) { head = r; continue }
    if (skip > 0) { skip--; continue }
    out.push(Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])))
    if (out.length >= limit) break
  }
  return out
}

// The rows of a CSV file with a header line, as objects, in batches of `size`.
async function* csvBatches(path, until, size = 5000) {
  let head = null, batch = []
  for await (const r of csvRows(path, until)) {
    if (!head) { head = r; continue }
    batch.push(Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])))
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

// store: from openStore. cam: { fly(graph, target), viewport(graph) } from the page server.
// until: the deadline of the run, for the ops that loop on the host.
export function makeOps(store, cam, { until = Infinity } = {}) {
  const s = store
  return {
    begin: name => s.begin(name), commit: () => s.commit(), rollback: () => s.rollback(),
    'g.addGraph': id => s.addGraph(id),
    'g.addNodes': (graph, nodes) => s.addNodes(graph, nodes),
    'g.addEdges': (graph, edges) => s.addEdges(graph, edges),
    'g.removeNodes': (graph, ids) => s.removeNodes(graph, ids),
    'g.removeEdges': (graph, ids) => s.removeEdges(graph, ids),
    'g.setNodeProps': (graph, patches) => s.setNodeProps(graph, patches),
    'g.setEdgeProps': (graph, patches) => s.setEdgeProps(graph, patches),
    'g.addHom': (id, dom, cod, opts) => s.addHom(id, dom, cod, opts),
    'g.mapNodes': (hom, pairs) => s.mapNodes(hom, pairs),
    'g.mapEdges': (hom, pairs) => s.mapEdges(hom, pairs),
    'g.checkHom': hom => s.checkHom(hom),
    'g.graphs': () => s.graphs(),
    'g.homs': () => s.homs(),
    'g.mapOf': hom => s.mapOf(hom),
    'g.count': (graph, opts) => s.count(graph, opts),
    'g.nodes': (graph, opts) => s.nodes(graph, opts),
    'g.edges': (graph, opts) => s.edges(graph, opts),
    'g.neighbors': (graph, id, opts) => s.neighbors(graph, id, opts),
    'g.history': graph => s.history(graph),
    'g.undo': graph => s.undo(graph),
    'g.layout': (graph, opts = {}) => {
      const ids = s.nodes(graph, ALL).map(n => n.id)
      const fixed = new Map(opts.keep ? s.positions(graph).filter(([, px, py]) => px != null && py != null).map(([id, px, py]) => [id, [px, py]]) : [])
      const pos = forceLayout(ids, s.edges(graph, ALL).map(e => [e.src, e.tgt]), { rounds: opts.rounds, seed: opts.seed, fixed, until })
      late(until, 'the layout (use fewer rounds)')
      s.setPositions(graph, pos)
      return { nodes: pos.length }
    },
    'g.setPositions': (graph, rows) => s.setPositions(graph, rows),
    'io.readCsv': (path, opts) => readCsv(path, opts, until),
    // Many rows in one op: a row through the sandbox costs about 17 us (plan 024), and its memory is limited.
    'io.importCsv': async (graph, { nodes, edges } = {}) => {
      let n = 0, m = 0
      if (nodes) {
        const idCol = nodes.id ?? 'id', labelCol = nodes.label
        for await (const batch of csvBatches(nodes.path, until)) {
          s.addNodes(graph, batch.map(r => {
            const { [idCol]: id, ...props } = r
            if (labelCol) delete props[labelCol]
            return { id, labels: labelCol && r[labelCol] ? [r[labelCol]] : [], props }
          }))
          n += batch.length
        }
      }
      if (edges) {
        const srcCol = edges.src ?? 'src', tgtCol = edges.tgt ?? 'tgt', idCol = edges.id, labelCol = edges.label
        for await (const batch of csvBatches(edges.path, until)) {
          s.addEdges(graph, batch.map((r, k) => {
            const props = { ...r }
            for (const c of [srcCol, tgtCol, idCol, labelCol]) if (c) delete props[c]
            return { id: idCol ? r[idCol] : `e${m + k}`, src: r[srcCol], tgt: r[tgtCol], label: labelCol ? r[labelCol] || null : null, props }
          }))
          m += batch.length
        }
      }
      return { nodes: n, edges: m }
    },
    'cam.fly': (graph, target) => cam.fly(graph, target),
    'cam.viewport': graph => cam.viewport(graph),
  }
}

// The eDSL for the description of the run tool. Keep it short: it is in every session that has quiver.
export const REFERENCE = `The code is the body of a generator function. Yield each op; yield* a task.
Writes must run in a task: yield* task('name', function* () { ... }). A task is one undo unit; a nested task joins the outer one; a task that throws rolls back.
The writes of a task run at its next read or at its end. So the error of a write (for example a missing node) comes from that read, or from the end of the task, and it drops every write since the last read. To catch the error of some writes and go on, put them in a nested task and catch that task. The start of a nested task also runs the writes kept before it, so a read just before the nested task keeps their errors out of that catch.
Each task makes a version of the graphs that it wrote. The reads give the latest version; g.nodes, g.edges and g.count take {version} to read an older one.
Graphs and homomorphisms:
  g.addGraph(id) g.graphs() g.count(graph, {version?}) -> {nodes, edges}
  g.addNodes(graph, [{id, labels?: [..], props?: {..}}]) g.addEdges(graph, [{id, src, tgt, label?, props?}])  (ids are strings; parallel edges and self-loops are fine)
  g.removeNodes(graph, ids) (also their edges; a repeated id is fine) g.removeEdges(graph, ids)
  g.setNodeProps(graph, [[id, {key: value | null}]]) g.setEdgeProps(graph, [[id, {...}]])
  g.nodes(graph, {label?, where?: {key: value}, limit? = 1000, offset?, version?}) g.edges(graph, {...same}) g.neighbors(graph, id, {limit?, offset?})
  g.addHom(id, dom, cod, {from?: an older hom whose map is copied}) g.mapNodes(hom, [[from, to]]) g.mapEdges(hom, [[from, to]]) g.homs() g.mapOf(hom)
  g.checkHom(hom) -> {unmappedNodes, unmappedEdges, broken, dom: {graph, version, head}, cod: {...}} (in the task that makes the hom, the versions are final only at the end of the task)
    A map can be partial. A mapped edge must go to an edge whose ends are the images of its ends, or the task rolls back.
    A hom stays on the versions of dom and cod at the end of its task: later writes to the graphs do not change it. For newer versions, make a new hom ({from} copies the map).
  g.layout(graph, {rounds? = 200, keep?: true to keep placed nodes}) (it stops at the deadline of the run: 120 s) g.setPositions(graph, [[id, x, y]])  (the page draws x and y)
  g.undo(graph? | {hom}) (outside a task) takes back the last task of this session, or with a graph or {hom: id} the last task that wrote it, also of an ended session.
    An undo is a new version: g.history(graph? | {hom}) -> [{version, name, undo?, undone}]. It is refused when a later task wrote another graph or hom of that task. The copy of a store of 0.2 is not taken back.
Files: io.readCsv(path, {limit?, offset?}) -> [{column: value}]  io.importCsv(graph, {nodes?: {path, id? = 'id', label?}, edges?: {path, src? = 'src', tgt? = 'tgt', id?, label?}})
  With no edge id column, the edge ids are e0, e1, ...: a second such import into the same graph fails. The paths are read with the file access of this session, and must be regular files. readCsv reads only the rows that offset and limit need. The CSV ops stop at the deadline of the run.
Camera of the page: cam.fly(graph, {node} | {x, y, zoom?}) cam.viewport(graph) -> {x, y, zoom, width, height}: width and height are 0 when no page shows the graph (no page is open, or it did not draw the graph yet). The human can pan and zoom.
log(...values) adds a line to the result. return gives the result.`
