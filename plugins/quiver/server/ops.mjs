// The ops of the eDSL: each op is an async host function that the code in the sandbox yields.
// The names here are the eDSL: g.* for graphs and homs, io.* for files, cam.* for the page camera.
// A change of a name changes the language that the agent writes, so change reference.mjs with it.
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
// A regular file only, as reference.mjs says.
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

// A force layout: springs on edges, repulsion between each two nodes through a tree of cells (Barnes-Hut), and a
// pull to the center. A round costs about n * log(n) + m, so it is usable for tens of thousands of nodes, not for
// millions.
// until: a time (ms) after which the layout throws. The layout runs on the host, out of reach of the deadline of the sandbox.
export function forceLayout(ids, edges, { rounds = 200, seed = 1, fixed = new Map(), until = Infinity } = {}) {
  const n = ids.length, index = new Map(ids.map((id, i) => [id, i]))
  const x = new Float64Array(n), y = new Float64Array(n), free = new Uint8Array(n)
  let s = seed >>> 0
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const side = Math.sqrt(n) * 10
  const L = 10
  for (let i = 0; i < n; i++) { const f = fixed.get(ids[i]); if (f) { x[i] = f[0]; y[i] = f[1] } else free[i] = 1 }
  const ea = new Int32Array(edges.length), eb = new Int32Array(edges.length)
  let pairs = 0
  for (const [from, to] of edges) { const a = index.get(from), b = index.get(to); if (a !== undefined && b !== undefined && a !== b) { ea[pairs] = a; eb[pairs++] = b } }
  // The center, and the disc of the layout around it. With no fixed node: the origin, and a disc with one node for
  // each L * L. With fixed nodes: their middle, and the larger of that disc and a disc for the fixed nodes. Half of
  // an even disc is nearer to its center than its radius / √2, so the disc for the fixed nodes has √2 * (the
  // median of their distances from the middle) as its radius. These are medians, not means: one fixed node far from
  // the others sets a mean, and it moves a median by one place in the sorted list at most. disc: the square of the
  // radius.
  const held = []
  for (let i = 0; i < n; i++) if (!free[i]) held.push(i)
  const median = list => list.sort((a, b) => a - b)[(list.length - 1) >> 1]
  // The middle is the fixed node nearest to the medians of x and of y. The medians alone can be a position far
  // from every fixed node: for two fixed nodes they are the smaller x and the smaller y.
  let gx = 0, gy = 0
  if (held.length) {
    const midX = median(held.map(i => x[i])), midY = median(held.map(i => y[i]))
    let best = Infinity
    for (const i of held) { const d = (x[i] - midX) ** 2 + (y[i] - midY) ** 2; if (d < best) { best = d; gx = x[i]; gy = y[i] } }
  }
  const disc = Math.max(n * L * L / Math.PI, held.length ? 2 * median(held.map(i => (x[i] - gx) ** 2 + (y[i] - gy) ** 2)) : 0)
  // The start. A free node that a path of edges joins to a fixed node is tied. It starts at the mean of the nodes
  // of its edges that are one edge nearer to a fixed node: a round moves a node by a limited distance, so from the
  // center it cannot come to a fixed node that is far away. The other free nodes start in a square around the
  // center.
  // next: for each node, where the nodes of its edges start in near.
  const next = new Int32Array(n + 1)
  for (let e = 0; e < pairs; e++) { next[ea[e] + 1]++; next[eb[e] + 1]++ }
  for (let i = 0; i < n; i++) next[i + 1] += next[i]
  const near = new Int32Array(2 * pairs), at = next.slice(0, n)
  for (let e = 0; e < pairs; e++) { near[at[ea[e]]++] = eb[e]; near[at[eb[e]]++] = ea[e] }
  // step: the number of edges on a shortest path to a fixed node, and -1 for a node with no such path.
  const step = Int32Array.from(free, f => -f), order = new Int32Array(n)
  order.set(held)
  let tail = held.length
  for (let head = 0; head < tail; head++) {
    const i = order[head]
    if (free[i]) {
      let sx = 0, sy = 0, count = 0
      for (let a = next[i]; a < next[i + 1]; a++) { const j = near[a]; if (step[j] === step[i] - 1) { sx += x[j]; sy += y[j]; count++ } }
      x[i] = sx / count + (rnd() - 0.5) * L; y[i] = sy / count + (rnd() - 0.5) * L
    }
    for (let a = next[i]; a < next[i + 1]; a++) { const j = near[a]; if (step[j] < 0) { step[j] = step[i] + 1; order[tail++] = j } }
  }
  for (let i = 0; i < n; i++) if (step[i] < 0) { x[i] = gx + (rnd() - 0.5) * side; y[i] = gy + (rnd() - 0.5) * side }
  // The forces, with d the distance between two nodes: a repulsion of L * L / d between each two nodes, at every
  // distance, and an attraction of d * d / L along each edge. A repulsion with a largest distance cannot balance
  // the edges of a dense graph: they pull the nodes onto each other (#214).
  // The gravity pulls each node to the center with gravity * (its distance): nodes with no edge would leave without
  // it. In the plane, the repulsion of n nodes in an even disc of radius R is n * L * L / (R * R) * (the distance
  // from the center) inside the disc, and n * L * L / (the distance) outside it. The gravity has that size inside
  // the disc, so it holds the disc as it is: with no fixed node the gravity is PI, and nodes with no edge come to
  // rest about L apart.
  // A node that is not tied always has the gravity PI, so it stays around the center, also when the fixed nodes
  // are far apart. Fixed nodes that are closer together than L push it out of their area, to at most about
  // √(n / PI) * L from the center.
  // A tied node has the gravity of the disc, and outside the disc only as much as the repulsion of the disc: its
  // edge can hold it beside a fixed node that is far from the others.
  const gravity = n ? n * L * L / disc : 0
  // THETA: a cell of the tree acts as one mass at its centroid for a node that is farther from the centroid than
  // (the width of the cell) / THETA, and farther from the middle of the cell than 3 / 4 of its width on one axis. A
  // larger THETA is faster and less exact. The second condition is for a cell above DEEP that has most of its mass
  // at one side: a node in the cell or just outside it is far from the centroid, and as one mass the cell would
  // hide the repulsion of the nodes beside that node. They would come to rest on each other.
  const THETA = 1.2
  // DEEP: a cell at this depth keeps the nodes that come to it as one mass, so nodes at one position end the walk.
  // Its width is the width of all positions / 2 ** DEEP. So in a view that is more than about 1e10 units across,
  // nodes that are some units apart can be in one such cell, and they do not part.
  const DEEP = 32
  const dx = new Float64Array(n), dy = new Float64Array(n)
  // The tree of a round (Barnes-Hut), in arrays that all rounds share. The arrays grow: two nodes that are close
  // to each other and far from the others make a cell for each level down to the level that parts them.
  // kid: the 4 cells in a cell, -1 for none. one: the node of a cell with one node, else -1, also for a cell at DEEP
  // with more nodes. mx, my, half: the middle of the cell and half of its width. cx, cy: the sum of the positions in
  // the cell, and then its centroid. far: (the width / THETA) squared.
  let size = 2 * n + 64, cells = 0
  let kid = new Int32Array(size * 4), one = new Int32Array(size), mass = new Float64Array(size)
  let cx = new Float64Array(size), cy = new Float64Array(size), mx = new Float64Array(size), my = new Float64Array(size)
  let half = new Float64Array(size), far = new Float64Array(size)
  const more = (old, length) => { const a = new old.constructor(length); a.set(old); return a }
  const cellAt = (h, px, py) => {
    if (cells === size) {
      size *= 2
      kid = more(kid, size * 4); one = more(one, size); mass = more(mass, size); cx = more(cx, size); cy = more(cy, size)
      mx = more(mx, size); my = more(my, size); half = more(half, size); far = more(far, size)
    }
    const c = cells++
    kid[4 * c] = kid[4 * c + 1] = kid[4 * c + 2] = kid[4 * c + 3] = -1
    mass[c] = 0; cx[c] = 0; cy[c] = 0; half[c] = h; mx[c] = px; my[c] = py; one[c] = -1
    return c
  }
  const child = (c, px, py) => {
    const q = (px > mx[c] ? 1 : 0) + (py > my[c] ? 2 : 0)
    if (kid[4 * c + q] < 0) { const h = half[c] / 2, k = cellAt(h, mx[c] + (q & 1 ? h : -h), my[c] + (q & 2 ? h : -h)); kid[4 * c + q] = k }
    return kid[4 * c + q]
  }
  // The walk keeps at most 3 cells for each level above the cell that it reads, and 4 for that cell.
  const stack = new Int32Array(3 * DEEP + 8)
  for (let r = 0; r < rounds; r++) {
    if (Date.now() > until) throw new Error(`the layout passed the deadline of the run after ${r} rounds: use fewer rounds`)
    const temp = side * 0.1 * (1 - r / rounds) + 0.5
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (let i = 0; i < n; i++) { if (x[i] < x0) x0 = x[i]; if (x[i] > x1) x1 = x[i]; if (y[i] < y0) y0 = y[i]; if (y[i] > y1) y1 = y[i] }
    cells = 0
    if (n) cellAt(Math.max(x1 - x0, y1 - y0) / 2 + 1e-9, (x0 + x1) / 2, (y0 + y1) / 2)
    for (let i = 0; i < n; i++) {
      let c = 0
      for (let depth = 0; ; depth++) {
        mass[c]++; cx[c] += x[i]; cy[c] += y[i]
        if (mass[c] === 1) { one[c] = i; break }
        if (depth === DEEP) { one[c] = -1; break }
        if (one[c] >= 0) { const j = one[c], k = child(c, x[j], y[j]); one[c] = -1; mass[k] = 1; cx[k] = x[j]; cy[k] = y[j]; one[k] = j }
        c = child(c, x[i], y[i])
      }
    }
    for (let c = 0; c < cells; c++) { cx[c] /= mass[c]; cy[c] /= mass[c]; far[c] = 4 * half[c] * half[c] / (THETA * THETA) }
    for (let i = 0; i < n; i++) {
      if (!free[i]) continue
      const xi = x[i], yi = y[i]
      const out = (gx - xi) ** 2 + (gy - yi) ** 2, pull = step[i] < 0 ? Math.PI : out > disc ? gravity * disc / out : gravity
      let fx = (gx - xi) * pull, fy = (gy - yi) * pull, sp = 0
      stack[sp++] = 0
      while (sp) {
        const c = stack[--sp]
        if (one[c] === i) continue
        let ex = xi - cx[c], ey = yi - cy[c], d2 = ex * ex + ey * ey
        const k0 = kid[4 * c], k1 = kid[4 * c + 1], k2 = kid[4 * c + 2], k3 = kid[4 * c + 3]
        // One mass: a cell that is far and that the node is not in or near, a cell with one node, and a cell at
        // DEEP (no cell in it).
        if ((far[c] < d2 && (Math.abs(xi - mx[c]) > 1.5 * half[c] || Math.abs(yi - my[c]) > 1.5 * half[c])) || one[c] >= 0 || (k0 & k1 & k2 & k3) < 0) {
          if (d2 < 1e-6) { ex = rnd() - 0.5; ey = rnd() - 0.5; d2 = 0.01 }
          const f = mass[c] * (L * L) / d2
          fx += ex * f; fy += ey * f
        } else { if (k0 >= 0) stack[sp++] = k0; if (k1 >= 0) stack[sp++] = k1; if (k2 >= 0) stack[sp++] = k2; if (k3 >= 0) stack[sp++] = k3 }
      }
      dx[i] = fx; dy[i] = fy
    }
    for (let e = 0; e < pairs; e++) {
      const a = ea[e], b = eb[e], ex = x[a] - x[b], ey = y[a] - y[b], f = (Math.sqrt(ex * ex + ey * ey) || 0.01) / L
      dx[a] -= ex * f; dy[a] -= ey * f; dx[b] += ex * f; dy[b] += ey * f
    }
    for (let i = 0; i < n; i++) {
      if (!free[i]) continue
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i])
      if (d > 0) { const k = Math.min(d, temp) / d; x[i] += dx[i] * k; y[i] += dy[i] * k }
    }
  }
  // A fixed node keeps the position that the caller gave, with each digit.
  return ids.map((id, i) => free[i] ? [id, hundredth(x[i]), hundredth(y[i])] : [id, x[i], y[i]])
}

