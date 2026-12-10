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
-- Positions have their own rows: a layout writes only positions, not a copy of each node.
CREATE TABLE IF NOT EXISTS pos (
  graph TEXT NOT NULL, id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER, x REAL NOT NULL, y REAL NOT NULL,
  CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS pos_head ON pos(graph, id) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS pos_v1 ON pos(graph, v1);
CREATE TABLE IF NOT EXISTS edge (
  graph TEXT NOT NULL, id TEXT NOT NULL, v0 INTEGER NOT NULL, v1 INTEGER,
  src TEXT NOT NULL, tgt TEXT NOT NULL, label TEXT, props TEXT NOT NULL DEFAULT '{}', CHECK (v1 IS NULL OR v0 < v1));
CREATE UNIQUE INDEX IF NOT EXISTS edge_head ON edge(graph, id) WHERE v1 IS NULL;
-- Without these two, a removal reads every edge of the graph for each node (plan 024).
CREATE INDEX IF NOT EXISTS edge_src_head ON edge(graph, src) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS edge_tgt_head ON edge(graph, tgt) WHERE v1 IS NULL;
CREATE INDEX IF NOT EXISTS edge_v ON edge(graph, v0, v1);
CREATE INDEX IF NOT EXISTS edge_v1 ON edge(graph, v1);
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
-- One writer for each graph and each hom: the session that wrote it last while its process lives.
CREATE TABLE IF NOT EXISTS writer (scope TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS ids (id TEXT PRIMARY KEY);
`

// The rows of a scope: a graph is its row in "graph" and its nodes, positions and edges; a hom
// (scope "hom:<id>") is its row in "hom" and its map rows. COLS: the columns that an undo copies.
const SCOPE_TABLES = {
  graph: [['graph', 'id'], ['node', 'graph'], ['pos', 'graph'], ['edge', 'graph']],
  hom: [['hom', 'id'], ['hom_node', 'hom'], ['hom_edge', 'hom']],
}
const COLS = {
  graph: ['id'], node: ['graph', 'id', 'labels', 'props'], pos: ['graph', 'id', 'x', 'y'],
  edge: ['graph', 'id', 'src', 'tgt', 'label', 'props'], hom: ['id', 'dom', 'dv', 'cod', 'cv'],
  hom_node: ['hom', 'from_id', 'to_id'], hom_edge: ['hom', 'from_id', 'to_id'],
}
const tablesOf = scope => scope.startsWith('hom:') ? [SCOPE_TABLES.hom, scope.slice(4)] : [SCOPE_TABLES.graph, scope]

const name = (what, v) => { if (typeof v !== 'string' || !NAME.test(v)) throw new Error(`${what} must be 1 to 64 letters, digits, "_" or "-": ${JSON.stringify(v)}`); return v }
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

// owner: the session that opens the store. Each session has its own connection to the same file.
// from: the file of a store of 0.2, copied once into a new file.
export function openStore(file, owner = { id: 'local', pid: process.pid }, { from } = {}) {
  const db = new DatabaseSync(file)
  // A task of another session holds the write lock of the file: wait for it, up to the timeout.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;')
  db.exec(SCHEMA)
  if (from) copyOld(db, from, owner)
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
    const m = q(`SELECT id FROM temp.ids i WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.graph = ? AND t.id = i.id AND t.v1 IS NULL) LIMIT 1`).get(graph)
    if (m) throw new Error(`no ${table} ${JSON.stringify(m.id)} in graph ${graph}`)
  }
  function mustBeNew(table, graph, list) {
    const seen = new Set()
    for (const id of list) { if (seen.has(id)) throw new Error(`${table} ${JSON.stringify(id)} is given twice for graph ${graph}`); seen.add(id) }
    loadIds(list)
    const p = q(`SELECT i.id FROM temp.ids i JOIN ${table} t ON t.graph = ? AND t.id = i.id AND t.v1 IS NULL LIMIT 1`).get(graph)
    if (p) throw new Error(`${table} ${JSON.stringify(p.id)} exists in graph ${graph}`)
  }
  // End the head rows that match: a row that this version made is deleted, so that no row has v0 = v1.
  function end(table, where, args) {
    q(`DELETE FROM ${table} WHERE v1 IS NULL AND v0 = ? AND ${where}`).run(v, ...args)
    q(`UPDATE ${table} SET v1 = ? WHERE v1 IS NULL AND ${where}`).run(v, ...args)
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
      const ins = q('INSERT INTO edge (graph, id, v0, src, tgt, label, props) VALUES (?, ?, ?, ?, ?, ?, ?)')
      for (const e of edges) ins.run(graph, e.id, v, e.src, e.tgt, e.label, e.props)
    },
    // A node goes with its edges and its position. Homs keep their pinned versions.
    removeNodes(graph, ids) {
      mustExist('node', graph, ids)
      end('edge', 'graph = ? AND src IN (SELECT id FROM temp.ids)', [graph])
      end('edge', 'graph = ? AND tgt IN (SELECT id FROM temp.ids)', [graph])
      end('pos', `graph = ? AND ${IN_IDS}`, [graph])
      end('node', `graph = ? AND ${IN_IDS}`, [graph])
    },
    removeEdges(graph, ids) {
      mustExist('edge', graph, ids)
      end('edge', `graph = ? AND ${IN_IDS}`, [graph])
    },
    setNodeProps: (graph, patches) => setProps('node', graph, patches),
    setEdgeProps: (graph, patches) => setProps('edge', graph, patches),
    // The last position of a node wins.
    setPositions(graph, rows) {
      const last = new Map(rows.map(r => [r[0], r]))
      mustExist('node', graph, [...last.keys()])
      for (const p of q(`SELECT id, x, y FROM pos WHERE graph = ? AND v1 IS NULL AND ${IN_IDS}`).all(graph)) {
        const r = last.get(p.id)
        if (r[1] === p.x && r[2] === p.y) last.delete(p.id)
      }
      loadIds([...last.keys()])
      end('pos', `graph = ? AND ${IN_IDS}`, [graph])
      const ins = q('INSERT INTO pos (graph, id, v0, x, y) VALUES (?, ?, ?, ?, ?)')
      for (const [id, x, y] of last.values()) ins.run(graph, id, v, x, y)
    },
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
  }
  // A key with the value null is removed. The patches of one id apply in order.
  // Here, in setPositions and in map, a row that keeps its value is not written again: a task that changes
  // no row makes no version (Versions.tla, Do).
  function setProps(table, graph, patches) {
    const byId = new Map()
    for (const [id, patch] of patches) byId.set(id, [...(byId.get(id) ?? []), patch])
    mustExist(table, graph, [...byId.keys()])
    const cols = COLS[table]
    const rows = q(`SELECT ${cols.join(', ')} FROM ${table} WHERE graph = ? AND v1 IS NULL AND ${IN_IDS}`).all(graph)
      .map(r => {
        const props = JSON.parse(r.props)
        for (const patch of byId.get(r.id)) for (const [k, val] of Object.entries(patch)) { if (val === null) delete props[k]; else props[k] = val }
        return { ...r, props: JSON.stringify(props), same: JSON.stringify(props) === r.props }
      })
      .filter(r => !r.same)
    loadIds(rows.map(r => r.id))
    end(table, `graph = ? AND ${IN_IDS}`, [graph])
    const ins = q(`INSERT INTO ${table} (${cols.join(', ')}, v0) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
    for (const r of rows) ins.run(...cols.map(c => r[c]), v)
  }
  // A pair whose source is mapped already gets the new target. The last pair of a source wins.
  function map(table, homId, pairs) {
    homOf(homId)
    touched.add(homId)
    const last = new Map(pairs)
    loadIds([...last.keys()])
    for (const m of q(`SELECT from_id, to_id FROM ${table} WHERE hom = ? AND v1 IS NULL AND from_id IN (SELECT id FROM temp.ids)`).all(homId))
      if (last.get(m.from_id) === m.to_id) last.delete(m.from_id)
    loadIds([...last.keys()])
    end(table, 'hom = ? AND from_id IN (SELECT id FROM temp.ids)', [homId])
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
      undoOf = null; touched = new Set(); made = new Set(); scopes = new Set(); written = new Set(); pending = []
    } else {
      flush()
      db.exec(`SAVEPOINT t${open.length}`)
    }
    open.push({ name: taskName, written: new Set(written), scopes: new Set(scopes), touched: new Set(touched), made: new Set(made) })
  }

  function rollback() {
    const t = open.pop()
    if (!t) throw new Error('no open task')
    pending = []
    if (!open.length) { db.exec('ROLLBACK'); v = null; scopes = new Set(); touched = new Set(); made = new Set(); written = new Set() }
    else { db.exec(`ROLLBACK TO t${open.length}`); db.exec(`RELEASE t${open.length}`); ({ scopes, touched, made, written } = t) }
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
    if (errors.length) {
      rollback()
      throw new Error(`task "${t.name}" rolled back: ${errors.join('; ')}`)
    }
    open.pop()
    try {
      if (!written.size) { db.exec('ROLLBACK'); return }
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
        ? q(`SELECT c.seq, c.name, c.scopes, c.base FROM commits c WHERE c.owner = ? AND c.seq <> ? AND ${LIVE} ORDER BY c.seq DESC LIMIT 1`).get(owner.id, v)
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
    for (const [table, col] of tables) {
      q(`UPDATE ${table} SET v1 = ? WHERE ${col} = ? AND v1 IS NULL AND v0 >= ?`).run(v, id, c)
      const cols = COLS[table].join(', ')
      q(`INSERT INTO ${table} (${cols}, v0) SELECT ${cols}, ? FROM ${table} WHERE ${col} = ? AND v0 < ? AND v1 >= ? AND v1 <> ?`).run(v, id, c, c, v)
    }
  }

  // --- reads

  // What is wrong with a hom, read on its pinned versions: map rows outside its graphs, and mapped edges
  // whose ends do not map to the ends of their image.
  function problems(id) {
    const h = homOf(id), out = []
    for (const [t, side, g, ver, col] of [['node', 'domain', h.dom, h.dv, 'from_id'], ['node', 'codomain', h.cod, h.cv, 'to_id'], ['edge', 'domain', h.dom, h.dv, 'from_id'], ['edge', 'codomain', h.cod, h.cv, 'to_id']]) {
      const [w, a] = at(ver, 'x.')
      const bad = q(`SELECT m.${col} AS id FROM hom_${t} m WHERE m.hom = ? AND m.v1 IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.graph = ? AND x.id = m.${col} AND ${w}) ORDER BY 1 LIMIT 5`).all(id, g, ...a).map(r => JSON.stringify(r.id))
      if (bad.length) out.push(`hom ${id} maps ${t}s that are not in its ${side} ${g} (version ${ver}): ${bad.join(', ')}`)
    }
    const broken = brokenEdges(h)
    if (broken.length) out.push(`hom ${id}: these mapped edges do not keep their ends: ${broken.join(', ')}`)
    return out
  }
  // IS NOT, not <>: an end with no map row gives NULL (the Alloy model store.als, mappedEdgeHasMappedEnds).
  const brokenEdges = (h, [we, ae] = at(h.dv, 'e.'), [wf, af] = at(h.cv, 'f.')) => q(`
    SELECT he.from_id AS id FROM hom_edge he
    JOIN edge e ON e.graph = ? AND e.id = he.from_id AND ${we}
    JOIN edge f ON f.graph = ? AND f.id = he.to_id AND ${wf}
    LEFT JOIN hom_node ns ON ns.hom = he.hom AND ns.from_id = e.src AND ns.v1 IS NULL
    LEFT JOIN hom_node nt ON nt.hom = he.hom AND nt.from_id = e.tgt AND nt.v1 IS NULL
    WHERE he.hom = ? AND he.v1 IS NULL AND (ns.to_id IS NOT f.src OR nt.to_id IS NOT f.tgt)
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

  const whole = (what, v) => { if (!Number.isInteger(v)) throw new Error(`${what} must be an integer: ${JSON.stringify(v)}`); return v }
  const page = ({ limit = 1000, offset = 0 } = {}) => [whole('limit', limit), whole('offset', offset)]
  // The values that SQLite can compare with a JSON value. An object or an array would give a raw SQLite error.
  const scalar = v => v === null || ['string', 'number', 'boolean', 'bigint'].includes(typeof v)
  // A filter of nodes or edges: { label, where: { key: value } }. A key goes in as a JSON path parameter, not as SQL.
  function filter(t, { label, where = {} } = {}) {
    const sql = [], args = []
    if (label != null) {
      sql.push(t === 'node' ? 'EXISTS (SELECT 1 FROM json_each(labels) WHERE value = ?)' : 'label = ?')
      if (typeof label !== 'string') throw new Error(`label must be a string: ${JSON.stringify(label)}`)
      args.push(label)
    }
    for (const [k, val] of Object.entries(where)) {
      if (!scalar(val)) throw new Error(`a where value must be a string, a number, a boolean or null: ${JSON.stringify(k)}`)
      sql.push('json_extract(props, ?) = ?'); args.push(`$.${JSON.stringify(k)}`, val)
    }
    return [sql.map(x => ` AND ${x}`).join(''), args]
  }
  const nodeRow = r => ({ id: r.id, labels: JSON.parse(r.labels), props: JSON.parse(r.props) })
  const edgeRow = r => ({ id: r.id, src: r.src, tgt: r.tgt, label: r.label, props: JSON.parse(r.props) })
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
      keep('addEdges', graph, edges.map(e => ({ id: key('an edge id', e.id), src: key('a source', e.src), tgt: key('a target', e.tgt), label: e.label ?? null, props: JSON.stringify(e.props ?? {}) })))
    },
    removeNodes(graph, ids) { writing(name('a graph id', graph)); keep('removeNodes', graph, ids.map(id => key('a node id', id))) },
    removeEdges(graph, ids) { writing(name('a graph id', graph)); keep('removeEdges', graph, ids.map(id => key('an edge id', id))) },
    setNodeProps(graph, patches) { writing(name('a graph id', graph)); keep('setNodeProps', graph, patches.map(([id, p]) => [key('a node id', id), p])) },
    setEdgeProps(graph, patches) { writing(name('a graph id', graph)); keep('setEdgeProps', graph, patches.map(([id, p]) => [key('an edge id', id), p])) },
    // The layout of a graph: x and y of each node, written by the agent (the page only draws).
    setPositions(graph, rows) {
      writing(name('a graph id', graph))
      for (const [id, x, y] of rows) if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`position of node ${JSON.stringify(id)} must be two finite numbers`)
      keep('setPositions', graph, rows.map(([id, x, y]) => [key('a node id', id), x, y]))
    },
    // from: an older hom whose map is copied. The commit checks the copy as it checks any map.
    addHom(id, dom, cod, { from } = {}) {
      writing(`hom:${name('a hom id', id)}`)
      keep('addHom', null, [{ id, dom: name('a graph id', dom), cod: name('a graph id', cod), from: from == null ? null : name('a hom id', from) }])
    },
    mapNodes(homId, pairs) { writing(`hom:${name('a hom id', homId)}`); keep('mapNodes', homId, pairs.map(([a, b]) => [key('a node id', a), key('a node id', b)])) },
    mapEdges(homId, pairs) { writing(`hom:${name('a hom id', homId)}`); keep('mapEdges', homId, pairs.map(([a, b]) => [key('an edge id', a), key('an edge id', b)])) },
  }

  return {
    task, begin, commit, rollback, undo, ...W,
    checkHom,
    graphs: read(() => q('SELECT id FROM graph WHERE v1 IS NULL ORDER BY id').all().map(r => ({ id: r.id }))),
    nodes: ofGraph((graph, opts = {}) => { const [v, va] = at(opts.version), [w, a] = filter('node', opts); return q(`SELECT id, labels, props FROM node WHERE graph = ? AND ${v}${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...va, ...a, ...page(opts)).map(nodeRow) }),
    edges: ofGraph((graph, opts = {}) => { const [v, va] = at(opts.version), [w, a] = filter('edge', opts); return q(`SELECT id, src, tgt, label, props FROM edge WHERE graph = ? AND ${v}${w} ORDER BY id LIMIT ? OFFSET ?`).all(graph, ...va, ...a, ...page(opts)).map(edgeRow) }),
    // Two indexed reads, not one with OR: an OR of src and tgt does not use the indexes (plan 024).
    neighbors(graph, id, opts) {
      name('a graph id', graph); key('a node id', id)
      flush()
      return q(`SELECT id, src, tgt, label, props FROM edge WHERE graph = ? AND v1 IS NULL AND src = ?
        UNION SELECT id, src, tgt, label, props FROM edge WHERE graph = ? AND v1 IS NULL AND tgt = ? ORDER BY id LIMIT ? OFFSET ?`).all(graph, id, graph, id, ...page(opts)).map(edgeRow)
    },
    count: ofGraph((graph, opts = {}) => {
      const [v, va] = at(opts.version)
      return {
        nodes: q(`SELECT count(*) AS n FROM node WHERE graph = ? AND ${v}`).get(graph, ...va).n,
        edges: q(`SELECT count(*) AS n FROM edge WHERE graph = ? AND ${v}`).get(graph, ...va).n,
      }
    }),
    // For the page: every node with its position and first label, every edge as two node indexes.
    // One read transaction: a commit of another session between the two reads can add an edge to a node
    // that the first read did not see.
    drawData(graph) {
      name('a graph id', graph)
      flush()
      const own = !db.isTransaction
      if (own) db.exec('BEGIN')
      let nodes, edges, version
      try {
        version = headOf(graph)
        nodes = q('SELECT n.id, n.labels, p.x, p.y FROM node n LEFT JOIN pos p ON p.graph = n.graph AND p.id = n.id AND p.v1 IS NULL WHERE n.graph = ? AND n.v1 IS NULL ORDER BY n.rowid').all(graph)
        edges = q('SELECT src, tgt, label FROM edge WHERE graph = ? AND v1 IS NULL ORDER BY rowid').all(graph)
      } finally { if (own) db.exec('COMMIT') }
      const index = new Map(nodes.map((n, i) => [n.id, i]))
      return {
        version,
        nodes: nodes.map(n => [n.id, JSON.parse(n.labels)[0] ?? null, n.x, n.y]),
        edges: edges.map(e => [index.get(e.src), index.get(e.tgt), e.label]),
      }
    },
    positions: ofGraph(graph => q('SELECT n.id, p.x, p.y FROM node n LEFT JOIN pos p ON p.graph = n.graph AND p.id = n.id AND p.v1 IS NULL WHERE n.graph = ? AND n.v1 IS NULL ORDER BY n.id').all(graph).map(r => [r.id, r.x ?? null, r.y ?? null])),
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
      rows: q('SELECT seq, owner, scopes FROM commits WHERE seq > ? AND seq <> ? ORDER BY seq').all(since, notOpen()).map(r => ({ seq: r.seq, owner: r.owner, scopes: JSON.parse(r.scopes) })),
    }),
    // The latest version that wrote a graph, or 0: the id of the last event of its page.
    headOf,
    // The commits, oldest first: { version, name, undo?: the version that it takes back, undone }.
    history: read(target => {
      const scope = scopeOfTarget(target), sel = 'SELECT c.seq, c.name, c.undo, EXISTS (SELECT 1 FROM commits u WHERE u.undo = c.seq) AS undone'
      const rows = scope == null
        ? q(`${sel} FROM commits c WHERE c.seq <> ? ORDER BY c.seq`).all(notOpen())
        : q(`${sel} FROM commits c, json_each(c.scopes) j WHERE j.value = ? AND c.seq <> ? ORDER BY c.seq`).all(scope, notOpen())
      return rows.map(r => ({ version: r.seq, name: r.name, ...(r.undo == null ? {} : { undo: r.undo }), undone: !!r.undone }))
    }),
    openTasks: () => open.length,
    // The end of the session: its claims go, so that another session can write.
    // A shutdown can come while a run awaits a file read in a task: the delete of the claims must not be
    // inside that task, or db.close() discards it with the task.
    close: () => { while (open.length) rollback(); q('DELETE FROM writer WHERE owner = ?').run(owner.id); db.close() },
  }
}
