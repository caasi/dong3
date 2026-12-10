// The store of quiver: graphs, their nodes and edges, and homomorphisms between graphs, in SQLite.
//
// The rules come from the Alloy model tools/quiver/alloy/store.als:
// - Composite foreign keys keep each map inside its two graphs: hom_node and hom_edge keep the ids of
//   the domain and the codomain graph. Do not replace them with a foreign key on the id only.
// - A map can be partial (the user's choice: quiver loads graphs in parts). Preservation holds on the
//   mapped part. The schema cannot hold it, so the commit of the outermost task checks it.
//
// Every write runs in a task. A task is a named undo unit: a nested task joins the outer one, and
// a task that throws rolls back only itself. The commit of the outermost task stores the inverse of
// its writes, so undo() takes the last task back. Undo is by inverse rows, not by snapshots.
import { DatabaseSync } from 'node:sqlite'

// A graph id and a hom id are path parts of a URL: no slash, no dot.
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const KEY_MAX = 1024

const SCHEMA = `
CREATE TABLE IF NOT EXISTS graph (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS node (
  graph TEXT NOT NULL REFERENCES graph(id), id TEXT NOT NULL,
  labels TEXT NOT NULL DEFAULT '[]', props TEXT NOT NULL DEFAULT '{}', x REAL, y REAL,
  PRIMARY KEY (graph, id));
CREATE TABLE IF NOT EXISTS edge (
  graph TEXT NOT NULL, id TEXT NOT NULL, src TEXT NOT NULL, tgt TEXT NOT NULL,
  label TEXT, props TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (graph, id),
  FOREIGN KEY (graph, src) REFERENCES node(graph, id),
  FOREIGN KEY (graph, tgt) REFERENCES node(graph, id));
CREATE INDEX IF NOT EXISTS edge_src ON edge(graph, src);
CREATE INDEX IF NOT EXISTS edge_tgt ON edge(graph, tgt);
CREATE TABLE IF NOT EXISTS hom (
  id TEXT PRIMARY KEY, dom TEXT NOT NULL REFERENCES graph(id), cod TEXT NOT NULL REFERENCES graph(id),
  UNIQUE (id, dom, cod));
CREATE TABLE IF NOT EXISTS hom_node (
  hom TEXT NOT NULL, dom TEXT NOT NULL, cod TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
  PRIMARY KEY (hom, from_id),
  FOREIGN KEY (hom, dom, cod) REFERENCES hom(id, dom, cod),
  FOREIGN KEY (dom, from_id) REFERENCES node(graph, id),
  FOREIGN KEY (cod, to_id) REFERENCES node(graph, id));
CREATE INDEX IF NOT EXISTS hom_node_to ON hom_node(cod, to_id);
CREATE TABLE IF NOT EXISTS hom_edge (
  hom TEXT NOT NULL, dom TEXT NOT NULL, cod TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
  PRIMARY KEY (hom, from_id),
  FOREIGN KEY (hom, dom, cod) REFERENCES hom(id, dom, cod),
  FOREIGN KEY (dom, from_id) REFERENCES edge(graph, id),
  FOREIGN KEY (cod, to_id) REFERENCES edge(graph, id));
CREATE INDEX IF NOT EXISTS hom_edge_to ON hom_edge(cod, to_id);
CREATE INDEX IF NOT EXISTS hom_edge_from ON hom_edge(dom, from_id);
CREATE INDEX IF NOT EXISTS hom_node_from ON hom_node(dom, from_id);
-- owner: the session that ran the task. scopes: the graphs and homs that it wrote.
-- AUTOINCREMENT: an undo deletes the last row, and a seq must not come back, or a reader of the log
-- (logSince) does not see the next task.
CREATE TABLE IF NOT EXISTS oplog (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner TEXT NOT NULL, scopes TEXT NOT NULL, inverse TEXT NOT NULL);
-- One writer for each graph and each hom: the session that wrote it last while its process lives.
CREATE TABLE IF NOT EXISTS writer (scope TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL);
`

// The primary key of each table: the inverse of a write names its row by these columns.
const KEYS = { graph: ['id'], node: ['graph', 'id'], edge: ['graph', 'id'], hom: ['id'], hom_node: ['hom', 'from_id'], hom_edge: ['hom', 'from_id'] }