const hundredth = v => Math.round(v * 100) / 100
const middle = points => [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length]
const cross = (ax, ay, bx, by) => ax * by - ay * bx

// The convex hull of points [x, y], counterclockwise from the point with the smallest x (and of these, the smallest
// y). One corner for points at one position, and two for points on a line.
function hull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]).filter((p, i, all) => !i || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1])
  if (sorted.length < 3) return sorted
  const half = list => {
    const out = []
    for (const p of list) {
      while (out.length > 1) {
        const a = out.at(-2), b = out.at(-1)
        if (cross(b[0] - a[0], b[1] - a[1], p[0] - a[0], p[1] - a[1]) > 0) break
        out.pop()
      }
      out.push(p)
    }
    return out.slice(0, -1)
  }
  return [...half(sorted), ...half(sorted.reverse())]
}
// Two corners give two opposite sides, so that a segment has an outer normal on each side of it.
const sidesOf = corners => corners.length < 2 ? [] : corners.map(([x, y], i) => { const [nx, ny] = corners[(i + 1) % corners.length]; return [nx - x, ny - y] })
// Not below 0: the rounding of the sum can give a small negative area for points almost on a line, and the caller
// takes the square root.
const areaOf = corners => Math.max(0, corners.reduce((sum, [x, y], i) => { const [nx, ny] = corners[(i + 1) % corners.length]; return sum + cross(x, y, nx, ny) }, 0) / 2)
// The Minkowski sum of two hulls: its sides are the sides of both, in the order of their directions. The sum starts at
// the sum of the two first corners, so the order must be the order of hull: from just after straight down, the sides
// that go to the right, then the ones that go back, and straight down last.
const direction = ([x, y]) => x > 0 || x === 0 && y > 0 ? Math.atan2(y, x) : Math.atan2(-y, -x) + Math.PI
function minkowskiSum(a, b) {
  let x = a[0][0] + b[0][0], y = a[0][1] + b[0][1]
  const sides = [...sidesOf(a), ...sidesOf(b)].sort((s, t) => direction(s) - direction(t))
  return [[x, y], ...sides.slice(0, -1).map(([dx, dy]) => [x += dx, y += dy])]
}

