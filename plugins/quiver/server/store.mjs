// The store of quiver: graphs, their nodes and edges, and homomorphisms between graphs, in SQLite.
//
// Versions (plan 024, the Alloy model tools/quiver/alloy/versions.als):
// - Each commit is a version: its number is the seq of its row in "commits", one counter for the store.
// - A row lives from version v0 up to, but not including, v1. No v1: the row is alive at the head.
//   A version is read as the rows with v0 <= v and (v1 IS NULL or v1 > v).
// - SQLite cannot keep the two rules that make each version a well-formed graph, so this code keeps them:
//   the rows of one id never overlap in time, and each version of an edge has its two ends. A write
//   only ends a head row at the new version, and new rows start at the new version.
// - A hom is pinned to one version of its domain and one of its codomain, so later writes to the graphs
//   never break it. To map a newer version, make a new hom (it can copy the map of an older one).
//
// Every write runs in a task. A task is a named undo unit: a nested task joins the outer one, and
// a task that throws rolls back only itself. The writes of a task are kept, then merged and run as set
// operations at the next read or at the end of the task (the time measurement is in plan 024).
// So a write that names a row that does not exist fails at that later point, still inside its task, and
// the error drops every write kept since the last read. A nested task is the unit that fails alone.
//
// Undo (the TLA+ model tools/quiver/tla/Versions.tla) is a new version with the content from before the
// task, so the history only grows, and any session can take back a task of a session that ended.
//
// Views (plan 024, 0.4.0, the Alloy model tools/quiver/alloy/views.als): a view is a list of node ids with
// positions, pinned to a version of its graph. A view never changes and is never removed. A view name of a
// graph is a row like a node row, so a move of a name is a write of the graph, and undo moves it back: to a
// copy of the older view, a new id (revert).
// A view records its parent, as a git commit does (0.11, the Alloy model tools/quiver/alloy/parent.als): the view that
// a write started from. A name is a branch name: a move with view.name or a drop does not change the chain.
// The code keeps the three rules of the model: the ids of a view are nodes of its version, a name points
// only to a view of its own graph, and the view exists when the name moves to it.
//
// The sort of an edge (0.12, #167, the Alloy models tools/quiver/alloy/store.als and bc.als): an edge row is one
// fact, directed or undirected. An undirected edge is between src and tgt: the two columns hold its two ends, in
// the order that the write gave, and the order has no meaning. A hom keeps the sort, and the ends of an
// undirected edge match in either order (brokenEdges).
import { DatabaseSync } from 'node:sqlite'

// A graph id and a hom id are path parts of a URL: no slash, no dot.
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const KEY_MAX = 1024

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commits (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]', undo INTEGER REFERENCES commits(seq),
  -- base: the copy of an older store. An undo does not take it back.
  base INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS commits_owner ON commits(owner, seq);