const name = (what, v) => { if (typeof v !== 'string' || !NAME.test(v)) throw new Error(`${what} must be 1 to 64 letters, digits, "_" or "-": ${JSON.stringify(v)}`); return v }
const key = (what, v) => { if (typeof v !== 'string' || !v || v.length > KEY_MAX) throw new Error(`${what} must be a string of 1 to ${KEY_MAX} characters: ${JSON.stringify(v)}`); return v }

const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

// owner: the session that opens the store. Each session has its own connection to the same file.
export function openStore(file, owner = { id: 'local', pid: process.pid }) {
  const db = new DatabaseSync(file)
  // A task of another session holds the write lock of the file: wait for it, up to the timeout.
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;')
  db.exec(SCHEMA)
  const q = sql => db.prepare(sql)

  // --- rows, and the inverse of each write

  // The open tasks, outermost first: { name, mark, scopes, touched }: the state of the task log at its start.
  // A nested rollback restores scopes too, because ROLLBACK TO also removes the writer rows of its claims.
  const open = []
  let inv = []          // the inverse writes of the outermost task, in the order of the writes
  let touched = new Set()  // the homs whose map rows changed in the outermost task
  let scopes = new Set()   // the graphs and homs (hom:<id>) that the outermost task wrote

  const where = t => KEYS[t].map(c => `${c} = ?`).join(' AND ')
  const keyOf = (t, row) => KEYS[t].map(c => row[c])
  function insert(t, row) {
    const cols = Object.keys(row)
    q(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => row[c]))
    inv.push(['del', t, keyOf(t, row)])
  }
  function remove(t, row) {
    q(`DELETE FROM ${t} WHERE ${where(t)}`).run(...keyOf(t, row))
    inv.push(['ins', t, row])
  }
  function update(t, row, cols) {
    const old = q(`SELECT ${Object.keys(cols).join(', ')} FROM ${t} WHERE ${where(t)}`).get(...keyOf(t, row))
    if (!old) throw new Error(`no ${t} ${JSON.stringify(row.id)} in graph ${row.graph}`)
    q(`UPDATE ${t} SET ${Object.keys(cols).map(c => `${c} = ?`).join(', ')} WHERE ${where(t)}`).run(...Object.values(cols), ...keyOf(t, row))
    inv.push(['upd', t, keyOf(t, row), { ...old }])
  }
  function apply([op, t, a, b]) {
    if (op === 'del') q(`DELETE FROM ${t} WHERE ${where(t)}`).run(...a)
    else if (op === 'ins') { const cols = Object.keys(a); q(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => a[c])) }
    else q(`UPDATE ${t} SET ${Object.keys(b).map(c => `${c} = ?`).join(', ')} WHERE ${where(t)}`).run(...Object.values(b), ...a)
  }

  // A write claims its graph or hom for this session. The claim is not in the inverse: it is a lock, not data.
  function writing(scope) {
    if (!open.length) throw new Error('a write must run in a task')
    if (scopes.has(scope)) return
    const w = q('SELECT owner, pid FROM writer WHERE scope = ?').get(scope)
    if (w && w.owner !== owner.id && alive(w.pid)) throw new Error(`${scope} is written by another session (pid ${w.pid})`)
    q('INSERT OR REPLACE INTO writer (scope, owner, pid) VALUES (?, ?, ?)').run(scope, owner.id, owner.pid)
    scopes.add(scope)
  }
  const homOf = id => {
    const h = q('SELECT id, dom, cod FROM hom WHERE id = ?').get(id)
    if (!h) throw new Error(`no hom ${JSON.stringify(id)}`)
    return h
  }

  // --- tasks

  function begin(taskName) {
    if (typeof taskName !== 'string' || !taskName) throw new Error('a task needs a name')
    if (!open.length) { db.exec('BEGIN IMMEDIATE'); inv = []; touched = new Set(); scopes = new Set() }
    else db.exec(`SAVEPOINT t${open.length}`)
    open.push({ name: taskName, mark: inv.length, scopes: new Set(scopes), touched: new Set(touched) })
  }

  function rollback() {
    const t = open.pop()
    if (!t) throw new Error('no open task')
    if (!open.length) { db.exec('ROLLBACK'); inv = []; touched = new Set(); scopes = new Set() }
    else { db.exec(`ROLLBACK TO t${open.length}`); db.exec(`RELEASE t${open.length}`); inv.length = t.mark; scopes = t.scopes; touched = t.touched }
  }

  function commit() {
    const t = open.at(-1)
    if (!t) throw new Error('no open task')
    if (open.length > 1) { open.pop(); db.exec(`RELEASE t${open.length}`); return }
    const broken = [...touched].flatMap(h => brokenEdges(h).map(e => `${h}: ${e}`))
    if (broken.length) {
      rollback()
      throw new Error(`task "${t.name}" rolled back: these mapped edges do not keep their ends: ${broken.join(', ')}`)
    }
    if (inv.length) q('INSERT INTO oplog (name, owner, scopes, inverse) VALUES (?, ?, ?, ?)').run(t.name, owner.id, JSON.stringify([...scopes]), JSON.stringify(inv))
    open.pop()
    db.exec('COMMIT')
  }

  // A synchronous body only. An async body (the eDSL of step 3) uses begin, commit and rollback.
  function task(taskName, body) {
    begin(taskName)
    let r
    try { r = body() } catch (e) { rollback(); throw e }
    commit()
    return r
  }

  // The last task of this session. A later task of another session on the same graph blocks it.
  function undo() {
    if (open.length) throw new Error('undo cannot run in a task')
    // The check runs in the write transaction, so no task of another session can commit between the check and the undo.
    db.exec('BEGIN IMMEDIATE')
    let last
    try {
      last = q('SELECT seq, name, scopes, inverse FROM oplog WHERE owner = ? ORDER BY seq DESC LIMIT 1').get(owner.id)
      if (!last) { db.exec('ROLLBACK'); return null }
      const mine = new Set(JSON.parse(last.scopes))
      for (const later of q('SELECT name, scopes FROM oplog WHERE seq > ?').all(last.seq)) {
        const both = JSON.parse(later.scopes).filter(x => mine.has(x))
        if (both.length) throw new Error(`cannot undo "${last.name}": the later task "${later.name}" of another session changed ${both.join(', ')}`)
      }
      for (const w of JSON.parse(last.inverse).reverse()) apply(w)
      q('DELETE FROM oplog WHERE seq = ?').run(last.seq)
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    return last.name
  }

  // --- writes

  function addGraph(id) {
    writing(name('a graph id', id))
    insert('graph', { id: name('a graph id', id) })
  }

  function addNodes(graph, nodes) {
    writing(graph)
    for (const n of nodes) {
      const labels = n.labels ?? []
      if (!Array.isArray(labels) || !labels.every(l => typeof l === 'string')) throw new Error(`labels of node ${JSON.stringify(n.id)} must be a list of strings`)
      insert('node', { graph, id: key('a node id', n.id), labels: JSON.stringify(labels), props: JSON.stringify(n.props ?? {}) })
    }
  }

  function addEdges(graph, edges) {
    writing(graph)
    for (const e of edges) {
      insert('edge', { graph, id: key('an edge id', e.id), src: key('a source', e.src), tgt: key('a target', e.tgt), label: e.label ?? null, props: JSON.stringify(e.props ?? {}) })
    }
  }

  // The map rows that point to an edge go first: they hold a foreign key to it.
  // Deleting a map row writes its hom, so it claims the hom: a hom of another live session blocks the removal.
  function removeEdges(graph, ids) {
    writing(graph)
    for (const id of ids) {
      for (const r of q('SELECT * FROM hom_edge WHERE (dom = ? AND from_id = ?) OR (cod = ? AND to_id = ?)').all(graph, id, graph, id)) { writing(`hom:${r.hom}`); touched.add(r.hom); remove('hom_edge', { ...r }) }
      const e = q('SELECT * FROM edge WHERE graph = ? AND id = ?').get(graph, id)
      if (!e) throw new Error(`no edge ${JSON.stringify(id)} in graph ${graph}`)
      remove('edge', { ...e })
    }
  }

  // A node goes with its edges and its map rows, so that the inverse brings all of them back.
  function removeNodes(graph, ids) {
    writing(graph)
    for (const id of ids) {
      removeEdges(graph, q('SELECT id FROM edge WHERE graph = ? AND (src = ? OR tgt = ?)').all(graph, id, id).map(r => r.id))
      for (const r of q('SELECT * FROM hom_node WHERE (dom = ? AND from_id = ?) OR (cod = ? AND to_id = ?)').all(graph, id, graph, id)) { writing(`hom:${r.hom}`); touched.add(r.hom); remove('hom_node', { ...r }) }
      const n = q('SELECT * FROM node WHERE graph = ? AND id = ?').get(graph, id)
      if (!n) throw new Error(`no node ${JSON.stringify(id)} in graph ${graph}`)
      remove('node', { ...n })
    }
  }

  // A key with the value null is removed.
  function setProps(t, graph, patches) {
    writing(graph)
    for (const [id, patch] of patches) {
      const row = q(`SELECT props FROM ${t} WHERE graph = ? AND id = ?`).get(graph, id)
      if (!row) throw new Error(`no ${t} ${JSON.stringify(id)} in graph ${graph}`)
      const props = { ...JSON.parse(row.props), ...patch }
      for (const k of Object.keys(patch)) if (patch[k] === null) delete props[k]
      update(t, { graph, id }, { props: JSON.stringify(props) })
    }
  }

  // The layout of a graph: x and y of each node, written by the agent (the page only draws).
  function setPositions(graph, rows) {
    writing(graph)
    for (const [id, x, y] of rows) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`position of node ${JSON.stringify(id)} must be two finite numbers`)
      update('node', { graph, id }, { x, y })
    }
  }

  function addHom(id, dom, cod) {
    writing(`hom:${name('a hom id', id)}`)
    insert('hom', { id: name('a hom id', id), dom, cod })
  }

  // A pair whose source is mapped already gets the new target.
  function map(t, homId, pairs) {
    const h = homOf(homId)
    writing(`hom:${h.id}`)
    touched.add(h.id)
    for (const [from, to] of pairs) {
      const old = q(`SELECT to_id FROM ${t} WHERE hom = ? AND from_id = ?`).get(h.id, from)
      if (old) update(t, { hom: h.id, from_id: from }, { to_id: to })
      else insert(t, { hom: h.id, dom: h.dom, cod: h.cod, from_id: from, to_id: to })
    }
  }

  // --- reads

  // The mapped edges of a hom whose ends do not map to the ends of their image. IS NOT, not <>:
  // an end with no map row gives NULL, and NULL <> x is not true (the Alloy model, mappedEdgeHasMappedEnds).
  const brokenEdges = homId => q(`
    SELECT he.from_id AS id FROM hom_edge he
    JOIN edge e ON e.graph = he.dom AND e.id = he.from_id
    JOIN edge f ON f.graph = he.cod AND f.id = he.to_id
    LEFT JOIN hom_node ns ON ns.hom = he.hom AND ns.from_id = e.src
    LEFT JOIN hom_node nt ON nt.hom = he.hom AND nt.from_id = e.tgt
    WHERE he.hom = ? AND (ns.to_id IS NOT f.src OR nt.to_id IS NOT f.tgt)
    ORDER BY he.from_id`).all(homId).map(r => r.id)

  function checkHom(homId) {
    const h = homOf(homId)
    return {
      unmappedNodes: q('SELECT count(*) AS n FROM node WHERE graph = ? AND id NOT IN (SELECT from_id FROM hom_node WHERE hom = ?)').get(h.dom, h.id).n,
      unmappedEdges: q('SELECT count(*) AS n FROM edge WHERE graph = ? AND id NOT IN (SELECT from_id FROM hom_edge WHERE hom = ?)').get(h.dom, h.id).n,
      broken: brokenEdges(h.id),
    }
  }

  const page = ({ limit = 1000, offset = 0 } = {}) => [limit, offset]
  // A filter of nodes or edges: { label, where: { key: value } }. A key goes in as a JSON path parameter, not as SQL.
  function filter(t, { label, where = {} } = {}) {
    const sql = [], args = []
    if (label != null) {
      sql.push(t === 'node' ? 'EXISTS (SELECT 1 FROM json_each(labels) WHERE value = ?)' : 'label = ?')
      args.push(label)
    }
    for (const [k, v] of Object.entries(where)) { sql.push('json_extract(props, ?) = ?'); args.push(`$.${JSON.stringify(k)}`, v) }
    return [sql.map(x => ` AND ${x}`).join(''), args]
  }
  const nodeRow = r => ({ id: r.id, labels: JSON.parse(r.labels), props: JSON.parse(r.props) })
  const edgeRow = r => ({ id: r.id, src: r.src, tgt: r.tgt, label: r.label, props: JSON.parse(r.props) })
  return {
    task, begin, commit, rollback, undo,
    addGraph, addNodes, addEdges, removeNodes, removeEdges,
    setNodeProps: (graph, patches) => setProps('node', graph, patches),
    setEdgeProps: (graph, patches) => setProps('edge', graph, patches),
    setPositions, addHom,
    mapNodes: (homId, pairs) => map('hom_node', homId, pairs),
    mapEdges: (homId, pairs) => map('hom_edge', homId, pairs),
    checkHom,
    graphs: () => q('SELECT id FROM graph ORDER BY id').all().map(r => ({ ...r })),
    nodes: (graph, opts) => { const [w, a] = filter('node', opts); return q(`SELECT id, labels, props FROM node WHERE graph = ?${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...a, ...page(opts)).map(nodeRow) },
    edges: (graph, opts) => { const [w, a] = filter('edge', opts); return q(`SELECT id, src, tgt, label, props FROM edge WHERE graph = ?${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...a, ...page(opts)).map(edgeRow) },
    neighbors: (graph, id, opts) => q('SELECT id, src, tgt, label, props FROM edge WHERE graph = ? AND (src = ? OR tgt = ?) ORDER BY id LIMIT ? OFFSET ?').all(graph, id, id, ...page(opts)).map(edgeRow),
    count: graph => ({ nodes: q('SELECT count(*) AS n FROM node WHERE graph = ?').get(graph).n, edges: q('SELECT count(*) AS n FROM edge WHERE graph = ?').get(graph).n }),
    // For the page: every node with its position and first label, every edge as two node indexes.
    // One read transaction: a commit of another session between the two reads can add an edge to a node
    // that the first read did not see.
    drawData(graph) {
      const own = !db.isTransaction
      if (own) db.exec('BEGIN')
      let nodes, edges
      try {
        nodes = q('SELECT id, labels, x, y FROM node WHERE graph = ? ORDER BY rowid').all(graph)
        edges = q('SELECT src, tgt, label FROM edge WHERE graph = ? ORDER BY rowid').all(graph)
      } finally { if (own) db.exec('COMMIT') }
      const index = new Map(nodes.map((n, i) => [n.id, i]))
      return {
        nodes: nodes.map(n => [n.id, JSON.parse(n.labels)[0] ?? null, n.x, n.y]),
        edges: edges.map(e => [index.get(e.src), index.get(e.tgt), e.label]),
      }
    },
    positions: graph => q('SELECT id, x, y FROM node WHERE graph = ? ORDER BY id').all(graph).map(r => [r.id, r.x, r.y]),
    homs: () => q('SELECT id, dom, cod FROM hom ORDER BY id').all().map(r => ({ ...r })),
    mapOf: homId => ({
      nodes: q('SELECT from_id, to_id FROM hom_node WHERE hom = ? ORDER BY from_id').all(homId).map(r => [r.from_id, r.to_id]),
      edges: q('SELECT from_id, to_id FROM hom_edge WHERE hom = ? ORDER BY from_id').all(homId).map(r => [r.from_id, r.to_id]),
    }),
    // Changes when another connection commits, not for the commits of this one (SQLite: PRAGMA data_version).
    dataVersion: () => q('PRAGMA data_version').get().data_version,
    // The log since a seq, for a page that follows other sessions: n and seq tell whether an undo removed a row.
    logSince: seq => ({
      ...q('SELECT count(*) AS n, coalesce(max(seq), 0) AS seq FROM oplog').get(),
      rows: q('SELECT owner, scopes FROM oplog WHERE seq > ?').all(seq).map(r => ({ owner: r.owner, scopes: JSON.parse(r.scopes) })),
    }),
    history: () => q('SELECT name FROM oplog ORDER BY seq').all().map(r => r.name),
    openTasks: () => open.length,
    // The end of the session: its claims go, so that another session can write.
    // A shutdown can come while a run awaits a file read in a task: the delete of the claims must not be
    // inside that task, or db.close() discards it with the task.
    close: () => { while (open.length) rollback(); q('DELETE FROM writer WHERE owner = ?').run(owner.id); db.close() },
  }
}