// The point nearest to want that is gap outside a convex polygon. want must be in the polygon or on its boundary: then
// the nearest side is the one whose line is nearest. The polygon can have no area, or one corner: a corner has no side,
// and each direction is an outer normal of it.
function nearestOutside(corners, want, gap) {
  const sides = sidesOf(corners).map(([dx, dy], i) => {
    const length = Math.hypot(dx, dy)
    return { depth: cross(dx, dy, want[0] - corners[i][0], want[1] - corners[i][1]) / length, normal: [dy / length, -dx / length] }
  })
  const { depth, normal } = sides.reduce((a, b) => (b.depth < a.depth ? b : a), sides[0] ?? { depth: 0, normal: [1, 0] })
  return [want[0] + normal[0] * (depth + gap), want[1] + normal[1] * (depth + gap)]
}

// The gap between the new nodes and the placed nodes in layoutBeside. GAP_MIN: a little more than the 7 to 10 units
// at which nodes with no edge come to rest in forceLayout. GAP_RATIO: a part of the square root of the area of the hull
// of the placed nodes, so that the gap shows also when the page shows all of a large view. It is a first value, to be
// tuned in a field test. Known limit: placed nodes on one line have a hull with no area, so their gap is GAP_MIN.
const GAP_MIN = 10, GAP_RATIO = 0.05

// The layout of the nodes that are not in fixed, moved as one body to the nearest free place beside the fixed nodes. The
// place is free when the two convex hulls are at least the gap apart. The wanted place gives the smallest sum of the
// squared lengths of the edges between the two groups; with no such edge, it puts one centroid on the other.
// Known limits: the group does not use a hole or a hollow in the fixed nodes, and it does not turn.
export function layoutBeside(ids, edges, { fixed = new Map(), ...opts } = {}) {
  // forceLayout drops an edge with an end that is not in its ids.
  const alone = forceLayout(ids.filter(id => !fixed.has(id)), edges, opts)
  if (!fixed.size) return alone
  if (!alone.length) return ids.map(id => [id, ...fixed.get(id)])
  const group = new Map(alone.map(([id, x, y]) => [id, [x, y]]))
  // The geometry uses the fixed nodes in hundredths around their middle. Near the origin, the products of the area
  // and of the sides keep their digits also for a view that is far from the origin. In hundredths, two fixed nodes
  // are at one position or at least 0.01 apart: a shorter side of the hull has no direction that survives the sums.
  const [ox, oy] = middle([...fixed.values()])
  const near = new Map([...fixed].map(([id, [x, y]]) => [id, [hundredth(x - ox), hundredth(y - oy)]]))
  const offsets = edges.flatMap(([a, b]) => {
    const p = near.get(a) ?? near.get(b), n = group.get(a) ?? group.get(b)
    return p && n ? [[p[0] - n[0], p[1] - n[1]]] : []
  })
  const [px, py] = middle([...near.values()]), [nx, ny] = middle([...group.values()])
  const want = offsets.length ? middle(offsets) : [px - nx, py - ny]
  // The offsets that put a point of the group on a point of the hull of the fixed nodes are the Minkowski sum of that
  // hull and the group mirrored in the origin. The distance of an offset from it is the distance between the two hulls.
  // want is always in it: want is a mean of such offsets, and the sum is convex. So the group always moves to the gap.
  const held = hull([...near.values()]), taken = minkowskiSum(held, hull([...group.values()].map(([x, y]) => [-x, -y])))
  const free = nearestOutside(taken, want, Math.max(GAP_MIN, GAP_RATIO * Math.sqrt(areaOf(held))))
  // Round the offset too, so that the distances between the new nodes stay exact.
  const dx = hundredth(free[0] + ox), dy = hundredth(free[1] + oy)
  return ids.map(id => { const n = group.get(id); return n ? [id, hundredth(n[0] + dx), hundredth(n[1] + dy)] : [id, ...fixed.get(id)] })
}

const ALL = { limit: 1e9 }

// A paged read with no limit reads 1000 rows. An agent that lists or counts the nodes with g.nodes('/g/G') read
// the first 1000 as the whole graph, so with no limit, more rows are an error, not a cut.
const PAGE = 1000
// hints: the text that names the op that gives the number of these rows. A read with no such op gives no hint.
function paged(what, opts = {}, read, ...hints) {
  if (opts.limit !== undefined) return read(opts)
  const rows = read({ ...opts, limit: PAGE + 1 })
  if (rows.length > PAGE) throw new Error([`${what} gives more than ${PAGE} rows: give limit (and offset) to read a page`, ...hints].join('; '))
  return rows
}

// An absent value is a case of a sum type (dong3 CLAUDE.md). The store gives null for "no value";
// the ops change it into none here, so no null reaches the code of the sandbox.
export const some = value => ({ tag: 'some', value })
export const none = Object.freeze({ tag: 'none' })
const option = v => v == null ? none : some(v)
// A place of view.pages and of behind in the result of a run, from a row of the page server (quiver.mjs, placesOf): name and
// newest as an Option, and the path of the place, which a cam op takes (parsePlace).
function newestOut(p) {
  switch (p.head) {
    case 'view': return some(p.newest)
    case 'dropped': return none
    default: throw new Error(`not the head of a place: ${JSON.stringify(p.head)}`)
  }
}
export const placeOut = p => ({ path: pathOf(p), name: p.form === 'view' ? none : some(p.name), view: p.view, newest: newestOut(p), pages: p.pages })