CREATE UNIQUE INDEX IF NOT EXISTS commits_undo ON commits(undo) WHERE undo IS NOT NULL;
CREATE TABLE IF NOT EXISTS graph (id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS graph_head ON graph(id) WHERE v1 IS NULL;
CREATE TABLE IF NOT EXISTS node (
  graph TEXT NOT NULL, id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER,
  labels TEXT NOT NULL DEFAULT '[]', props TEXT NOT NULL DEFAULT '{}', CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS node_head ON node(graph, id) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS node_v ON node(graph, v0, v1);
CREATE INDEX IF NOT EXISTS node_v1 ON node(graph, v1);
-- node_head is partial, so it cannot serve a read by id at a version. Without node_id, the hom checks read
-- every node of the graph for each map row (#196).
CREATE INDEX IF NOT EXISTS node_id ON node(graph, id, v0);
-- The positions of 0.3. Nothing writes them since 0.4, which keeps positions in views; the rows stay for the
-- history, and the first open of 0.4 copies the head into views (viewsFromPositions).
CREATE TABLE IF NOT EXISTS pos (
  graph TEXT NOT NULL, id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, x REAL NOT NULL, y REAL NOT NULL,
  CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS pos_head ON pos(graph, id) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS pos_v1 ON pos(graph, v1);
CREATE TABLE IF NOT EXISTS edge (
  graph TEXT NOT NULL, id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER,
  src TEXT NOT NULL, tgt TEXT NOT NULL, label TEXT, props TEXT NOT NULL DEFAULT '{}',
  sort TEXT NOT NULL DEFAULT 'directed' CHECK (sort IN ('directed', 'undirected')), CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS edge_head ON edge(graph, id) WHERE v1 IS NULL;
-- Without these two, a removal reads every edge of the graph for each node (plan 024).
CREATE INDEX IF NOT EXISTS edge_src_head ON edge(graph, src) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS edge_tgt_head ON edge(graph, tgt) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS edge_v ON edge(graph, v0, v1);
CREATE INDEX IF NOT EXISTS edge_v1 ON edge(graph, v1);
-- edge_head is partial, so it cannot serve a read by id at a version. Without edge_id, the commit of a hom and
-- checkHom read every edge of the graph for each map row (#196).
CREATE INDEX IF NOT EXISTS edge_id ON edge(graph, id, v0);
-- Known limits of node_id and edge_id (0.7.1): an older store builds them at its first open, and the build
-- needs the write lock. While another connection holds a write transaction, that open waits for busy_timeout
-- and fails, until an open gets the lock. A 0.7.0 server that still runs on the store has no INDEXED BY, so
-- SQLite can plan its head reads through node_id or edge_id, which read each older version, until the server runs 0.7.1.
-- dv and cv: the versions of the domain and the codomain that the hom is pinned to.
CREATE TABLE IF NOT EXISTS hom (
  id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, dom TEXT NOT NULL, dv INTEGER NOT NULL, cod TEXT NOT NULL, cv INTEGER NOT NULL,
  CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS hom_head ON hom(id) WHERE v1 IS NULL;
CREATE TABLE IF NOT EXISTS hom_node (
  hom TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS hom_node_head ON hom_node(hom, from_id) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS hom_node_v1 ON hom_node(hom, v1);
CREATE TABLE IF NOT EXISTS hom_edge (
  hom TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS hom_edge_head ON hom_edge(hom, from_id) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS hom_edge_v1 ON hom_edge(hom, v1);
-- A view: made by the commit "made", pinned to version "at" of its graph, from the view "parent". Its rows never change.
CREATE TABLE IF NOT EXISTS view (id INTEGER PRIMARY KEY AUTOINCREMENT, graph TEXT NOT NULL, at INTEGER NOT NULL, made INTEGER NOT NULL,
  parent INTEGER REFERENCES view(id));
CREATE INDEX IF NOT EXISTS view_made ON view(made);
CREATE TABLE IF NOT EXISTS view_node (view INTEGER NOT NULL REFERENCES view(id), id TEXT NOT NULL, x REAL, y REAL, PRIMARY KEY (view, id)) WITHOUT ROWID;
-- The look of an edge of a view (0.7). An edge of a view comes from its version, so only an edge with a look has a row.
CREATE TABLE IF NOT EXISTS view_edge (view INTEGER NOT NULL REFERENCES view(id), id TEXT NOT NULL, look TEXT NOT NULL, PRIMARY KEY (view, id)) WITHOUT ROWID;
-- A view name of a graph, with a validity interval as a node row.
CREATE TABLE IF NOT EXISTS vname (
  graph TEXT NOT NULL, name TEXT NOT NULL, view INTEGER NOT NULL REFERENCES view(id), v0 INTEGER NOT NULL, v1 INTEGER,
  CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS vname_head ON vname(graph, name) WHERE v1 IS NULL;
-- One writer for each graph and each hom: the session that wrote it last while its process lives.
CREATE TABLE IF NOT EXISTS writer (scope TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS ids (id TEXT PRIMARY KEY);
`

// The rows of a scope: a graph is its row in "graph" and its nodes, positions and edges; a hom
// (scope "hom:<id>") is its row in "hom" and its map rows. COLS: the columns that an undo copies.
const SCOPE_TABLES = {
  graph: [['graph', 'id'], ['node', 'graph'], ['pos', 'graph'], ['edge', 'graph'], ['vname', 'graph']],
  hom: [['hom', 'id'], ['hom_node', 'hom'], ['hom_edge', 'hom']],
}
const COLS = {
  graph: ['id'], node: ['graph', 'id', 'labels', 'props'], pos: ['graph', 'id', 'x', 'y'],
  edge: ['graph', 'id', 'src', 'tgt', 'label', 'props', 'sort'], hom: ['id', 'dom', 'dv', 'cod', 'cv'],
  hom_node: ['hom', 'from_id', 'to_id'], hom_edge: ['hom', 'from_id', 'to_id'], vname: ['graph', 'name', 'view'],
}
const tablesOf = scope => scope.startsWith('hom:') ? [SCOPE_TABLES.hom, scope.slice(4)] : [SCOPE_TABLES.graph, scope]

const name = (what, v) => { if (typeof v !== 'string' || !NAME.test(v)) throw new Error(`${what} must be 1 to 64 letters, digits, "_" or "-": ${JSON.stringify(v)}`); return v }
// A view name is a part of the route of its page, and "v" is the part of the route of a view id.
const viewName = v => { if (typeof v !== 'string' || !NAME.test(v) || v === 'v') throw new Error(`a view name must be 1 to 64 letters, digits, "_" or "-", and not "v": ${JSON.stringify(v)}`); return v }
// A limit or an offset of a paged read. SQLite reads a negative LIMIT as no limit, so a negative value is refused, not passed on.
export const count = (what, v) => { if (!Number.isInteger(v) || v < 0) throw new Error(`${what} must be an integer of 0 or more: ${JSON.stringify(v)}`); return v }
// The eDSL gives these lists from the code of the sandbox, so their shape is checked here.
export const positionRows = rows => { if (!Array.isArray(rows) || !rows.every(Array.isArray)) throw new Error('positions must be a list of [id, x, y]'); return rows }
const viewId = v => { if (!Number.isInteger(v) || v < 1) throw new Error(`a view id must be a positive integer: ${JSON.stringify(v)}`); return v }
const key = (what, v) => { if (typeof v !== 'string' || !v || v.length > KEY_MAX) throw new Error(`${what} must be a string of 1 to ${KEY_MAX} characters: ${JSON.stringify(v)}`); return v }

const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

// The SQL condition for the rows of version ver (null: the head), on the columns of table alias t, and its
// arguments. The version is a bound parameter: a version in the SQL text would cache one statement per version.
function at(ver, t = '') {
  if (ver == null) return [`${t}v1 IS NULL`, []]
  if (!Number.isInteger(ver)) throw new Error(`a version must be an integer: ${JSON.stringify(ver)}`)
  return [`${t}v0 <= ? AND (${t}v1 IS NULL OR ${t}v1 > ?)`, [ver, ver]]
}

// Copy the head of a store of 0.2 (no versions) into an empty store, as one version.
// The write lock makes the check and the copy one step, so two sessions that start at once copy once.
function copyOld(db, from, owner) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (db.prepare('SELECT 1 FROM commits').get()) { db.exec('ROLLBACK'); return }
    db.prepare('ATTACH DATABASE ? AS old').run(from)
    const graphs = db.prepare('SELECT id FROM old.graph ORDER BY id').all().map(r => r.id)
    const homs = db.prepare('SELECT id FROM old.hom ORDER BY id').all().map(r => `hom:${r.id}`)
    const v = Number(db.prepare('INSERT INTO commits (name, owner, scopes, base) VALUES (?, ?, ?, 1)').run('copy of quiver.db', owner.id, JSON.stringify([...graphs, ...homs].sort())).lastInsertRowid)
    db.exec(`
      INSERT INTO graph (id, v0) SELECT id, ${v} FROM old.graph;
      INSERT INTO node (graph, id, v0, labels, props) SELECT graph, id, ${v}, labels, props FROM old.node;
      INSERT INTO pos (graph, id, v0, x, y) SELECT graph, id, ${v}, x, y FROM old.node WHERE x IS NOT NULL AND y IS NOT NULL;
      INSERT INTO edge (graph, id, v0, src, tgt, label, props) SELECT graph, id, ${v}, src, tgt, label, props FROM old.edge;
      INSERT INTO hom (id, v0, dom, dv, cod, cv) SELECT id, ${v}, dom, ${v}, cod, ${v} FROM old.hom;
      INSERT INTO hom_node (hom, from_id, to_id, v0) SELECT hom, from_id, to_id, ${v} FROM old.hom_node;
      INSERT INTO hom_edge (hom, from_id, to_id, v0) SELECT hom, from_id, to_id, ${v} FROM old.hom_edge;`)
    db.exec('COMMIT')
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e } finally { try { db.exec('DETACH DATABASE old') } catch {} }
}

// The positions of 0.3 are rows of the table pos. Each graph that has positions at the head gets a view of
// all its nodes, named main, in one base commit: an undo does not take it back. Once only, under the lock.
// The check runs first without the lock: an open must not wait for the open task of another connection.
const MIGRATE = 'SELECT 1 FROM pos WHERE v1 IS NULL AND NOT EXISTS (SELECT 1 FROM view) LIMIT 1'
function viewsFromPositions(db, owner) {
  if (!db.prepare(MIGRATE).get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const graphs = db.prepare('SELECT DISTINCT p.graph FROM pos p JOIN graph g ON g.id = p.graph AND g.v1 IS NULL WHERE p.v1 IS NULL ORDER BY 1').all().map(r => r.graph)
    if (db.prepare('SELECT 1 FROM view').get() || !graphs.length) { db.exec('ROLLBACK'); return }
    const v = Number(db.prepare('INSERT INTO commits (name, owner, scopes, base) VALUES (?, ?, ?, 1)').run('views from the positions of 0.3', owner.id, JSON.stringify(graphs)).lastInsertRowid)
    for (const g of graphs) {
      const w = Number(db.prepare('INSERT INTO view (graph, at, made) VALUES (?, ?, ?)').run(g, v, v).lastInsertRowid)
      db.prepare(`INSERT INTO view_node (view, id, x, y) SELECT ?, n.id, p.x, p.y FROM node n
        LEFT JOIN pos p ON p.graph = n.graph AND p.id = n.id AND p.v1 IS NULL WHERE n.graph = ? AND n.v1 IS NULL`).run(w, g)
      db.prepare("INSERT INTO vname (graph, name, view, v0) VALUES (?, 'main', ?, ?)").run(g, w, v)
    }
    db.exec('COMMIT')
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e }
}

// 0.4 kept a prop with the value null: the eDSL did not refuse it. 0.5 has no null in the eDSL (CLAUDE.md),
// so the first open removes each such key from the head rows, in one base commit: an undo does not take it
// back, and older versions keep their rows. A null inside a value is not a key, and it stays.
// The check runs at each open, without the lock (about 80 ms for 200k rows): a session of 0.4 that still
// runs on the same file can write a null prop after the first open of 0.5.
// Only props that are an object have keys: a list [1, null] became {"0": 1}, and the text null failed the open.
const NULL_KEYS = t => `SELECT DISTINCT ${t}.graph FROM ${t}, json_each(${t}.props) j WHERE ${t}.v1 IS NULL AND json_type(${t}.props) = 'object' AND j.type = 'null'`
const NULLS = `${NULL_KEYS('node')} UNION ${NULL_KEYS('edge')}`
function nullPropsRemoved(db, owner) {
  if (!db.prepare(`${NULLS} LIMIT 1`).get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const graphs = db.prepare(`${NULLS} ORDER BY 1`).all().map(r => r.graph)
    if (graphs.length) {
      const v = Number(db.prepare('INSERT INTO commits (name, owner, scopes, base) VALUES (?, ?, ?, 1)').run('remove the null props of 0.4', owner.id, JSON.stringify(graphs)).lastInsertRowid)
      for (const t of ['node', 'edge']) {
        const cols = COLS[t]
        const rows = db.prepare(`SELECT rowid AS r, ${cols.join(', ')} FROM ${t} WHERE v1 IS NULL AND json_type(${t}.props) = 'object' AND EXISTS (SELECT 1 FROM json_each(${t}.props) j WHERE j.type = 'null')`).all()
        const end = db.prepare(`UPDATE ${t} SET v1 = ? WHERE rowid = ?`)
        const ins = db.prepare(`INSERT INTO ${t} (${cols.join(', ')}, v0) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
        for (const row of rows) {
          const props = Object.fromEntries(Object.entries(JSON.parse(row.props)).filter(([, x]) => x !== null))
          end.run(v, row.r)
          ins.run(...cols.map(c => c === 'props' ? JSON.stringify(props) : row[c]), v)
        }
      }
    }
    db.exec('COMMIT')
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e }
}

// A look: the fields of the look of a node or an edge that the agent set, as [field, value] pairs in the
// order of LOOK. A field with no pair uses the default of the page. A look with no pair is stored as no look.
// Pairs and not an object with optional keys: no missing key means "no value" (dong3 CLAUDE.md).
export const LOOK = { node: ['radius', 'color', 'title'], edge: ['width', 'color', 'title'] }
const lookText = pairs => pairs.length ? JSON.stringify(pairs) : null
const lookRows = text => text == null ? [] : JSON.parse(text)

// 0.7 adds the look of a node to view_node. CREATE TABLE IF NOT EXISTS does not add a column to a table
// of 0.6, so each open adds it once. Two opens can race: the second ALTER fails with a duplicate column.
// It runs before the migrate branch of openStore, so also on a connection that only reads (a page): it writes only
// on a store of 0.6, and the page connection opens after the session connection, which has added the column then.
function lookColumn(db) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('view_node') WHERE name = 'look'").get()) return
  try { db.exec('ALTER TABLE view_node ADD COLUMN look TEXT') } catch (e) { if (!/duplicate column/.test(e.message)) throw e }
}

// 0.11 adds the parent of a view, as lookColumn adds the look. A view of an older store has no parent.
function parentColumn(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('view') WHERE name = 'parent'").get())
    try { db.exec('ALTER TABLE view ADD COLUMN parent INTEGER REFERENCES view(id)') } catch (e) { if (!/duplicate column/.test(e.message)) throw e }
  db.exec('CREATE INDEX IF NOT EXISTS view_parent ON view(parent) WHERE parent IS NOT NULL')
}

// 0.12 adds the sort of an edge, as lookColumn adds the look. SQLite gives each row of an older store the
// default, directed, and rewrites no row. An edge of a store of 0.2 (copyOld) gets the same default.
// Known limit: a server of 0.11 that still runs on the store writes each edge as directed, also the copy of an
// undirected edge that its undo or its setEdgeProps makes, and its hom check does not read the sort.
function sortColumn(db) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('edge') WHERE name = 'sort'").get()) return
  try { db.exec("ALTER TABLE edge ADD COLUMN sort TEXT NOT NULL DEFAULT 'directed' CHECK (sort IN ('directed', 'undirected'))") } catch (e) { if (!/duplicate column/.test(e.message)) throw e }
}

// owner: the session that opens the store. Each session has its own connection to the same file.
// from: the file of a store of 0.2, copied once into a new file.
// migrate: false for a connection that only reads (the pages): the migrations write, and their BEGIN IMMEDIATE
// waits for the write lock, so an open task of this process blocked the open for the busy timeout.
export function openStore(file, owner = { id: 'local', pid: process.pid }, { from, migrate = true } = {}) {
  const db = new DatabaseSync(file)
  // A failed open closes its connection: the server tries the open again at each run.
  try {
    // A task of another session holds the write lock of the file: wait for it, up to the timeout.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;')
    db.exec(SCHEMA)
    lookColumn(db)
    parentColumn(db)
    sortColumn(db)
    if (migrate) {
      if (from) copyOld(db, from, owner)
      viewsFromPositions(db, owner)
      nullPropsRemoved(db, owner)
    }
  } catch (e) { db.close(); throw e }
  const cache = new Map()
  const q = sql => { let s = cache.get(sql); if (!s) cache.set(sql, s = db.prepare(sql)); return s }

  // The open tasks, outermost first, each with the state at its start.
  // A nested rollback restores scopes too, because ROLLBACK TO also removes the writer rows of its claims.
  const open = []
  let v = null              // the version of the outermost open task
  let undoOf = null         // the version that the open task takes back, for an undo
  let touched = new Set()   // the homs whose map rows changed in the outermost task
  let made = new Set()      // the homs that the outermost task made: their pins are set at the commit
  let scopes = new Set()    // the graphs and homs (hom:<id>) that the outermost task claimed
  let written = new Set()   // the scopes whose rows a write of the outermost task changed: the scopes of its commit
  let pending = []          // the kept writes: [kind, target, items]
  let views = new Set()     // the views that the outermost task made: they make it commit, and it checks those pinned to its version

  // --- claims

  // A write claims its graph or hom for this session. The claim is a lock, not data.
  function writing(scope) {
    if (!open.length) throw new Error('a write must run in a task')
    if (scopes.has(scope)) return
    const w = q('SELECT owner, pid FROM writer WHERE scope = ?').get(scope)
    if (w && w.owner !== owner.id && alive(w.pid)) throw new Error(`${scope} is written by another session (pid ${w.pid})`)
    q('INSERT OR REPLACE INTO writer (scope, owner, pid) VALUES (?, ?, ?)').run(scope, owner.id, owner.pid)
    scopes.add(scope)
  }
  function keep(kind, target, items) {
    if (!items.length) return
    const last = pending.at(-1)
    // Merge: writes of one kind to one target next to each other become one set operation.
    // A loop, not push(...items): a spread of more than about 125 000 items overflows the stack.
    if (last && last[0] === kind && last[1] === target) for (const item of items) last[2].push(item)
    else pending.push([kind, target, [...items]])
  }

  // --- the set operations, on version v

  // The writes to temp.ids are counted apart, so that changes() counts only the rows of the store.
  let idChanges = 0
  function loadIds(list) {
    idChanges += Number(q('DELETE FROM temp.ids').run().changes)
    const ins = q('INSERT OR IGNORE INTO temp.ids (id) VALUES (?)')
    for (const id of list) idChanges += Number(ins.run(id).changes)
  }
  const IN_IDS = 'id IN (SELECT id FROM temp.ids)'
  function mustExist(table, graph, list) {
    loadIds(list)
    // ORDER BY: the error names the smallest id that is missing, whatever plan SQLite picks.
    const m = q(`SELECT id FROM temp.ids i WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.graph = ? AND t.id = i.id AND t.v1 IS NULL) ORDER BY i.id LIMIT 1`).get(graph)
    if (m) throw new Error(`no ${table} ${JSON.stringify(m.id)} in graph ${graph}`)
  }
  function mustBeNew(table, graph, list) {
    const seen = new Set()
    for (const id of list) { if (seen.has(id)) throw new Error(`${table} ${JSON.stringify(id)} is given twice for graph ${graph}`); seen.add(id) }
    loadIds(list)
    // ORDER BY: the error names the smallest id that exists, whatever plan SQLite picks.
    const p = q(`SELECT id FROM temp.ids i WHERE EXISTS (SELECT 1 FROM ${table} t WHERE t.graph = ? AND t.id = i.id AND t.v1 IS NULL) ORDER BY i.id LIMIT 1`).get(graph)
    if (p) throw new Error(`${table} ${JSON.stringify(p.id)} exists in graph ${graph}`)
  }
  // End the head rows that match: a row that this version made is deleted, so that no row has v0 = v1. head is the
  // head index that serves where: without it, SQLite can read every head row of the graph, or every version of an id
  // (for vname the hint changes no plan: SQLite picks vname_head without it. The plan test checks the hints of the
  // other tables).
  function end(table, head, where, args) {
    q(`DELETE FROM ${table} INDEXED BY ${head} WHERE v1 IS NULL AND v0 = ? AND ${where}`).run(v, ...args)
    q(`UPDATE ${table} INDEXED BY ${head} SET v1 = ? WHERE v1 IS NULL AND ${where}`).run(v, ...args)
  }
  const graphExists = g => { if (!q('SELECT 1 FROM graph WHERE id = ? AND v1 IS NULL').get(g)) throw new Error(`no graph ${JSON.stringify(g)}`) }
  function homOf(id) {
    const h = q('SELECT id, dom, dv, cod, cv FROM hom WHERE id = ? AND v1 IS NULL').get(id)
    if (!h) throw new Error(`no hom ${JSON.stringify(id)}`)
    return h
  }

  const RUN = {
    addGraph(_, ids) {
      for (const id of ids) {
        if (q('SELECT 1 FROM graph WHERE id = ? AND v1 IS NULL').get(id)) throw new Error(`graph ${JSON.stringify(id)} exists`)
        q('INSERT INTO graph (id, v0) VALUES (?, ?)').run(id, v)
      }
    },
    addNodes(graph, nodes) {
      graphExists(graph)
      mustBeNew('node', graph, nodes.map(n => n.id))
      const ins = q('INSERT INTO node (graph, id, v0, labels, props) VALUES (?, ?, ?, ?, ?)')
      for (const n of nodes) ins.run(graph, n.id, v, n.labels, n.props)
    },
    addEdges(graph, edges) {
      graphExists(graph)
      mustBeNew('edge', graph, edges.map(e => e.id))
      mustExist('node', graph, edges.flatMap(e => [e.src, e.tgt]))
      const ins = q('INSERT INTO edge (graph, id, v0, src, tgt, label, props, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      for (const e of edges) ins.run(graph, e.id, v, e.src, e.tgt, e.label, e.props, e.sort)
    },
    // A node goes with its edges and its position. Homs keep their pinned versions.
    removeNodes(graph, ids) {
      mustExist('node', graph, ids)
      end('edge', 'edge_src_head', 'graph = ? AND src IN (SELECT id FROM temp.ids)', [graph])
      end('edge', 'edge_tgt_head', 'graph = ? AND tgt IN (SELECT id FROM temp.ids)', [graph])
      end('pos', 'pos_head', `graph = ? AND ${IN_IDS}`, [graph])
      end('node', 'node_head', `graph = ? AND ${IN_IDS}`, [graph])
    },
    removeEdges(graph, ids) {
      mustExist('edge', graph, ids)
      end('edge', 'edge_head', `graph = ? AND ${IN_IDS}`, [graph])
    },
    setNodeProps: (graph, patches) => setProps('node', graph, patches),
    setEdgeProps: (graph, patches) => setProps('edge', graph, patches),
    addHom(_, homs) {
      for (const { id, dom, cod, from } of homs) {
        graphExists(dom); graphExists(cod)
        if (q('SELECT 1 FROM hom WHERE id = ? AND v1 IS NULL').get(id)) throw new Error(`hom ${JSON.stringify(id)} exists`)
        q('INSERT INTO hom (id, v0, dom, dv, cod, cv) VALUES (?, ?, ?, ?, ?, ?)').run(id, v, dom, v, cod, v)
        made.add(id); touched.add(id)
        if (from != null) {
          homOf(from)
          for (const t of ['hom_node', 'hom_edge']) q(`INSERT INTO ${t} (hom, from_id, to_id, v0) SELECT ?, from_id, to_id, ? FROM ${t} WHERE hom = ? AND v1 IS NULL`).run(id, v, from)
        }
      }
    },
    mapNodes: (hom, pairs) => map('hom_node', hom, pairs),
    mapEdges: (hom, pairs) => map('hom_edge', hom, pairs),
    // The moves of a batch are checked in order, so each one sees the moves before it: a name that the task
    // made can be removed, and a second removal fails as it does in another task. Only the net move of each
    // name is written, so a name that ends on the view that it had writes no row, and a task that moves a
    // name away and back makes no version. A move to null removes the name: the views stay, and an undo
    // gives it back. Limit: the net move is per batch, and a read flushes the batch. A task that moves a name
    // away, reads, and moves it back makes a version, as a task that adds a node and removes it does.
    nameView(graph, moves) {
      graphExists(graph)
      const had = new Map(), now = new Map()
      const current = nm => {
        if (!had.has(nm)) had.set(nm, q('SELECT view FROM vname WHERE graph = ? AND name = ? AND v1 IS NULL').get(graph, nm)?.view ?? null)
        return now.has(nm) ? now.get(nm) : had.get(nm)
      }
      for (const [nm, w] of moves) {
        if (w == null && current(nm) == null) throw new Error(`no view named ${nm} in graph ${graph}`)
        if (w != null) {
          const row = viewRow(w)
          if (row.graph !== graph) throw new Error(`view ${w} is a view of graph ${row.graph}, not of ${graph}`)
          current(nm)
        }
        now.set(nm, w)
      }
      for (const [nm, w] of now) {
        if (had.get(nm) === w) continue
        end('vname', 'vname_head', 'graph = ? AND name = ?', [graph, nm])
        if (w != null) q('INSERT INTO vname (graph, name, view, v0) VALUES (?, ?, ?, ?)').run(graph, nm, w, v)
      }
    },
  }
  function viewRow(w) {
    const row = q('SELECT id, graph, at, made FROM view WHERE id = ?').get(w)
    if (!row) throw new Error(`no view ${w}`)
    return row
  }
  // A key with the value null is removed. The patches of one id apply in order.
  // Here, in map and in nameView, a row that keeps its value is not written again: a task that changes
  // no row makes no version (Versions.tla, Do).
  function setProps(table, graph, patches) {
    const byId = new Map()
    for (const [id, patch] of patches) byId.set(id, [...(byId.get(id) ?? []), patch])
    mustExist(table, graph, [...byId.keys()])
    const cols = COLS[table]
    const rows = q(`SELECT ${cols.join(', ')} FROM ${table} INDEXED BY ${table}_head WHERE graph = ? AND v1 IS NULL AND ${IN_IDS}`).all(graph)
      .map(r => {
        const props = JSON.parse(r.props)
        for (const patch of byId.get(r.id)) for (const [k, val] of Object.entries(patch)) { if (val === null) delete props[k]; else props[k] = val }
        return { ...r, props: JSON.stringify(props), same: JSON.stringify(props) === r.props }
      })
      .filter(r => !r.same)
    loadIds(rows.map(r => r.id))
    end(table, `${table}_head`, `graph = ? AND ${IN_IDS}`, [graph])
    const ins = q(`INSERT INTO ${table} (${cols.join(', ')}, v0) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
    for (const r of rows) ins.run(...cols.map(c => r[c]), v)
  }
  // A pair whose source is mapped already gets the new target. The last pair of a source wins.
  function map(table, homId, pairs) {
    homOf(homId)
    touched.add(homId)
    const last = new Map(pairs)
    loadIds([...last.keys()])
    for (const m of q(`SELECT from_id, to_id FROM ${table} INDEXED BY ${table}_head WHERE hom = ? AND v1 IS NULL AND from_id IN (SELECT id FROM temp.ids)`).all(homId))
      if (last.get(m.from_id) === m.to_id) last.delete(m.from_id)
    loadIds([...last.keys()])
    end(table, `${table}_head`, 'hom = ? AND from_id IN (SELECT id FROM temp.ids)', [homId])
    const ins = q(`INSERT INTO ${table} (hom, from_id, to_id, v0) VALUES (?, ?, ?, ?)`)
    for (const [from, to] of last) ins.run(homId, from, to, v)
  }

  const changes = () => q('SELECT total_changes() AS n').get().n - idChanges
  const scopesOf = (kind, target, items) =>
    kind === 'addGraph' ? items : kind === 'addHom' ? items.map(h => `hom:${h.id}`) : kind.startsWith('map') ? [`hom:${target}`] : [target]

  // Run the kept writes. If one fails, none of them stays: the task can go on, or roll back.
  function flush() {
    if (!pending.length) return
    const list = pending, before = { touched: new Set(touched), made: new Set(made), written: new Set(written) }
    pending = []
    db.exec('SAVEPOINT flush')
    try {
      for (const [kind, target, items] of list) {
        const n = changes()
        RUN[kind](target, items)
        // A scope that is claimed but not changed is not in the commit: undo(graph) must not select the task.
        if (changes() > n) for (const sc of scopesOf(kind, target, items)) written.add(sc)
      }
      db.exec('RELEASE flush')
    } catch (e) {
      // The homs that the failed writes made or mapped are gone with them: the commit must not check them.
      db.exec('ROLLBACK TO flush'); db.exec('RELEASE flush')
      ;({ touched, made, written } = before)
      throw e
    }
  }

  // --- tasks

  function begin(taskName) {
    if (typeof taskName !== 'string' || !taskName) throw new Error('a task needs a name')
    if (!open.length) {
      db.exec('BEGIN IMMEDIATE')
      // The write lock is held from here to the commit, so the versions are in the order of the commits.
      v = Number(q('INSERT INTO commits (name, owner) VALUES (?, ?)').run(taskName, owner.id).lastInsertRowid)
      undoOf = null; touched = new Set(); made = new Set(); scopes = new Set(); written = new Set(); pending = []; views = new Set()
    } else {
      flush()
      db.exec(`SAVEPOINT t${open.length}`)
    }
    open.push({ name: taskName, written: new Set(written), scopes: new Set(scopes), touched: new Set(touched), made: new Set(made), views: new Set(views) })
  }

  function rollback() {
    const t = open.pop()
    if (!t) throw new Error('no open task')
    pending = []
    if (!open.length) { db.exec('ROLLBACK'); v = null; scopes = new Set(); touched = new Set(); made = new Set(); written = new Set(); views = new Set() }
    else { db.exec(`ROLLBACK TO t${open.length}`); db.exec(`RELEASE t${open.length}`); ({ scopes, touched, made, written, views } = t) }
  }

  function commit() {
    const t = open.at(-1)
    if (!t) throw new Error('no open task')
    try { flush() } catch (e) { rollback(); throw e }
    if (open.length > 1) { open.pop(); db.exec(`RELEASE t${open.length}`); return }
    // A new hom is pinned to the head version of each graph: this version if the task wrote the graph.
    for (const id of made) {
      const h = homOf(id)
      q('UPDATE hom SET dv = ?, cv = ? WHERE id = ? AND v1 IS NULL').run(written.has(h.dom) ? v : headOf(h.dom), written.has(h.cod) ? v : headOf(h.cod), id)
    }
    const errors = [...touched].filter(id => q('SELECT 1 FROM hom WHERE id = ? AND v1 IS NULL').get(id)).flatMap(problems)
    // A later write of this task can remove a node of a view that the task pinned to its version.
    for (const w of views) {
      const gone = q(`SELECT vn.id FROM view_node vn JOIN view w ON w.id = vn.view WHERE vn.view = ? AND w.at = ?
        AND NOT EXISTS (SELECT 1 FROM node n WHERE n.graph = w.graph AND n.id = vn.id AND n.v1 IS NULL) ORDER BY 1 LIMIT 5`).all(w, v).map(r => JSON.stringify(r.id))
      if (gone.length) errors.push(`view ${w} has nodes that its version does not have: ${gone.join(', ')}`)
      // The same for an edge look: a look whose edge is gone is listed by view.edgeLooks and drawn by no page.
      const lost = q(`SELECT ve.id FROM view_edge ve JOIN view w ON w.id = ve.view WHERE ve.view = ? AND w.at = ?
        AND NOT EXISTS (SELECT 1 FROM edge e WHERE e.graph = w.graph AND e.id = ve.id AND e.v1 IS NULL) ORDER BY 1 LIMIT 5`).all(w, v).map(r => JSON.stringify(r.id))
      if (lost.length) errors.push(`view ${w} has looks of edges that its version does not have: ${lost.join(', ')}`)
      // A later write can also replace the edge with one of the same id and an end outside the view.
      const out = q(`SELECT ve.id FROM view_edge ve JOIN view w ON w.id = ve.view JOIN edge e ON e.graph = w.graph AND e.id = ve.id AND e.v1 IS NULL
        WHERE ve.view = ? AND w.at = ? AND (NOT EXISTS (SELECT 1 FROM view_node m WHERE m.view = ve.view AND m.id = e.src) OR NOT EXISTS (SELECT 1 FROM view_node m WHERE m.view = ve.view AND m.id = e.tgt))
        ORDER BY 1 LIMIT 5`).all(w, v).map(r => JSON.stringify(r.id))
      if (out.length) errors.push(`view ${w} has looks of edges with an end outside the view: ${out.join(', ')}`)
    }
    if (errors.length) {
      rollback()
      throw new Error(`task "${t.name}" rolled back: ${errors.join('; ')}`)
    }
    open.pop()
    try {
      if (!written.size && !views.size) { db.exec('ROLLBACK'); return }
      q('UPDATE commits SET scopes = ?, undo = ? WHERE seq = ?').run(JSON.stringify([...written].sort()), undoOf, v)
      db.exec('COMMIT')
    } catch (e) {
      // open is empty now: a transaction left open here would make each later begin fail.
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    } finally { v = null }
  }

  // A synchronous body only. An async body (the eDSL) uses begin, commit and rollback.
  function task(taskName, body) {
    begin(taskName)
    let r
    try { r = body() } catch (e) { rollback(); throw e }
    commit()
    return r
  }

  // --- versions and undo

  // The latest committed version that wrote a scope, or 0.
  const headOf = scope => q('SELECT coalesce(max(c.seq), 0) AS v FROM commits c, json_each(c.scopes) j WHERE j.value = ? AND c.seq <> ?').get(scope, v ?? -1).v
  const LIVE = 'c.undo IS NULL AND NOT EXISTS (SELECT 1 FROM commits u WHERE u.undo = c.seq)'
  const latestLive = scope => q(`SELECT c.seq, c.name, c.scopes, c.base FROM commits c, json_each(c.scopes) j WHERE j.value = ? AND ${LIVE} ORDER BY c.seq DESC LIMIT 1`).get(scope)

  // Take back the latest live task of this session; with a graph, or with {hom}, the latest live task
  // that wrote it. Refused when a later live task wrote another graph or hom of that task
  // (Versions.tla, NoGuard.cfg).
  // A target of undo and history: a graph id, or {hom: id}.
  const scopeOfTarget = target => target == null ? null : typeof target === 'object' ? `hom:${name('a hom id', target.hom)}` : name('a graph id', target)

  // The task is selected and checked under the write lock: a task of another session can commit while the
  // undo waits for the lock, and an undo checked before it would take that task back unseen.
  function undo(target) {
    if (open.length) throw new Error('undo cannot run in a task')
    const scope = scopeOfTarget(target)
    begin('undo')
    let c
    try {
      c = scope == null
        ? q(`SELECT c.seq, c.name, c.scopes, c.base FROM commits c WHERE c.owner = ? AND c.seq <> ? AND c.scopes <> '[]' AND ${LIVE} ORDER BY c.seq DESC LIMIT 1`).get(owner.id, v)
        : latestLive(scope)
      if (!c || c.base) { rollback(); return null }
      const cs = JSON.parse(c.scopes)
      for (const s of cs) {
        const later = latestLive(s)
        if (later.seq !== c.seq) throw new Error(`cannot undo "${c.name}": the later task "${later.name}" changed ${s}`)
      }
      q('UPDATE commits SET name = ? WHERE seq = ?').run(`undo ${c.name}`, v)
      undoOf = c.seq
      for (const s of cs) { writing(s); revert(s, c.seq); written.add(s) }
    } catch (e) { rollback(); throw e }
    commit()
    return c.name
  }
  // Give scope s the content that it had just before version c: end the head rows that c or a later
  // version made, and copy the rows of version c - 1 that are not at the head.
  function revert(scope, c) {
    const [tables, id] = tablesOf(scope)
    const heads = scope.startsWith('hom:') ? null : new Map(q('SELECT name, view FROM vname WHERE graph = ? AND v1 IS NULL').all(id).map(r => [r.name, r.view]))
    for (const [table, col] of tables) {
      q(`UPDATE ${table} SET v1 = ? WHERE ${col} = ? AND v1 IS NULL AND v0 >= ?`).run(v, id, c)
      const cols = COLS[table].join(', ')
      q(`INSERT INTO ${table} (${cols}, v0) SELECT ${cols}, ? FROM ${table} WHERE ${col} = ? AND v0 < ? AND v1 >= ? AND v1 <> ?`).run(v, id, c, c, v)
    }
    // A page follows the newest id of its name, and a page at an older id shows the hint (#190). If an undo
    // gave a name its older id again, a page that the human left at that id would look new. So each name
    // that the undo moves goes to a copy of its older view: only id and made are new, as in git revert. The parent of
    // the copy is the head of the name that the undo ends, or for the undo of a drop, the view where the name was dropped.
    if (!heads) return
    for (const r of q('SELECT rowid, name, view FROM vname WHERE graph = ? AND v0 = ? AND v1 IS NULL').all(id, v))
      q('UPDATE vname SET view = ? WHERE rowid = ?').run(copyView(r.view, heads.get(r.name) ?? r.view), r.rowid)
  }
  // INSERT ... VALUES, not INSERT ... SELECT: with foreign keys on, the plan of an INSERT ... SELECT into view scans the
  // tables that refer to view.
  function copyView(w, parent) {
    const { graph, at } = viewRow(w)
    const copy = Number(q('INSERT INTO view (graph, at, made, parent) VALUES (?, ?, ?, ?)').run(graph, at, v, parent).lastInsertRowid)
    q('INSERT INTO view_node (view, id, x, y, look) SELECT ?, id, x, y, look FROM view_node WHERE view = ?').run(copy, w)
    q('INSERT INTO view_edge (view, id, look) SELECT ?, id, look FROM view_edge WHERE view = ?').run(copy, w)
    return copy
  }

  // --- reads

  // What is wrong with a hom, read on its pinned versions: map rows outside its graphs, and mapped edges
  // whose image has another sort, or whose ends do not map to the ends of their image.
  function problems(id) {
    const h = homOf(id), out = []
    for (const [t, side, g, ver, col] of [['node', 'domain', h.dom, h.dv, 'from_id'], ['node', 'codomain', h.cod, h.cv, 'to_id'], ['edge', 'domain', h.dom, h.dv, 'from_id'], ['edge', 'codomain', h.cod, h.cv, 'to_id']]) {
      const [w, a] = at(ver, 'x.')
      const bad = q(`SELECT m.${col} AS id FROM hom_${t} m WHERE m.hom = ? AND m.v1 IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.graph = ? AND x.id = m.${col} AND ${w}) ORDER BY 1 LIMIT 5`).all(id, g, ...a).map(r => JSON.stringify(r.id))
      if (bad.length) out.push(`hom ${id} maps ${t}s that are not in its ${side} ${g} (version ${ver}): ${bad.join(', ')}`)
    }
    const broken = brokenEdges(h)
    if (broken.length) out.push(`hom ${id}: these mapped edges do not go to an edge of their sort between the images of their ends: ${broken.join(', ')}`)
    return out
  }
  // An edge is broken when its image has another sort, or when the images of its ends are not the ends of its
  // image: in the same order, or for an undirected edge in either order (the Alloy model store.als, keeps).
  // IS and IS NOT, not = and <>: an end with no map row gives NULL (store.als, mappedEdgeHasMappedEnds), and
  // NOT (NULL = x) is NULL, which would pass.
  const brokenEdges = (h, [we, ae] = at(h.dv, 'e.'), [wf, af] = at(h.cv, 'f.')) => q(`
    SELECT he.from_id AS id FROM hom_edge he
    JOIN edge e ON e.graph = ? AND e.id = he.from_id AND ${we}
    JOIN edge f ON f.graph = ? AND f.id = he.to_id AND ${wf}
    LEFT JOIN hom_node ns ON ns.hom = he.hom AND ns.from_id = e.src AND ns.v1 IS NULL
    LEFT JOIN hom_node nt ON nt.hom = he.hom AND nt.from_id = e.tgt AND nt.v1 IS NULL
    WHERE he.hom = ? AND he.v1 IS NULL AND (e.sort IS NOT f.sort OR NOT (
      (ns.to_id IS f.src AND nt.to_id IS f.tgt) OR (e.sort = 'undirected' AND ns.to_id IS f.tgt AND nt.to_id IS f.src)))
    ORDER BY he.from_id`).all(h.dom, ...ae, h.cod, ...af, h.id).map(r => r.id)

  function checkHom(homId) {
    name('a hom id', homId)
    flush()
    const h = homOf(homId)
    const [w, a] = at(h.dv)
    const unmapped = (t, m) => q(`SELECT count(*) AS n FROM ${t} WHERE graph = ? AND ${w} AND id NOT IN (SELECT from_id FROM ${m} WHERE hom = ? AND v1 IS NULL)`).get(h.dom, ...a, h.id).n
    return {
      unmappedNodes: unmapped('node', 'hom_node'),
      unmappedEdges: unmapped('edge', 'hom_edge'),
      broken: brokenEdges(h),
      dom: { graph: h.dom, version: h.dv, head: headOf(h.dom) },
      cod: { graph: h.cod, version: h.cv, head: headOf(h.cod) },
    }
  }

  const page = ({ limit = 1000, offset = 0 } = {}) => [count('limit', limit), count('offset', offset)]
  // The values that SQLite can compare with a JSON value. An object or an array would give a raw SQLite error.
  const scalar = v => v === null || ['string', 'number', 'boolean', 'bigint'].includes(typeof v)
  // A head read by ids names its head index: without it, SQLite can pick the index (graph, id, v0), which reads each
  // older version of each id. A read at a version needs that index.
  const byIds = (t, { ids, version }) => ids !== undefined && version == null ? ` INDEXED BY ${t}_head` : ''
  // A filter of nodes or edges: { label, where: { key: value }, ids }. A key goes in as a JSON path parameter, not as SQL.
  function filter(t, { label, where = {}, ids } = {}) {
    const sql = [], args = []
    // json_each and not temp.ids: a read then writes nothing. With 10000 ids on a graph of 16621 nodes, it took 5 ms
    // and temp.ids took 22 ms. SQLite looks each id up in the index (graph, id).
    if (ids !== undefined) {
      if (!Array.isArray(ids) || !ids.every(i => typeof i === 'string')) throw new Error('ids must be a list of strings')
      sql.push('id IN (SELECT value FROM json_each(?))')
      args.push(JSON.stringify(ids))
    }
    if (label != null) {
      sql.push(t === 'node' ? 'EXISTS (SELECT 1 FROM json_each(labels) WHERE value = ?)' : 'label = ?')
      if (typeof label !== 'string') throw new Error(`label must be a string: ${JSON.stringify(label)}`)
      args.push(label)
    }
    for (const [k, val] of Object.entries(where)) {
      if (!scalar(val)) throw new Error(`a where value must be a string, a number or a boolean: ${JSON.stringify(k)}`)
      // SQLite reads a JSON true as 1 and false as 0, so the JSON type is compared too: {k: true} matched k: 1.
      const at = `$.${JSON.stringify(k)}`
      if (typeof val === 'boolean') { sql.push('json_type(props, ?) = ?'); args.push(at, String(val)) }
      else if (val === null) { sql.push('json_extract(props, ?) = ?'); args.push(at, val) }
      else {
        sql.push(`json_type(props, ?) ${typeof val === 'string' ? "= 'text'" : "IN ('integer', 'real')"} AND json_extract(props, ?) = ?`)
        args.push(at, at, val)
      }
    }
    return [sql.map(x => ` AND ${x}`).join(''), args]
  }
  const nodeRow = r => ({ id: r.id, labels: JSON.parse(r.labels), props: JSON.parse(r.props) })
  // A directed edge has src and tgt, and an undirected edge has ends: the shape of the ends that addEdges takes.
  const edgeRow = r => ({ id: r.id, ...(r.sort === 'undirected' ? { ends: [r.src, r.tgt] } : { src: r.src, tgt: r.tgt }), label: r.label, props: JSON.parse(r.props) })
  // Each read first runs the kept writes of the open task, so that it sees them.
  const read = fn => (...args) => { flush(); return fn(...args) }
  // The id comes from the code of the agent: without this check, an object gives a raw SQLite error.
  // The check comes before the kept writes run, so that a bad id gives its own error.
  const ofGraph = fn => (graph, ...rest) => read(fn)(name('a graph id', graph), ...rest)
  const notOpen = () => v ?? -1

  // --- writes: checked here, kept, and run later (see flush)

  const W = {
    addGraph(id) { writing(name('a graph id', id)); keep('addGraph', null, [id]) },
    addNodes(graph, nodes) {
      writing(name('a graph id', graph))
      keep('addNodes', graph, nodes.map(n => {
        const labels = n.labels ?? []
        if (!Array.isArray(labels) || !labels.every(l => typeof l === 'string')) throw new Error(`labels of node ${JSON.stringify(n.id)} must be a list of strings`)
        return { id: key('a node id', n.id), labels: JSON.stringify(labels), props: JSON.stringify(n.props ?? {}) }
      }))
    },
    addEdges(graph, edges) {
      writing(name('a graph id', graph))
      // {id, src, tgt}: a directed edge. {id, ends: [a, b]}: an undirected edge between a and b.
      keep('addEdges', graph, edges.map(e => {
        const [src, tgt, sort] = e.ends == null ? [key('a source', e.src), key('a target', e.tgt), 'directed']
          : [key('an end', e.ends[0]), key('an end', e.ends[1]), 'undirected']
        return { id: key('an edge id', e.id), src, tgt, sort, label: e.label ?? null, props: JSON.stringify(e.props ?? {}) }
      }))
    },
    removeNodes(graph, ids) { writing(name('a graph id', graph)); keep('removeNodes', graph, ids.map(id => key('a node id', id))) },
    removeEdges(graph, ids) { writing(name('a graph id', graph)); keep('removeEdges', graph, ids.map(id => key('an edge id', id))) },
    setNodeProps(graph, patches) { writing(name('a graph id', graph)); keep('setNodeProps', graph, patches.map(([id, p]) => [key('a node id', id), p])) },
    setEdgeProps(graph, patches) { writing(name('a graph id', graph)); keep('setEdgeProps', graph, patches.map(([id, p]) => [key('an edge id', id), p])) },
    // from: an older hom whose map is copied. The commit checks the copy as it checks any map.
    addHom(id, dom, cod, { from } = {}) {
      writing(`hom:${name('a hom id', id)}`)
      keep('addHom', null, [{ id, dom: name('a graph id', dom), cod: name('a graph id', cod), from: from == null ? null : name('a hom id', from) }])
    },
    mapNodes(homId, pairs) { writing(`hom:${name('a hom id', homId)}`); keep('mapNodes', homId, pairs.map(([a, b]) => [key('a node id', a), key('a node id', b)])) },
    mapEdges(homId, pairs) { writing(`hom:${name('a hom id', homId)}`); keep('mapEdges', homId, pairs.map(([a, b]) => [key('an edge id', a), key('an edge id', b)])) },
    nameView(graph, nm, w) { writing(name('a graph id', graph)); keep('nameView', graph, [[viewName(nm), viewId(w)]]) },
    dropName(graph, nm) { writing(name('a graph id', graph)); keep('nameView', graph, [[viewName(nm), null]]) },
    // ids: the nodes of the view (all nodes of the version when left out). version: the version to pin to;
    // with none, the view is pinned to the newest version of the graph. positions: [[id, x, y]].
    // looks: [[node id, look]]. edges: [[edge id, look]], each an edge of the version with its two ends in
    // the view, else an error. carried: [[edge id, look]] from an older view: an edge that is not in this
    // view loses its look with no error, as a node that the newest version removed leaves a view.
    // parent: the view of the same graph that the write started from (ops.mjs), or null.
    // A view claims nothing: no other session can change it.
    makeView(graph, { ids, version, positions = [], looks = [], edges = [], carried = [], parent = null } = {}) {
      name('a graph id', graph)
      if (!open.length) throw new Error('a write must run in a task')
      if (version != null && (!Number.isInteger(version) || version < 1 || version > v)) throw new Error(`version must be an earlier version: ${JSON.stringify(version)}`)
      if (version === v) version = null
      flush()
      graphExists(graph)
      const [w0, a0] = at(version ?? null)
      if (ids != null && !Array.isArray(ids)) throw new Error('ids must be a list of node ids')
      positionRows(positions)
      if (ids == null) ids = q(`SELECT id FROM node WHERE graph = ? AND ${w0} ORDER BY id`).all(graph, ...a0).map(r => r.id)
      ids = ids.map(id => key('a node id', id))
      loadIds(ids)
      const [w, a] = at(version ?? null, 'n.')
      const m = q(`SELECT i.id FROM temp.ids i WHERE NOT EXISTS (SELECT 1 FROM node n WHERE n.graph = ? AND n.id = i.id AND ${w}) LIMIT 1`).get(graph, ...a)
      if (m) throw new Error(`no node ${JSON.stringify(m.id)} in graph ${graph}${version == null ? '' : ` at version ${version}`}`)
      const pos = new Map()
      const inView = new Set(ids)
      for (const [id, x, y] of positions) {
        if (!inView.has(id)) throw new Error(`position of node ${JSON.stringify(id)}, which is not in the view`)
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`position of node ${JSON.stringify(id)} must be two finite numbers`)
        pos.set(id, [x, y])
      }
      const look = new Map()
      for (const [id, l] of looks) {
        if (!inView.has(id)) throw new Error(`look of node ${JSON.stringify(id)}, which is not in the view`)
        look.set(id, l)
      }
      // An edge of the view: an edge of its version whose two ends are in the view (temp.ids holds the ids).
      const [we, ae] = at(version ?? null, 'e.')
      const among = q(`SELECT 1 FROM edge e WHERE e.graph = ? AND e.id = ? AND ${we} AND e.src IN (SELECT id FROM temp.ids) AND e.tgt IN (SELECT id FROM temp.ids)`)
      const edgeLook = new Map()
      for (const [id, l] of carried) if (among.get(graph, key('an edge id', id), ...ae)) edgeLook.set(id, l)
      for (const [id, l] of edges) {
        if (!among.get(graph, key('an edge id', id), ...ae)) throw new Error(`look of edge ${JSON.stringify(id)}, which is not in the view: the view shows an edge of its version whose two ends are in it`)
        edgeLook.set(id, l)
      }
      // As a hom: a task that did not write the graph yet pins the view to the head of the graph, a version
      // that g.history(graph) lists. The content is the same as at the version of this task.
      const pin = version ?? (written.has(graph) ? v : headOf(graph))
      const id = Number(q('INSERT INTO view (graph, at, made, parent) VALUES (?, ?, ?, ?)').run(graph, pin, v, parent).lastInsertRowid)
      const ins = q('INSERT OR IGNORE INTO view_node (view, id, x, y, look) VALUES (?, ?, ?, ?, ?)')
      for (const n of ids) { const p = pos.get(n); ins.run(id, n, p?.[0] ?? null, p?.[1] ?? null, lookText(look.get(n) ?? [])) }
      const insEdge = q('INSERT INTO view_edge (view, id, look) VALUES (?, ?, ?)')
      for (const [e, l] of edgeLook) if (l.length) insEdge.run(id, e, lookText(l))
      views.add(id)
      return id
    },
  }

  // The ways in which a view does not match its version: [] when it matches. The writes keep the rules (commit),
  // so a mismatch comes from a store that an older version or another program wrote. A read gives a warning,
  // not an error, so that the agent and the user can decide what to do. Each id is first looked up in the head
  // (node_head, edge_head), and only the ids that the head does not give are looked for in the rows that ended
  // after the version (node_v1, edge_v1): a view of the newest version reads no history.
  function mismatch(w) {
    const { graph: g, at } = viewRow(w)
    const say = (what, ids) => ids.length ? [`view ${w} does not match version ${at} of graph ${g}: it has ${what}: ${ids.slice(0, 5).map(i => JSON.stringify(i)).join(', ')}`] : []
    const endedOf = (table, cols, inView) => new Map(q(`SELECT ${cols} FROM ${table} WHERE graph = ? AND v1 > ? AND v0 <= ? AND id IN (SELECT id FROM ${inView} WHERE view = ?)`).all(g, at, at, w).map(r => [r.id, r]))
    let nodes = q(`SELECT vn.id FROM view_node vn WHERE vn.view = ?
      AND NOT EXISTS (SELECT 1 FROM node n INDEXED BY node_head WHERE n.graph = ? AND n.id = vn.id AND n.v1 IS NULL AND n.v0 <= ?) ORDER BY 1`).all(w, g, at).map(r => r.id)
    if (nodes.length) { const ended = endedOf('node', 'id', 'view_node'); nodes = nodes.filter(id => !ended.has(id)) }
    const looked = q('SELECT ve.id, e.src, e.tgt FROM view_edge ve LEFT JOIN edge e INDEXED BY edge_head ON e.graph = ? AND e.id = ve.id AND e.v1 IS NULL AND e.v0 <= ? WHERE ve.view = ? ORDER BY ve.id').all(g, at, w)
    const ended = looked.some(r => r.src == null) ? endedOf('edge', 'id, src, tgt', 'view_edge') : new Map()
    // One read of the ids, not one lookup for each look: 100k lookups took about 1 s.
    const inView = looked.length ? new Set(q('SELECT id FROM view_node WHERE view = ?').all(w).map(r => r.id)) : null
    const gone = [], out = []
    for (const r of looked) {
      const e = r.src != null ? r : ended.get(r.id)
      if (!e) gone.push(r.id)
      else if (!inView.has(e.src) || !inView.has(e.tgt)) out.push(r.id)
    }
    return [...say('nodes that the version does not have', nodes), ...say('looks of edges that the version does not have', gone),
      ...say('looks of edges with an end outside the view', out)]
  }

  return {
    task, begin, commit, rollback, undo, ...W,
    checkHom,
    graphs: read(() => q('SELECT id FROM graph WHERE v1 IS NULL ORDER BY id').all().map(r => ({ id: r.id }))),
    nodes: ofGraph((graph, opts = {}) => { const [v, va] = at(opts.version), [w, a] = filter('node', opts); return q(`SELECT id, labels, props FROM node${byIds('node', opts)} WHERE graph = ? AND ${v}${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...va, ...a, ...page(opts)).map(nodeRow) }),
    edges: ofGraph((graph, opts = {}) => { const [v, va] = at(opts.version), [w, a] = filter('edge', opts); return q(`SELECT id, src, tgt, label, props, sort FROM edge${byIds('edge', opts)} WHERE graph = ? AND ${v}${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...va, ...a, ...page(opts)).map(edgeRow) }),
    // Two indexed reads, not one with OR: an OR of src and tgt does not use the indexes (plan 024). INDEXED BY,
    // because the store runs no ANALYZE: without statistics SQLite picks edge_head and reads every head edge (#196).
    neighbors(graph, id, opts) {
      name('a graph id', graph); key('a node id', id)
      flush()
      return q(`SELECT id, src, tgt, label, props, sort FROM edge INDEXED BY edge_src_head WHERE graph = ? AND v1 IS NULL AND src = ?
        UNION SELECT id, src, tgt, label, props, sort FROM edge INDEXED BY edge_tgt_head WHERE graph = ? AND v1 IS NULL AND tgt = ? ORDER BY id LIMIT ? OFFSET ?`).all(graph, id, graph, id, ...page(opts)).map(edgeRow)
    },
    count: ofGraph((graph, opts = {}) => {
      const [v, va] = at(opts.version)
      return {
        nodes: q(`SELECT count(*) AS n FROM node WHERE graph = ? AND ${v}`).get(graph, ...va).n,
        edges: q(`SELECT count(*) AS n FROM edge WHERE graph = ? AND ${v}`).get(graph, ...va).n,
      }
    }),
    // For a write on a view: the ids of the list that a version of the graph has (the newest with no version),
    // and the edges of that version whose two ends are in the list, [[src, tgt]]. One read of the ids of the
    // view, not of the whole graph: a small view of a large graph stays fast.
    present(graph, ids, opts = {}) {
      name('a graph id', graph); flush(); graphExists(graph)
      loadIds(ids)
      const [w, a] = at(opts.version, 'n.')
      return q(`SELECT i.id FROM temp.ids i WHERE EXISTS (SELECT 1 FROM node n WHERE n.graph = ? AND n.id = i.id AND ${w})`).all(graph, ...a).map(r => r.id)
    },
    edgesAmong(graph, ids, opts = {}) {
      name('a graph id', graph); flush(); graphExists(graph)
      loadIds(ids)
      const [w, a] = at(opts.version, 'e.')
      // At the head, edge_src_head finds the edges of each id. A version has no index on src: that read covers the graph.
      // Known limit: when the list holds most nodes of the graph, the hint reads nearly every edge and then sorts it.
      // At 200,000 edges, all 20,000 ids took 677 ms with the hint and 390 ms without it; 2,000 ids took 45 and 88 ms.
      const by = opts.version == null ? 'INDEXED BY edge_src_head' : ''
      return q(`SELECT e.src, e.tgt FROM edge e ${by} WHERE e.graph = ? AND ${w} AND e.src IN (SELECT id FROM temp.ids) AND e.tgt IN (SELECT id FROM temp.ids) ORDER BY e.id`).all(graph, ...a).map(r => [r.src, r.tgt])
    },
    // A view: { id, graph, version (the version that it is pinned to), made, nodes (the count) }.
    view(w) {
      viewId(w); flush()
      const row = viewRow(w)
      return { id: row.id, graph: row.graph, version: row.at, made: row.made, nodes: q('SELECT count(*) AS n FROM view_node WHERE view = ?').get(w).n }
    },
    // The nodes of a view with their positions: [[id, x, y]], x and y null for a node with no position.
    viewNodes(w, opts) {
      viewId(w); flush(); viewRow(w)
      return q('SELECT id, x, y FROM view_node WHERE view = ? ORDER BY id LIMIT ? OFFSET ?').all(w, ...page(opts)).map(r => [r.id, r.x, r.y])
    },
    // The nodes of a view that have a look: [[id, look]].
    viewNodeLooks(w, opts) {
      viewId(w); flush(); viewRow(w)
      return q('SELECT id, look FROM view_node WHERE view = ? AND look IS NOT NULL ORDER BY id LIMIT ? OFFSET ?').all(w, ...page(opts)).map(r => [r.id, lookRows(r.look)])
    },
    // The edges of a view that have a look: [[id, look]].
    viewEdgeLooks(w, opts) {
      viewId(w); flush(); viewRow(w)
      return q('SELECT id, look FROM view_edge WHERE view = ? ORDER BY id LIMIT ? OFFSET ?').all(w, ...page(opts)).map(r => [r.id, lookRows(r.look)])
    },
    // The ids of a selection {nodes, edges} that the view has, in the same shape and order. An edge is in a view when
    // the version has it and both of its ends are in the view. Each read goes by the ids, so the cost follows the
    // selection and not the graph.
    inView(w, { nodes, edges }) {
      viewId(w); flush()
      const { graph, at: ver } = viewRow(w)
      const [we, ae] = at(ver, 'e.')
      const has = new Set(q('SELECT id FROM view_node WHERE view = ? AND id IN (SELECT value FROM json_each(?))').all(w, JSON.stringify(nodes)).map(r => r.id))
      const drawn = new Set(q(`SELECT e.id FROM json_each(?) j CROSS JOIN edge e INDEXED BY edge_id ON e.graph = ? AND e.id = j.value AND ${we}
        WHERE EXISTS (SELECT 1 FROM view_node WHERE view = ? AND id = e.src) AND EXISTS (SELECT 1 FROM view_node WHERE view = ? AND id = e.tgt)`)
        .all(JSON.stringify(edges), graph, ...ae, w, w).map(r => r.id))
      return { nodes: nodes.filter(id => has.has(id)), edges: edges.filter(id => drawn.has(id)) }
    },
    // A node of a view at the version of the view, with each edge of the version that touches it, or null when the view
    // does not have the node. far: the node at the other end (the node itself for a loop), with its look, and inView.
    // There is no index on (src, version). The edges are the head rows of the node, and the rows that ended after the
    // version (edge_v1), so the read grows with the history after the view, not with the graph. Known limit: a view
    // that is far behind the head reads each edge row of its graph that ended since.
    nodeAt(w, id) {
      viewId(w); key('a node id', id); flush()
      const { graph, at: ver } = viewRow(w)
      const mine = q('SELECT look FROM view_node WHERE view = ? AND id = ?').get(w, id)
      const [wn, an] = at(ver)
      const node = mine && q(`SELECT id, labels, props FROM node INDEXED BY node_id WHERE graph = ? AND id = ? AND ${wn}`).get(graph, id, ...an)
      if (!node) return null
      const cols = 'id, src, tgt, label, sort'
      const rows = q(`SELECT ${cols} FROM edge INDEXED BY edge_src_head WHERE graph = ? AND src = ? AND v1 IS NULL AND v0 <= ?
          UNION SELECT ${cols} FROM edge INDEXED BY edge_tgt_head WHERE graph = ? AND tgt = ? AND v1 IS NULL AND v0 <= ?
          UNION SELECT ${cols} FROM edge INDEXED BY edge_v1 WHERE graph = ? AND v1 > ? AND v0 <= ? AND (src = ? OR tgt = ?)
          ORDER BY id`).all(graph, id, ver, graph, id, ver, graph, ver, ver, id, id)
      const farOf = e => e.src === id ? e.tgt : e.src
      const far = new Map(q('SELECT id, look FROM view_node WHERE view = ? AND id IN (SELECT value FROM json_each(?))').all(w, JSON.stringify(rows.map(farOf))).map(r => [r.id, lookRows(r.look)]))
      return {
        ...nodeRow(node), look: lookRows(mine.look),
        edges: rows.map(e => ({ id: e.id, src: e.src, tgt: e.tgt, label: e.label, sort: e.sort, inView: far.has(farOf(e)), farLook: far.get(farOf(e)) ?? [] })),
      }
    },
    // An edge of a view at the version of the view, with its look and the looks of its two ends, or null when the view
    // does not have it.
    edgeAt(w, id) {
      viewId(w); key('an edge id', id); flush()
      const { graph, at: ver } = viewRow(w)
      const [we, ae] = at(ver)
      const e = q(`SELECT id, src, tgt, label, props, sort FROM edge INDEXED BY edge_id WHERE graph = ? AND id = ? AND ${we}`).get(graph, id, ...ae)
      if (!e) return null
      const end = n => q('SELECT look FROM view_node WHERE view = ? AND id = ?').get(w, n)
      const src = end(e.src), tgt = end(e.tgt)
      if (!src || !tgt) return null
      const own = q('SELECT look FROM view_edge WHERE view = ? AND id = ?').get(w, id)
      return { id: e.id, src: e.src, tgt: e.tgt, label: e.label, props: JSON.parse(e.props), sort: e.sort, look: lookRows(own?.look), srcLook: lookRows(src.look), tgtLook: lookRows(tgt.look) }
    },
    // The warnings of a view that does not match its version (mismatch): [] when it matches.
    viewProblems(w) { viewId(w); flush(); return mismatch(w) },
    // The view that a name points to, or null. version: an older version of the graph.
    viewOf(graph, nm, opts = {}) {
      name('a graph id', graph); viewName(nm); flush()
      const [w, a] = at(opts.version)
      return q(`SELECT view FROM vname WHERE graph = ? AND name = ? AND ${w}`).get(graph, nm, ...a)?.view ?? null
    },
    // For a page of a name: the moves of the name that the commits after seq and up to upto made, oldest first. One commit makes at
    // most one move of a name (nameView writes the net move). Each is one of:
    //   { kind: 'from', view, from }: the commit that moved the name also made the view, from the view "from". A write
    //     does this, and an undo (its copy). from is the first parent that this commit did not make.
    //   { kind: 'head', view }: the name moved to a view that existed, or to a new view with no parent (view.make).
    //   { kind: 'drop' }: the name was dropped.
    // It reads made and parent, not the id of a view: a name can move to a view with a smaller id.
    nameMoves(graph, nm, seq, upto) {
      name('a graph id', graph); viewName(nm); flush()
      const rows = q('SELECT view, v0, v1 FROM vname WHERE graph = ? AND name = ? AND (v0 > ? OR v1 > ?) AND v0 <= ? ORDER BY v0').all(graph, nm, seq, seq, upto)
      const row = x => q('SELECT made, parent FROM view WHERE id = ?').get(x), out = []
      for (const [i, r] of rows.entries()) {
        if (r.v0 > seq) {
          let from = null
          for (let x = row(r.view); x.made === r.v0; x = row(from)) { from = x.parent; if (from == null) break }
          out.push(from == null ? { kind: 'head', view: r.view } : { kind: 'from', view: r.view, from })
        }
        if (r.v1 != null && r.v1 <= upto && rows[i + 1]?.v0 !== r.v1) out.push({ kind: 'drop' })
      }
      return out
    },
    // For a page of a view id with no name: the newest view that descends from view w, or w. A sibling branch is not newer.
    newestDescendant(w) {
      viewId(w); flush()
      return q(`WITH RECURSIVE d(id) AS (SELECT ? UNION ALL SELECT c.id FROM view c INDEXED BY view_parent JOIN d ON c.parent = d.id)
        SELECT max(id) AS id FROM d`).get(w).id
    },
    names: ofGraph(graph =>q('SELECT name, view FROM vname WHERE graph = ? AND v1 IS NULL ORDER BY name').all(graph).map(r => ({ name: r.name, view: r.view }))),
    allNames: read(() => q('SELECT graph, name, view FROM vname WHERE v1 IS NULL ORDER BY graph, name').all().map(r => ({ graph: r.graph, name: r.name, view: r.view }))),
    // For the page: the nodes of a view with their looks, and the edges of its version whose two ends are in the
    // view, as two node indexes, with their ids, looks and sorts ('directed': from the first index to the second;
    // 'undirected'). The positions, the first label of each node and the label of each edge are lists of their
    // own (see the return). One read transaction for the reads.
    // warnings: the mismatch of the view and its version. The page draws what it can and shows the warnings.
    // check: false skips mismatch, and gives no warnings key: for a view that is drawn only to compare, as the
    // old view of a change. Do not cache the warnings of a view: another program can break it later.
    drawView(w, { check = true } = {}) {
      viewId(w); flush()
      const own = !db.isTransaction
      if (own) db.exec('BEGIN')
      let row, nodes, edges, warnings
      try {
        if (check) warnings = mismatch(w)
        row = viewRow(w)
        const [wn, an] = at(row.at, 'n.'), [we, ae] = at(row.at, 'e.')
        nodes = q(`SELECT vn.id, n.labels, vn.x, vn.y, vn.look FROM view_node vn JOIN node n ON n.graph = ? AND n.id = vn.id AND ${wn} WHERE vn.view = ? ORDER BY vn.id`).all(row.graph, ...an, w)
        edges = q(`SELECT e.id, e.src, e.tgt, e.label, e.sort, ve.look FROM edge e LEFT JOIN view_edge ve ON ve.view = ? AND ve.id = e.id WHERE e.graph = ? AND ${we}
          AND e.src IN (SELECT id FROM view_node WHERE view = ?) AND e.tgt IN (SELECT id FROM view_node WHERE view = ?) ORDER BY e.id`).all(w, row.graph, ...ae, w, w)
      } finally { if (own) db.exec('COMMIT') }
      const index = new Map(nodes.map((n, i) => [n.id, i]))
      // An end in view_node that the version does not have is not drawn, so its edge is not either. mismatch
      // names that node in warnings. Else the page reads a node that is not there.
      const drawn = edges.filter(e => index.has(e.src) && index.has(e.tgt))
      // [[label, [index]]]: each label one time, in the order of its first row, with the indexes of its rows.
      const byLabel = labels => {
        const groups = new Map()
        for (const [i, label] of labels.entries()) {
          if (label == null) continue
          if (!groups.has(label)) groups.set(label, [])
          groups.get(label).push(i)
        }
        return [...groups]
      }
      // No row holds a null. A fact that only some rows have is a list of its own, by the index of the row: a
      // node with no position has no row in positions, and a node or an edge with no label is in no group.
      return {
        view: row.id, graph: row.graph, version: row.at,
        nodes: nodes.map(n => [n.id, lookRows(n.look)]),
        positions: nodes.flatMap((n, i) => n.x == null || n.y == null ? [] : [[i, n.x, n.y]]),
        nodeLabels: byLabel(nodes.map(n => JSON.parse(n.labels)[0])),
        edges: drawn.map(e => [index.get(e.src), index.get(e.tgt), e.id, lookRows(e.look), e.sort]),
        edgeLabels: byLabel(drawn.map(e => e.label)),
        ...check ? { warnings } : {},
      }
    },
    homs: read(() => q('SELECT id, dom, cod FROM hom WHERE v1 IS NULL ORDER BY id').all().map(r => ({ id: r.id, dom: r.dom, cod: r.cod }))),
    mapOf(homId) {
      name('a hom id', homId)
      flush()
      return {
        nodes: q('SELECT from_id, to_id FROM hom_node WHERE hom = ? AND v1 IS NULL ORDER BY from_id').all(homId).map(r => [r.from_id, r.to_id]),
        edges: q('SELECT from_id, to_id FROM hom_edge WHERE hom = ? AND v1 IS NULL ORDER BY from_id').all(homId).map(r => [r.from_id, r.to_id]),
      }
    },
    // Changes when another connection commits, not for the commits of this one (SQLite: PRAGMA data_version).
    dataVersion: () => q('PRAGMA data_version').get().data_version,
    // The commits after version "since", for the events of the pages. seq: the latest version.
    logSince: since => ({
      seq: q('SELECT coalesce(max(seq), 0) AS v FROM commits WHERE seq <> ?').get(notOpen()).v,
      // views: the graphs of the views that the commit made. A task that only made views has no scope, and its views can
      // be new descendants for a page with no name (newestDescendant).
      rows: q(`SELECT seq, owner, scopes, (SELECT json_group_array(DISTINCT graph) FROM view WHERE made = c.seq) AS views
        FROM commits c WHERE seq > ? AND seq <> ? ORDER BY seq`).all(since, notOpen()).map(r => ({ seq: r.seq, owner: r.owner, scopes: JSON.parse(r.scopes), views: JSON.parse(r.views) })),
    }),
    // The commits, oldest first: { version, name, undo?: the version that it takes back, undone }.
    history: read(target => {
      const scope = scopeOfTarget(target), sel = 'SELECT c.seq, c.name, c.undo, EXISTS (SELECT 1 FROM commits u WHERE u.undo = c.seq) AS undone'
      const rows = scope == null
        // A task that only made views changed no graph: undo skips it, so the history does not list it.
        ? q(`${sel} FROM commits c WHERE c.seq <> ? AND c.scopes <> '[]' ORDER BY c.seq`).all(notOpen())
        : q(`${sel} FROM commits c, json_each(c.scopes) j WHERE j.value = ? AND c.seq <> ? ORDER BY c.seq`).all(scope, notOpen())
      return rows.map(r => ({ version: r.seq, name: r.name, ...(r.undo == null ? {} : { undo: r.undo }), undone: !!r.undone }))
    }),
    // The newest version, and the commits of this session after a version: what a run wrote before it failed.
    lastCommit: read(() => q('SELECT coalesce(max(seq), 0) AS v FROM commits').get().v),
    commitsSince: read(seq => q('SELECT seq, name FROM commits WHERE owner = ? AND seq > ? AND seq <> ? ORDER BY seq').all(owner.id, seq, notOpen()).map(r => ({ version: r.seq, name: r.name }))),
    openTasks: () => open.length,
    // The end of the session: its claims go, so that another session can write.
    // A shutdown can come while a run awaits a file read in a task: the delete of the claims must not be
    // inside that task, or db.close() discards it with the task.
    close: () => { while (open.length) rollback(); q('DELETE FROM writer WHERE owner = ?').run(owner.id); db.close() },
  }
}