// An op names a graph, a view or a hom with a path. A path of a view is the path of a page URL after the session id,
// without the token: /g/<graph>/<name>/:<id>, /g/<graph>/:<id> (a view with no name) or /g/<graph>/<name> (the
// name, at its newest view or at any view). The same form as the routes of the page server, so that the agent can
// copy it from a URL that the user gives. /g/<graph> is a graph and /h/<hom> is a hom: these two are not page routes.
// A query is refused, so that the token does not go into the code of a run.
const ID = '[A-Za-z0-9_-]{1,64}', VIEW_ID = '[1-9][0-9]{0,15}'
const PLACE = new RegExp(`^/g/(${ID})/(?:(${ID})(?:/:(${VIEW_ID}))?|:(${VIEW_ID}))$`)
const NAME_AT = new RegExp(`^/g/(${ID})/(${ID})/:(${VIEW_ID})$`)
const GRAPH = new RegExp(`^/g/(${ID})$`), NAME = new RegExp(`^/g/(${ID})/(${ID})$`), HOM = new RegExp(`^/h/(${ID})$`)
export const FORMS = {
  graph: '/g/<graph>',
  view: '/g/<graph>/<name>, /g/<graph>/<name>/:<id> or /g/<graph>/:<id>',
  name: '/g/<graph>/<name>',
  nameAt: '/g/<graph>/<name>/:<id>',
  hom: '/h/<hom>',
  target: '/g/<graph> or /h/<hom>',
}
const WHAT = { graph: 'a graph', view: 'a view', name: 'a view name', nameAt: 'a view name at a view id', hom: 'a hom', target: 'a graph or a hom' }
const notPath = (path, kind) => new Error(`${path} is not the path of ${WHAT[kind]}: give ${FORMS[kind]}${path.includes('?') ? ' (the path without the token, ?t=...)' : ''}`)
// Each parser gives the record of its kind. The name v stays reserved (the old route /v/<view id>).
// A place is one of three forms, and the fields of its form are in the record itself:
//   { form: 'name', graph, name }           /g/G/main      the name, at its newest view or at any view
//   { form: 'nameAt', graph, name, view }   /g/G/main/:12  the name at one view
//   { form: 'view', graph, view }           /g/G/:12       one view, with no name
// A stream of the page server is at a view, so its place is 'nameAt' or 'view' (quiver.mjs).
export function parsePlace(path) {
  const m = PLACE.exec(path)
  if (!m || m[2] === 'v') throw notPath(path, 'view')
  // A group of the pattern that did not match is undefined: the form comes from the groups that matched.
  const [, graph, name, idOfName, id] = m
  if (name === undefined) return { form: 'view', graph, view: Number(id) }
  return idOfName === undefined ? { form: 'name', graph, name } : { form: 'nameAt', graph, name, view: Number(idOfName) }
}
export function parseGraph(path) {
  const m = GRAPH.exec(path)
  if (!m) throw notPath(path, 'graph')
  return { graph: m[1] }
}
export function parseName(path) {
  const m = NAME.exec(path)
  if (!m || m[2] === 'v') throw notPath(path, 'name')
  return { graph: m[1], name: m[2] }
}
export function parseNameAt(path) {
  const m = NAME_AT.exec(path)
  if (!m || m[2] === 'v') throw notPath(path, 'nameAt')
  return { graph: m[1], name: m[2], view: Number(m[3]) }
}
export function parseHom(path) {
  const m = HOM.exec(path)
  if (!m) throw notPath(path, 'hom')
  return { hom: m[1] }
}
// The target of g.undo and g.history. scope: the argument that the store takes.
export function parseTarget(path) {
  const g = GRAPH.exec(path), h = HOM.exec(path)
  if (g) return { graph: g[1], scope: g[1] }
  if (h) return { scope: { hom: h[1] } }
  throw notPath(path, 'target')
}
export function pathOf(p) {
  switch (p.form) {
    case 'name': return `/g/${p.graph}/${p.name}`
    case 'nameAt': return `/g/${p.graph}/${p.name}/:${p.view}`
    case 'view': return `/g/${p.graph}/:${p.view}`
    default: throw new Error(`not the form of a place: ${JSON.stringify(p.form)}`)
  }
}
const edgeOut = e => ({ ...e, label: option(e.label) })

// A selection {nodes, edges}: a list of ids of each, sorted, with no id twice. The POST of a page and cam.select
// both parse with this, so a page can always send back a selection that the server keeps.
// The limits bound what the server keeps and what cam.selection gives. The byte limit is on the JSON.
export const SELECTION_MAX = 10000, SELECTION_BYTES = 1 << 20
export function parseSelection({ nodes, edges }) {
  const bad = error => ({ kind: 'error', error })
  const ids = v => Array.isArray(v) && v.every(i => typeof i === 'string')
  if (!ids(nodes) || !ids(edges)) return bad('nodes and edges of a selection must be lists of strings')
  const value = { nodes: [...new Set(nodes)].sort(), edges: [...new Set(edges)].sort() }
  if (value.nodes.length + value.edges.length > SELECTION_MAX) return bad(`a selection holds at most ${SELECTION_MAX} ids`)
  if (Buffer.byteLength(JSON.stringify(value)) > SELECTION_BYTES) return bad(`a selection is at most ${SELECTION_BYTES} bytes as JSON`)
  return { kind: 'ok', value }
}
// The darts of an edge of the store ({src, tgt} or {ends}): its directions (the Alloy model bc.als). A directed edge is
// one dart with no rev. An undirected edge between two nodes is two darts, each the rev of the other. An undirected
// self-loop is one dart that is its own rev: so it counts 1 in a degree, as the user decided (#167).
const dartsOf = e => e.ends == null ? [{ edge: e.id, half: 0, src: e.src, tgt: e.tgt, rev: none }]
  : e.ends[0] === e.ends[1] ? [{ edge: e.id, half: 0, src: e.ends[0], tgt: e.ends[1], rev: some(0) }]
  : [{ edge: e.id, half: 0, src: e.ends[0], tgt: e.ends[1], rev: some(1) }, { edge: e.id, half: 1, src: e.ends[1], tgt: e.ends[0], rev: some(0) }]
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
// a param or a key whose name ends with ? can be left out. test-ops.mjs checks the names against edsl/.
class Bad extends Error { constructor(path, why) { super(why); this.path = path } }
const want = (text, test) => Object.assign((v, p) => { if (!test(v, p)) throw new Bad(p, text) }, { want: text })
// The boundary (runtime.mjs) refuses a string with half of a character, at each depth.
const str = Object.assign(want('must be a string', v => typeof v === 'string'), { ts: 'string' })
const num = Object.assign(want('must be a number', v => typeof v === 'number'), { ts: 'number' })
// A path: the check takes a string, and the op gets the record that parse gives (makeOps). ts: the type of the param
// in edsl/, with the type argument that Parameters gives it.
const pathOfKind = (kind, parse, ts) => Object.assign(want(`must be the path of ${WHAT[kind]}: a string such as ${kind === 'view' ? '/g/<graph>/<name>' : FORMS[kind]}`, v => typeof v === 'string'), { ts, parse })
const graphAt = pathOfKind('graph', parseGraph, 'Graph<Path>'), viewAt = pathOfKind('view', parsePlace, 'View<Path>')
const nameAt = pathOfKind('name', parseName, 'Name<Path>'), homAt = pathOfKind('hom', parseHom, 'Hom<Path>')
const targetAt = pathOfKind('target', parseTarget, 'Target<Path>')
const nameAtView = pathOfKind('nameAt', parseNameAt, 'NameAt<Path>')
// A path inside an option: the op parses it.
const homPath = Object.assign(want(homAt.want, v => typeof v === 'string'), { ts: 'Hom<Path>' })
const viewPath = Object.assign(want(viewAt.want, v => typeof v === 'string'), { ts: 'View<Path>' })
const bool = Object.assign(want('must be a boolean', v => typeof v === 'boolean'), { ts: 'boolean' })
const scalar = Object.assign(want('must be a string, a number or a boolean', v => ['string', 'number', 'boolean'].includes(typeof v)), { ts: 'Scalar' })
const words = ks => ks.length < 2 ? ks.join('') : `${ks.slice(0, -1).join(', ')} or ${ks.at(-1)}`
const oneOf = (...values) => { const quoted = values.map(v => `'${v}'`); return Object.assign(want(`must be ${words(quoted)}`, v => values.includes(v)), { ts: quoted.join(' | ') }) }
// item, items, fields and ts (the type of a leaf in edsl/): test-ops.mjs reads them to compare SHAPES with edsl/.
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
// The most ids of one read: what a selection can hold, so that each result of cam.selection is a legal argument.
const idList = Object.assign((v, p) => {
  listOf(str)(v, p)
  if (v.length > SELECTION_MAX) throw new Bad(p, `must be a list of at most ${SELECTION_MAX} ids: read the rest with one more op`)
}, { item: str })
const read = obj({ 'label?': str, 'where?': mapOf(scalar), 'version?': num, 'ids?': idList, ...page })
const patch = tuple(str, obj({ 'set?': props, 'remove?': listOf(str) }))
// The type of a check, from its parts. A union gives each object the keys of the others as never, as
// edsl/ does, so the type of a union comes from its checks and not from a copy of the d.ts text.
const tsOf = c => c.ts ?? (c.fields ? `{ ${Object.entries(c.fields).map(([k, f]) => `${k}: ${tsOf(f)}`).join('; ')} }`
  : c.item ? `(${tsOf(c.item)})[]` : `[${c.items.map(tsOf).join(', ')}]`)
const unionTs = variants => variants.map(c => {
  if (!c.fields) return tsOf(c)
  const own = Object.keys(c.fields).map(k => k.replace(/\?$/, ''))
  const never = [...new Set(variants.flatMap(o => Object.keys(o.fields ?? {}).map(k => k.replace(/\?$/, ''))))].filter(k => !own.includes(k))
  return tsOf({ fields: { ...c.fields, ...Object.fromEntries(never.map(k => [`${k}?`, { ts: 'never' }])) } })
}).join(' | ')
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
// An edge of g.addEdges: directed {src, tgt}, or undirected {ends: [a, b]}. The key ends selects the shape, so an
// object with ends and src gets the error of an undirected edge: src is not a key of it.
const directed = obj({ id: str, src: str, tgt: str, 'label?': str, 'props?': props })
const undirected = obj({ id: str, ends: tuple(str, str), 'label?': str, 'props?': props })
const newEdge = Object.assign(want('must be an object', (v, p) => isPlain(v) && (Object.hasOwn(v, 'ends') ? undirected : directed)(v, p) === undefined),
  { ts: unionTs([directed, undirected]) })
const ends = { path: str, 'id?': str, 'label?': str, 'ragged?': bool }
// The page computes a side (x1 - x0) and a center ((x0 + x1) / 2) of a box. One that is not a finite number
// (1e308 - -1e308, 1e308 + 1e308) gives a camera that leaves the page with no view.
const finite = (a, b) => Number.isFinite(b - a) && Number.isFinite(a + b)
export const isBox = b => isPlain(b) && ['x0', 'y0', 'x1', 'y1'].every(k => Number.isFinite(b[k])) && b.x0 <= b.x1 && b.y0 <= b.y1 && finite(b.x0, b.x1) && finite(b.y0, b.y1)
const corners = obj({ x0: num, y0: num, x1: num, y1: num })
const box = Object.assign((v, p) => { corners(v, p); if (!isBox(v)) throw new Bad(p, box.want) },
  { want: 'must be a box {x0, y0, x1, y1} of finite numbers with x0 <= x1 and y0 <= y1', fields: corners.fields })
// The id of a web session, for the cam ops of one page and for the routes of the page (quiver.mjs). An id of another form is
// an error of the caller, so noPage, pages: 0 and no row say only that no page with the id is at the place.
export const isWebSession = v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v)
export const WEB_SESSION_WANT = 'must be the id of a web session: 8 to 64 letters, digits, "_" or "-"'
const webSession = Object.assign(want(WEB_SESSION_WANT, isWebSession), { ts: 'string' })
const toNode = obj({ session: webSession, node: str, zoom: num, 'ms?': size }), toPoint = obj({ session: webSession, x: num, y: num, zoom: num, 'ms?': size }), toBox = obj({ session: webSession, box, 'ms?': size })
const flyTo = Object.assign(want('must be an object', (v, p) => isPlain(v) && (Object.hasOwn(v, 'box') ? toBox : Object.hasOwn(v, 'node') ? toNode : toPoint)(v, p) === undefined),
  { ts: unionTs([toNode, toPoint, toBox]) })
export const SHAPES = {
  'g.addGraph': [['graph', graphAt]],
  'g.graphs': [],
  'g.count': [['graph', graphAt], ['o?', obj({ 'version?': num })]],
  'g.addNodes': [['graph', graphAt], ['nodes', listOf(obj({ id: str, 'labels?': listOf(str), 'props?': props }))]],
  'g.addEdges': [['graph', graphAt], ['edges', listOf(newEdge)]],
  'g.removeNodes': [['graph', graphAt], ['ids', listOf(str)]],
  'g.removeEdges': [['graph', graphAt], ['ids', listOf(str)]],
  'g.setNodeProps': [['graph', graphAt], ['patches', listOf(patch)]],
  'g.setEdgeProps': [['graph', graphAt], ['patches', listOf(patch)]],
  'g.nodes': [['graph', graphAt], ['o?', read]],
  'g.edges': [['graph', graphAt], ['o?', read]],
  'g.neighbors': [['graph', graphAt], ['id', str], ['o?', obj(page)]],
  'g.darts': [['graph', graphAt], ['o?', read]],
  'g.addHom': [['hom', homAt], ['dom', graphAt], ['cod', graphAt], ['o?', obj({ 'from?': homPath })]],
  'g.mapNodes': [['hom', homAt], ['pairs', pairs]],
  'g.mapEdges': [['hom', homAt], ['pairs', pairs]],
  'g.homs': [],
  'g.mapOf': [['hom', homAt]],
  'g.checkHom': [['hom', homAt]],
  'g.undo': [['target?', targetAt]],
  'g.history': [['target?', targetAt]],
  'view.make': [['graph', graphAt], ['o?', obj({ 'ids?': listOf(item), 'from?': viewPath, 'version?': num, 'positions?': listOf(position), 'edges?': listOf(edgeLook) })]],
  'view.show': [['at', viewAt], ['ids', listOf(item)], ['o?', obj({ 'edges?': listOf(edgeLook) })]],
  'view.add': [['at', viewAt], ['ids', listOf(item)], ['o?', obj({ 'edges?': listOf(edgeLook) })]],
  'view.look': [['at', viewAt], ['o', obj({ 'nodes?': listOf(nodeLook), 'edges?': listOf(edgeLook) })]],
  'view.remove': [['at', viewAt], ['ids', listOf(str)]],
  'view.place': [['at', viewAt], ['rows', listOf(position)]],
  'view.layout': [['at', viewAt], ['o?', obj({ 'rounds?': num, 'keep?': oneOf('none', 'among', 'beside'), 'seed?': num })]],
  'view.refresh': [['at', viewAt]],
  'view.name': [['at', nameAtView]],
  'view.drop': [['name', nameAt]],
  'view.of': [['name', nameAt], ['o?', obj({ 'version?': num })]],
  'view.names': [['graph?', graphAt]],
  'view.get': [['at', viewAt]],
  'view.nodes': [['at', viewAt], ['o?', obj(page)]],
  'view.nodeLooks': [['at', viewAt], ['o?', obj(page)]],
  'view.edgeLooks': [['at', viewAt], ['o?', obj(page)]],
  'view.bounds': [['at', viewAt], ['o?', obj({ 'ids?': listOf(str) })]],
  'view.pages': [['graph', graphAt]],
  'io.readCsv': [['path', str], ['o?', obj({ ...page, 'ragged?': bool })]],
  'io.importCsv': [['graph', graphAt], ['o', obj({ 'nodes?': obj(ends), 'edges?': obj({ path: str, 'src?': str, 'tgt?': str, 'id?': str, 'label?': str, 'undirected?': bool, 'ragged?': bool }) })]],
  'cam.go': [['from', viewAt], ['to', viewAt], ['o', obj({ session: webSession })]],
  'cam.fly': [['at', viewAt], ['target', flyTo]],
  'cam.viewport': [['at', viewAt], ['o', obj({ session: webSession })]],
  'cam.selection': [['at', viewAt]],
  'cam.select': [['at', viewAt], ['o', obj({ session: webSession, 'nodes?': listOf(str), 'edges?': listOf(str) })]],
  'cam.snapshot': [['at', viewAt], ['o', obj({ session: webSession, 'scale?': num })]],
  'cam.render': [['at', viewAt], ['o?', obj({ 'box?': box, 'px?': num })]],
}
const placeOf = path => path.map(k => typeof k === 'number' ? `[${k}]` : /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`).join('')
function checkArg(op, i, check, value) {
  try { check(value, []) } catch (e) {
    if (!(e instanceof Bad)) throw e
    throw new Error(`argument ${i + 1} of ${op}${e.path.length ? ` at ${placeOf(e.path)}` : ''} ${e.message}`)
  }
}
function checkArgs(op, params, args) {
  let n = args.length
  while (n && args[n - 1] === undefined) n--
  if (n > params.length) throw new Error(params.length ? `${op} takes up to ${params.length} arguments, not ${n}` : `${op} takes no argument, not ${n}`)
  params.forEach(([name, check], i) => {
    if (i >= n) { if (!name.endsWith('?')) throw new Error(`argument ${i + 1} of ${op} is missing: it ${check.want}`); return }
    checkArg(op, i, check, args[i])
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

// store: from openStore. cam: { pages, go, fly, viewport, snapshot, render, selection, select } from the page server (quiver.mjs); each row of pages has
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
  // The view of a path, as an Option: a path with an id gives that view, and a name alone gives the view that it points
  // to, or none when it has no view.
  const viewOfPath = p => {
    if (p.form === 'name') return option(s.viewOf(p.graph, p.name))
    const g = s.view(p.view).graph
    if (g !== p.graph) throw new Error(`view ${p.view} is a view of graph ${g}, not of ${p.graph}`)
    return some(p.view)
  }
  // All rows of a view with their looks: [[id, x, y, look]].
  const rowsOf = w => { checkView(w); const looks = new Map(s.viewNodeLooks(w, ALL)); return s.viewNodes(w, ALL).map(row => [...row, looks.get(row[0]) ?? []]) }
  const mustHave = (p, w) => { if (w.tag === 'none') throw new Error(`no view named ${p.name} in graph ${p.graph}`); return w.value }
  const viewAtPath = p => checkView(mustHave(p, viewOfPath(p)))
  // A write on a view path: f gets the rows of the old view ([[id, x, y, look]], x and y null for a node with no position),
  // the version of the new view, and all rows of the old view, and gives the rows of the new one. A name alone
  // (/g/G/main) gives a view of the newest version, with the old nodes that the newest version still has. A path with an
  // id (/g/G/main/:12, /g/G/:12) starts from that view and keeps its version (keep: false gives the newest version, for
  // view.refresh). A path with a name moves the name to the new view: with an id too, as git reset and a commit (#199).
  // create: the op makes a name that has no view (view.show, view.add; view.name makes one too, with no rewrite). The
  // other writes refuse such a name, also with an id, so that a wrong name does not make a new name while the real name stays.
  // The new view is made also when it has the same rows: its id is the result. Its parent is the old view, as a git
  // commit on a branch (a name) or on a detached HEAD (an id alone).
  // f changes no look: a node keeps the look that it had in the old view, and the looks of the old edges go to
  // the new view (makeView drops an edge that left). looks and edges: the items of the agent, merged over the
  // old looks (lookOf).
  const rewrite = (p, f, { create = false, keep = p.form !== 'name', looks = [], edges = [] } = {}) => {
    const { graph } = p
    const old = viewOfPath(p)
    // The name of a path with an id must have a view too: of the ops that call rewrite, only view.show and view.add make a name.
    if (!create && p.form !== 'view') mustHave(p, option(s.viewOf(graph, p.name)))
    // from: what the new view takes from the old one. A name that has no view yet gives no rows, no edge looks and no parent.
    const from = old.tag === 'some' ? { all: rowsOf(old.value), edgeLooks: s.viewEdgeLooks(old.value, ALL), parent: { parent: old.value } } : { all: [], edgeLooks: [], parent: {} }
    const { all } = from
    let rows = all, version
    // keep is true only for a path with an id, and such a path has a view.
    if (keep) version = s.view(mustHave(p, old)).version
    else {
      const alive = new Set(s.present(graph, rows.map(row => row[0])))
      rows = rows.filter(row => alive.has(row[0]))
    }
    const next = f(rows, version, all)
    const had = new Map(all.map(row => [row[0], row[3]]))
    const w = makeView(graph, { ids: next.map(row => row[0]), version, positions: next.filter(row => row[1] != null), ...from.parent,
      ...looksOf(next.map(row => [row[0], row[1], row[2], had.get(row[0]) ?? []]), looks, edges, from.edgeLooks) })
    if (p.form !== 'view') s.nameView(graph, p.name, w)
    return w
  }
  // A page reads only committed views: a cam op in a task would send the pages to the committed view, not to the writes of the
  // task, also for a name selector. So a cam op refuses to run while a task is open.
  const outside = op => { if (s.openTasks()) throw new Error(`${op} cannot run inside a task: a page reads only committed views, so call the cam op after the task ends`) }
  const ops = {
    begin: name => s.begin(name), commit: () => { s.commit(); if (!s.openTasks()) committed() }, rollback: () => s.rollback(),
    'g.addGraph': ({ graph }) => s.addGraph(graph),
    'g.addNodes': ({ graph }, nodes) => s.addNodes(graph, nodes),
    'g.addEdges': ({ graph }, edges) => s.addEdges(graph, edges),
    'g.removeNodes': ({ graph }, ids) => s.removeNodes(graph, ids),
    'g.removeEdges': ({ graph }, ids) => s.removeEdges(graph, ids),
    'g.setNodeProps': ({ graph }, patches) => s.setNodeProps(graph, patchesIn('node', patches)),
    'g.setEdgeProps': ({ graph }, patches) => s.setEdgeProps(graph, patchesIn('edge', patches)),
    'g.addHom': ({ hom }, dom, cod, { from } = {}) => s.addHom(hom, dom.graph, cod.graph, from == null ? {} : { from: parseHom(from).hom }),
    'g.mapNodes': ({ hom }, pairs) => s.mapNodes(hom, pairs),
    'g.mapEdges': ({ hom }, pairs) => s.mapEdges(hom, pairs),
    'g.checkHom': ({ hom }) => s.checkHom(hom),
    'g.graphs': () => s.graphs().map(g => ({ ...g, path: `/g/${g.id}` })),
    'g.homs': () => s.homs().map(h => ({ ...h, path: `/h/${h.id}` })),
    'g.mapOf': ({ hom }) => s.mapOf(hom),
    'g.count': ({ graph }, opts) => s.count(graph, opts),
    'g.nodes': ({ graph }, opts) => paged('g.nodes', opts, o => s.nodes(graph, o), 'g.count gives the number of nodes of the graph'),
    'g.edges': ({ graph }, opts) => paged('g.edges', opts, o => s.edges(graph, o), 'g.count gives the number of edges of the graph').map(edgeOut),
    'g.neighbors': ({ graph }, id, opts) => paged('g.neighbors', opts, o => s.neighbors(graph, id, o)).map(edgeOut),
    // A page is a page of edges: each edge gives 1 or 2 darts, so the darts of an edge stay in one page.
    'g.darts': ({ graph }, opts) => paged('g.darts', opts, o => s.edges(graph, o), 'g.count gives the number of edges of the graph').flatMap(dartsOf),
    'g.history': target => s.history(target?.scope).map(c => ({ ...c, undo: option(c.undo) })),
    'g.undo': target => { const r = option(s.undo(target?.scope)); committed(); return r },
    // The view ops. A view never changes: each write makes a new view (rewrite).
    // from copies the positions and the looks of a view, for the nodes and the edges of the new one.
    'view.make': ({ graph }, { ids: items, from: source, version, positions = [], edges = [] } = {}) => {
      let { ids, looks } = items == null ? { looks: [] } : split(items)
      if (source === undefined) return makeView(graph, { ids, version, positions, ...looksOf((ids ?? []).map(id => [id]), looks, edges, []) })
      const from = viewAtPath(parsePlace(source))
      if (s.view(from).graph !== graph) throw new Error(`view ${from} is a view of graph ${s.view(from).graph}, not of ${graph}`)
      ids ??= s.nodes(graph, { ...ALL, version }).map(n => n.id)
      const inView = new Set(ids)
      const prior = new Map(rowsOf(from).filter(r => inView.has(r[0])).map(r => [r[0], r]))
      const copied = [...prior.values()].filter(r => r[1] != null)
      const rows = ids.map(id => prior.get(id) ?? [id, null, null])
      return makeView(graph, { ids, version, positions: [...copied, ...positionRows(positions)], ...looksOf(rows, looks, edges, s.viewEdgeLooks(from, ALL)) })
    },
    // The positions and the looks of the nodes that stay are kept. makeView refuses an id that the version does not have.
    'view.show': (p, items, { edges = [] } = {}) => {
      const { ids, looks } = split(items)
      return rewrite(p, rows => {
        const at = new Map(rows.map(row => [row[0], row]))
        return [...new Set(ids)].map(id => at.get(id) ?? [id, null, null])
      }, { create: true, looks, edges })
    },
    'view.add': (p, items, { edges = [] } = {}) => {
      const { ids, looks } = split(items)
      return rewrite(p, rows => {
        const have = new Set(rows.map(row => row[0]))
        return [...rows, ...[...new Set(ids)].filter(id => !have.has(id)).map(id => [id, null, null])]
      }, { create: true, looks, edges })
    },
    // The looks of the items change, and the positions stay. On a name alone, the new view is of the newest version, as
    // for every such write: a node that the newest version does not have leaves. On a path with an id, the nodes stay.
    'view.look': (p, { nodes = [], edges = [] }) => rewrite(p, rows => rows, { looks: nodes, edges }),
    // An id that the old view does not have is an error, as in view.place. A node that the newest version
    // removed is still in the old view, so its removal is not an error.
    'view.remove': (p, ids) => rewrite(p, (rows, version, all) => {
      const had = new Set(all.map(row => row[0]))
      const missing = ids.find(id => !had.has(id))
      if (missing != null) throw new Error(`node ${JSON.stringify(missing)} is not in the view`)
      const gone = new Set(ids)
      return rows.filter(row => !gone.has(row[0]))
    }),
    'view.place': (p, rows) => rewrite(p, old => {
      const placed = new Map(positionRows(rows).map(row => [row[0], row]))
      const inView = new Set(old.map(row => row[0]))
      for (const id of placed.keys()) if (!inView.has(id)) throw new Error(`position of node ${JSON.stringify(id)}, which is not in the view`)
      return old.map(row => placed.get(row[0]) ?? row)
    }),
    'view.layout': (p, { rounds, seed, keep = 'none' } = {}) => rewrite(p, (rows, version) => {
      const ids = rows.map(row => row[0])
      const edges = s.edgesAmong(p.graph, ids, { version })
      const fixed = new Map(keep === 'none' ? [] : rows.filter(row => row[1] != null).map(row => [row[0], [row[1], row[2]]]))
      const pos = (keep === 'beside' ? layoutBeside : forceLayout)(ids, edges, { rounds, seed, fixed, until })
      late(until, 'the layout (use fewer rounds)')
      return pos
    }),
    // The nodes of the view that the newest version still has, as a view of the newest version, also for a path with an id.
    'view.refresh': p => rewrite(p, rows => rows, { keep: false }),
    'view.name': ({ graph, name, view }) => s.nameView(graph, name, view),
    'view.drop': ({ graph, name }) => s.dropName(graph, name),
    'view.of': ({ graph, name }, opts) => option(s.viewOf(graph, name, opts)),
    'view.names': g => (g == null ? s.allNames() : s.names(g.graph).map(n => ({ graph: g.graph, ...n }))).map(n => ({ ...n, path: `/g/${n.graph}/${n.name}` })),
    'view.get': p => s.view(viewAtPath(p)),
    'view.nodes': (p, opts) => {
      const w = viewAtPath(p)
      return paged('view.nodes', opts, o => s.viewNodes(w, o), 'view.get(at).nodes gives the number of nodes of the view').map(([id, x, y]) => [id, x == null ? none : some({ x, y })])
    },
    'view.nodeLooks': (p, opts) => {
      const w = viewAtPath(p)
      return paged('view.nodeLooks', opts, o => s.viewNodeLooks(w, o)).map(([id, l]) => [id, lookOut(LOOK.node, l)])
    },
    'view.edgeLooks': (p, opts) => {
      const w = viewAtPath(p)
      return paged('view.edgeLooks', opts, o => s.viewEdgeLooks(w, o)).map(([id, l]) => [id, lookOut(LOOK.edge, l)])
    },
    'view.bounds': (p, { ids } = {}) => {
      const only = ids === undefined ? null : new Set(ids)
      let b = null
      for (const [id, x, y, look] of rowsOf(viewAtPath(p))) {
        if (x == null || (only !== null && !only.has(id))) continue
        const r = Math.max(0, look.find(([field]) => field === 'radius')?.[1] ?? 0)
        b = b === null ? { x0: x - r, y0: y - r, x1: x + r, y1: y + r }
          : { x0: Math.min(b.x0, x - r), y0: Math.min(b.y0, y - r), x1: Math.max(b.x1, x + r), y1: Math.max(b.y1, y + r) }
      }
      return option(b)
    },
    'view.pages': ({ graph }) => cam.pages(graph).map(placeOut),
    'io.readCsv': (path, opts) => readCsv(path, opts, until),
    // Many rows in one op: a row through the sandbox costs about 11 us with the boundary check (100k nodes built and
    // sent in one op, 2026-12-11, on one machine; another machine measured 16 us; about 5 to 10 us without the
    // check), and its memory is limited. The copy of the boundary counts in the limit of a step (2 s): 200000 rows
    // passed it on one machine, and 50000 rows of 40 props did not, so reference.mjs gives a number of values (runtime.mjs).
    'io.importCsv': async ({ graph }, { nodes, edges } = {}) => {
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
            const ends = edges.undirected ? { ends: [r[srcCol], r[tgtCol]] } : { src: r[srcCol], tgt: r[tgtCol] }
            return { id: idCol !== undefined ? r[idCol] : `e${m + k}`, ...ends, ...(labelCol !== undefined && r[labelCol] ? { label: r[labelCol] } : {}), props }
          }))
          m += batch.length
        }
      }
      return { nodes: n, edges: m }
    },
    'cam.go': (from, to, o) => (outside('cam.go'), cam.go(from, to, o)),
    'cam.fly': (at, target) => (outside('cam.fly'), cam.fly(at, target)),
    'cam.viewport': (at, o) => (outside('cam.viewport'), cam.viewport(at, o)),
    'cam.selection': at => (outside('cam.selection'), cam.selection(at)),
    'cam.select': (at, { session, nodes = [], edges = [] }) => {
      outside('cam.select')
      const sel = parseSelection({ nodes, edges })
      if (sel.kind !== 'ok') throw new Error(`cam.select: ${sel.error}`)
      return cam.select(at, { session, items: sel.value })
    },
    'cam.snapshot': (at, o) => (outside('cam.snapshot'), cam.snapshot(at, o, until)),
    'cam.render': (at, o) => (outside('cam.render'), cam.render(at, o, until)),
  }
  for (const [op, params] of Object.entries(SHAPES)) {
    const fn = ops[op]
    ops[op] = (...args) => {
      // The paths first, before the count and the other shapes: a call of an older form (view.get('G', 'main')) then
      // gets the form of the path, not "takes up to 1 arguments". The op gets the record of each path. A run uses each
      // graph that a path names, also when the op commits nothing (an undo that is refused) and when the graph is the
      // target of a go: behind can name a page there.
      const parsed = args.map((a, i) => {
        const check = params[i]?.[1]
        if (a === undefined || !check?.parse) return a
        checkArg(op, i, check, a)
        return check.parse(a)
      })
      checkArgs(op, params, args)
      for (const [i, a] of parsed.entries()) if (params[i]?.[1].parse && a !== undefined && a.graph !== undefined) used(a.graph)
      return fn(...parsed)
    }
  }
  return ops
}
