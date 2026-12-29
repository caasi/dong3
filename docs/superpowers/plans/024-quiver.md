# 024 quiver: plan

Branch: `feat/quiver`. There is no spec file. This plan and the commit messages are the design record.

## Read this first

This plan is a list of hypotheses, not a list of facts. Each item below has a source:

- **Decided:** the user decided it, in the user's own words.
- **Proposed:** an agent proposed it, and the user did not accept it yet.
- **Measured:** a command or a run gave it. The command or the method is next to the fact.
- **Inferred:** nobody checked it yet.

Before you start a step, check each inferred fact that the step uses. If a fact is wrong, stop and tell the user. Before you build a proposed item, ask the user. Do not change the goal to make the plan fit. The plan follows the goal.

A step is done only when its check passes. If a step needs a decision that is not in this file, ask the user. Do not decide it from the plan.

Abbreviations: CA (certificate authority), eDSL (embedded domain-specific language), FIFO (first in, first out), LOD (level of detail).

## Decided

quiver is a Claude Code plugin in this repository. With it, a user and an agent explore property graphs together.

- The user gives data (CSV, GML). The agent makes graphs and type graphs with the same small set of tools. A type graph is a graph.
- The user and the agent can work together for about 8 hours.
- The human can only zoom in, zoom out and move the viewport. Only the agent changes the graphs. The agent can also move the camera. The agent does the search. The page has no search box.
- The agent can load a graph in parts. This is why quiver is an exploring tool.
- One session can make and control more than one graph. quiver has its own graph engine.
- Each graph has a web page with the graph id in its route, on the LAN or the tailnet.
- CA: if the user has a local CA, quiver uses it. If not, quiver guides the user to make one.
- The page draws with WebGL, in 2D first, with a minimap. When the view is zoomed out, the page draws a quotient graph, with more than one level (a kind of LOD). When the view is close, the page shows the names of nodes and edges.
- The first version uses SQLite, in `${CLAUDE_PLUGIN_DATA}`. Later, quiver can save a graph to Neo4j and other databases.
- A graph homomorphism is a first-class object (option b). An edge that points to an edge (option a) comes later.
- The agent composes actions in an eDSL, not in a new language. Almost every action is `(...args) => Promise<T>` or a lazy form of it. Try generators first, as the do-notation. A group of composed actions is one undo unit (`task`).
- The daemon has the same lifecycle as the wingman daemon. Copy the wingman daemon. Do not share code with wingman yet.

## Proposed, then decided

An agent proposed these items. The user accepted them on 2026-12-10.

- One graph has one writer at a time: the agent of one session. Other sessions can read the graph.
- Each graph has a page, and its URL holds a token. The URL is `/<sessionId>/g/<graphId>` (the user chose this on 2026-12-10, so the daemon rules of wingman stay as they are). The URL does not lock the graph: two sessions can open one graph, so the lock for one writer is in the store (step 3).
- The agent uses three tools: `run(code)`, `inspect(ref, budget)` and `view(ref)`.
- For long sessions: short names for graphs and selections, and a notebook of findings. The notebook can be a quiver graph (an idea of the user, not decided). Checkpoints of the op log wait until the op log is too long.
- Undo uses inverse patches, not snapshots.
- For loading in parts: the engine keeps a frontier (the nodes that have neighbors that are not loaded yet). The sources are SQLite and CSV. Neo4j is a later idea.
- Camera: a pan or a zoom by the human stops a fly animation of the agent. The agent can read the current viewport.
- Rendering: culling with a spatial index, and a budget for labels.

## Decided on 2026-12-10, not built yet

- Graphs and homomorphisms become immutable versions, as soon as possible. A hom points to fixed versions of its two graphs, so a change of a graph makes a new version and leaves each hom on the old one. To move a hom to a new version is an explicit step that checks preservation again. Until then, a removal that deletes map rows claims their homs.
- First, maybe in the next PR: an Alloy model of versions and of homs on versions, and a spike that times queries and an import on a versioned table of 1M nodes.
- Loading in parts (step 4) separates query from load, in the next PR. A spike comes before the implementation: an Alloy model of how a source and a graph relate, then a time measurement on 1M rows.
  - The agent calls a query often, so its answer is small. The user asked whether a query can give only counts.
  - Proposed by the agent, not agreed yet:
    - A source is registered once. A CSV source is indexed into its own SQLite file, so the index does not take the write lock of the graph store.
    - A query reads a source and writes no graph. It gives counts and the id of its result, not rows, and a load takes that id.
    - A load writes the rows of a source into a graph, in a task, and the engine keeps the frontier.
    - Open: how long a result id stays valid, and how the agent sees some rows before a load.

## Decided on 2026-12-10, for the PR after 0.2.2

The user tried quiver 0.2.0 to 0.2.2 on an iPhone over the tailnet. Two faults of the page were corrected (0.2.1: read the graph again after a reconnect, 0.2.2: draw again after the WebGL context comes back). The use also found three gaps:

- `g.undo` takes back only a task of the same session (`oplog.owner`). A reload of the plugins or a restart of Claude Code starts a new session, and then no op can take back the tasks of the old one.
- The page misses the events of the time when its stream is down. Since 0.2.1 it reads the whole graph again; it cannot read only what changed.
- No op reads the position of a node, so the agent cannot find the nodes in the view of the user.

The user decided:

- This PR (branch `feat/quiver-versions`) does immutable versions, an undo that any session can use, and events that a page can read again after a reconnect.
- The next PR does query and load, and an op that reads positions.
- The graphs of the user have fewer than 100 000 nodes in daily use. The time measurements use 100 000 nodes first.
- Proposed by the agent, accepted by the user, to check with the models below before the code:
  - An undo is a new version whose content is the content of an older version. History only grows, so a session can take back a task of an ended session.
  - The number of a version is the id of an event, so a page that reconnects can ask for the events after the last one that it saw.
- Spikes before the code: an Alloy model of versions and of homs on versions, a TLA+ model of two sessions and a page (writes, undos, and a stream that drops), and a time measurement of a versioned table.

- The user decided: a hom is never moved to a newer version of its graphs. To map a newer version, the agent makes a new hom. Its map can start as a copy of the map of an older hom, and the commit checks it as it checks any map.

- The user decided: the eDSL does not change, and the host keeps the writes of a task before it runs them. A write op gives no value that the code uses, so the host can wait. A read op, or the end of the task, runs the kept writes: the host first merges them and drops writes that cancel each other, then runs them as set operations in SQL. This goes in this PR, after a time measurement.

- Later, not in this PR: the user wants a tool that removes old history. Each write keeps its old rows, so the file only grows. The tool must keep each version that a hom is pinned to.

### Spike results (2026-12-10)

Alloy, `tools/quiver/alloy/versions.als` (run: `bash tools/quiver/test-alloy.sh`; each command gave its expected result):

- A version is read from rows with a validity interval (`from`, up to but not including `upto`). Every version is a well-formed graph when two rules hold: the rows of one id never overlap in time, and each version of an edge row has its two ends. Neither rule alone is enough.
- SQLite cannot enforce either rule. A partial UNIQUE index on the head rows (`WHERE upto IS NULL`) and a UNIQUE index on `(graph, id, from)` both allow an overlap. So the code keeps the two rules: a write only ends a head row at the new version, and new rows start at the new version.
- With that write rule, a hom pinned to older versions reads the same rows after a write, so it stays valid. Moving a hom to a newer version can fail, so the move checks the hom again.
- An undo that copies the content of version t into a new version n keeps each hom of version t valid on version n.
- Each of the two main checks fails when the model is broken once (a write that can end a row at any version; a "same content" that does not compare edge ends).

TLA+, `tools/quiver/tla/Versions.tla` (run: `bash tools/quiver/test-tla.sh`; tla-ts and TLC: 615 512 distinct states, no error):

- The model has two sessions that start and end, two graphs, tasks that write one or two graphs, `undo(g)`, and one page whose stream drops and reconnects with its last event id.
- `undo(g)` takes back the latest task that is not undone and that wrote g. Any session can call it, also after the session of the task ended. The undo always finds the content that its task made.
- This holds only with a guard: the task must also be the latest live task on each other graph that it wrote. Without the guard (`NoGuard.cfg`), TLC finds a counterexample in 3 steps: a task writes G and H, a later task writes H, and `undo(G)` then takes back the later change of H.
- The commit number works as the event id. When the page reconnects, the server sends every later commit that touches its graph. The page then shows the head content. A reconnect that sends nothing breaks this invariant (checked once).

Time, 100 000 nodes and 300 000 edges, `node:sqlite`, raw SQL without the inverse log (a private copy of the script is on the machine of the user):

| Operation | A: position in the node row | B: positions in their own table | C: the current store (0.2.2), through its API |
|---|---|---|---|
| Import | 2.0 s | 2.1 s | 7.7 s |
| Layout of every node (1st, 2nd) | 1.2 s, 2.2 s | 0.5 s, 0.9 s | 2.5 s, 2.4 s |
| Read the head | 0.8 s | 0.8 s | not measured |
| Read an older version | 0.4 s | 0.4 s | not possible |
| Undo of the 2nd layout | 0.6 s | 0.5 s | 1.1 s |
| Remove 1 % of the nodes, with their edges | 0.3 s | 0.3 s | 430 s |
| File size after these steps | 66 MB | 59 MB | 61 MB |

- B is the better schema: a layout writes only positions, so it is faster and the file is smaller.
- A and B needed partial indexes on the edge ends of the head rows (`(graph, src) WHERE upto IS NULL`, and the same for `tgt`). Without them, the removal took 42 s.
- Keeping the writes of a task, on schema B (raw SQL, a private copy of the script is on the machine of the user). The task makes 100 000 nodes and 300 000 edges in batches of 1000, then gives each node a position in its own op, then removes 1000 nodes in one op each. Both ways give the same rows.

  | Part of the task | Each op runs at once, as a set operation | The ops are kept, merged, then run |
  |---|---|---|
  | Nodes and edges in batches | 1.8 s | 1.7 s |
  | 100 000 position ops | 3.3 s | 0.3 s |
  | 1000 removal ops | 0.4 s | 0.2 s |

  The time of the op round trip in the sandbox (about 17 µs each) is not in this table. Keeping the writes does not remove it.
- The current store has a slow removal: `SELECT id FROM edge WHERE graph = ? AND (src = ? OR tgt = ?)` uses the index `edge_tgt` on `graph` only (from `EXPLAIN QUERY PLAN`), so it reads every edge of the graph for each removed node. The new store replaces this query.

### Built in 0.3.0 (2026-12-10)

- The store has versions as the Alloy model gives them. The removal of 1000 nodes from 100 000 is under 2 s in `tools/quiver/test-store.mjs` (it took 430 s in 0.2.2).
- The host merges writes of one kind to one graph or hom that come one after the other. It does not drop writes that cancel each other: a node that one task adds and removes leaves no row because the removal deletes a row that the same version made.
- Chosen by the agent while it wrote the code, not agreed yet:
  - The new store is a new file, `quiver-2.db`. Its first open copies the head of `quiver.db` as one version, and leaves the old file. An undo does not take back this copy, so a series of undos cannot empty the graphs.
  - A page that connects again gets one `changed` event with the latest version, not one event for each commit that it missed. The page reads the whole graph for each `changed` event, so more events give the same result.
  - The page opens its event stream after its first read, from the version of that read (`?since=`). A commit between the read and the open of the stream then comes as an event.
  - A run that writes nothing sends no `changed` event. The events of this session and of other sessions now come from one place: the commits after the last one sent.
- Known limit, kept by the user's decision: a task that changes a row and then, after a read in the same task, sets it back to its first value still makes a version. The second write compares with the row that the task made. An undo of that version uses up one undo and changes nothing that the user sees.
- Checked: the store, runtime, ops and daemon tests, the Alloy and TLA+ models, and a browser check of the reconnect (a TCP proxy drops the stream; the page draws the missed change, and reads nothing after a reconnect with no change).

## Decided on 2026-12-10, for 0.4.0: views (issue #155)

The core idea: the graph and the view are immutable. The user made these decisions:

- A page shows only a view. No page shows the whole graph.
- A view is a graph, a version of that graph, a list of node ids and the positions of these nodes. A view never changes. To show other nodes, or other positions, the agent makes a new view.
- A view shows the edges of its version whose two ends are in its list.
- Positions belong to the view, not to the graph. `g.setPositions` and `g.layout` go away.
- A view name points to a view, as a git branch points to a commit. A move of a name is a commit, so `g.undo` and `g.history` cover it.
- The routes are `/<session>/g/<graph>/<name>`, which follows the name, and `/<session>/g/<graph>/v/<view id>`, which shows one view.
- The positions of 0.3 become one view of each graph that has positions, with the name `main`.
- Not in 0.4.0: a view that keeps a query, the split of query and load, and layers (#157).
- A view is a subgraph with positions in the global coordinates of its graph. The viewport is the camera, so a graph has one camera, not one for each view. A later version can store a viewport with a view, but that viewport is not immutable: the agent or the user can change it. Not in 0.4.0: the viewport is kept only in memory, for each graph, while a page of the graph is open.

### Model results (2026-12-10)

`tools/quiver/alloy/views.als` (Alloy 6.2.0) and `tools/quiver/tla/ViewNames.tla` (tla-ts, then the full TLC once):

- The edges of a view need no stored list. The rule "both ends are in the list" gives a well-formed picture in every case (`viewWellFormed`). A later write does not change what a view shows (`writeKeepsView`).
- The code must keep three rules that SQLite cannot keep. Without each one, a check finds a counterexample: `idsRuleNeeded`, `sameGraphNeeded` and `viewExistsNeeded`.
  - the ids of a view are nodes of its version;
  - a name points only to a view of its own graph;
  - the view exists when the name moves to it.
- With these rules, an undo of a move is legal: the copy of the old row points to a view of its graph that exists (`undoCopyIsLegal`). The check assumes the rules for every row but the copy. A review found that its first form assumed them for the copy too, so it could not fail; with the link between the copy and the old row removed, the check now finds a counterexample.
- A page that follows a name must load the view that each event names, and apply an answer only when its event id is newer than the one that it shows. Without this check, TLC finds this trace: the name moves v1 to v2 to v1, the two loads answer in the other order, and the page stays on v2 (`NoGuardViews.cfg`). With the check, the invariant and the liveness property hold (2162 states).
- On a reconnect, the server sends only the newest move after the last id of the page. The model shows that this is enough.

### Chosen by the agent for 0.4.0, not yet agreed

- A view that a task makes with no `version` is pinned as a hom is: to the version of the task when the task wrote the graph before, else to the head of the graph. So `view.get(w).version` is a version that `g.history(graph)` lists (a review found that a task that only made views pinned its views to a version that no history listed). The version of the open task, given as `version`, is read as no `version`. Any other `version` is kept as given, also the version of a commit that wrote only another graph: the view shows the same rows, because the graph did not change at that version. For a view pinned to the version of its task, the commit checks that its ids are still nodes of that version, because a later write of the same task can remove one. If one is gone, the task rolls back (as for a hom).
- A task that only makes views is a commit with no graph in its scopes. `g.undo()` with no target skips such a commit, and `g.history()` does not list it, so a view-only task is never the last entry of the history (the author chose this after a review showed an agent undoing the task before a view-only task).
- The name `v` is not allowed, because it is a part of the route of a view id.
- The ops: `view.make`, `view.place`, `view.layout`, `view.name`, `view.refresh`, `view.get`, `view.nodes`, `view.names`, `view.of`. `view.place` and `view.layout` make a new view.
- `cam.fly(graph, {node})` sends the node id to the pages, and each page looks up the position of the node in its own view.
- Decided by the owner on 2026-12-29 (#191): a box is `{x0, y0, x1, y1}`, two corners. `view.bounds` gives the box of nodes of a view, and `cam.fly(at, {box})` sends the box to the pages. Each page computes the zoom for its own window, because the agent does not know the size of a window. The box of `cam.snapshot` changed from `{x, y, width, height}` to this shape, so that the eDSL has one shape for a box.
- The migration of 0.3 positions is a base commit, so an undo does not take it back.
- A page of a name that an undo removed shows no view. A write that does not move a name sends no event to the pages, because a view never changes.
- `view.refresh` keeps the positions of the nodes that are still there. Nodes that the old view did not have stay out.

### Built in 0.4.0 (2026-12-10)

- The store, the ops, the page server and the page, as decided above. `tools/quiver/test-views.mjs` checks the store rules of the Alloy model.
- Checked: the store, views, runtime, ops and daemon tests, the Alloy and TLA+ models, and a browser check in headless Chromium. In the browser check, a page of a name drew each move; after a TCP proxy dropped its stream for two moves, it drew the newest one. A delayed load of an older view did not replace a newer one. With the check of the event id removed from the page, the same run left the page on the older view, as in the TLC trace.
- Limit (ponytail): `drawView` reads every edge of the graph at the pinned version (`EXPLAIN QUERY PLAN`: `SEARCH e USING INDEX edge_v (graph=? AND v0<?)`), and then keeps the edges whose two ends are in the view. So the time of a page load grows with the graph, not with the view. On a graph of 100 000 nodes and 300 000 edges, a review measured 96 ms for a view of 50 nodes, 172 ms for 5 000 nodes, and 1.2 s for all 100 000. The store is synchronous, so the MCP server and the page server answer nothing else during that time. The 0.3 page read the whole graph on each load, so this is not slower than 0.3. The way out: start the query from `view_node`, with `edge_src_head` for a view pinned to the head and a new index on `(graph, src)` for a view pinned to an older version.

## Decided on 2026-12-10, for 0.5.0: no null in the eDSL (issue #160)

- A silent failure is not allowed. So an absent value is a case of a sum type, as the repo rule in `CLAUDE.md` says ("An absent value is a case of a sum type").
- The change is for the eDSL only: the arguments and the results of the ops, the boundary of the sandbox, and the result of a run. The store and the data that the page reads keep their null, because they are code from before the rule. The ops change a null of the store into `none`.
- One `Option` for each value that can be absent: `some(value)` = `{tag: 'some', value}`, or `none` = `{tag: 'none'}`. A tag of a domain is only for more than two cases, or for cases that carry different data.
- An optional argument that the code does not give is left out. A null at any depth of an argument is refused.
- An op still throws an error. A throw in the generator is not silent, so errors do not become a sum type.
- `io.readCsv` gives an empty field as `''`: it is the content of the file, not a "no value" of ours.
- The prelude defines `some` and `none` for the code, and the ops module exports the same two for the host. The author thinks a human needs them more than the agent does.
- A breaking change: 0.5.0.
- The types of the eDSL are a TypeScript file, and the host checks a run against it. The agent can choose to write JavaScript only (the author, after the type spike below).

### Built in 0.5.0 (2026-12-10)

- The prelude checks each op and the result of the run in the sandbox, where the types are still visible. It refuses null, `undefined` at any depth, a number that is not finite, a function, a bigint, a cycle, and an object that is not plain (a `Set`, a `Map`, a `Date`, a generator), with the place of the value. The error comes at the `yield`, so the code can catch it. A trailing `undefined` argument is left out. An `undefined` field is refused, because JSON drops it and a filter `where: {k: undefined}` then matched every node (review). The host refuses a null again, because the code can change its own prelude.
- `view.of`, `g.undo` and `cam.viewport` give an `Option`. `view.nodes` gives `[id, some({x, y})]` or `[id, none]`. An edge has `label: some(label)` or `none`. An entry of `g.history` has `undo: some(version)` or `none`.
- A prop change is `{set?: {key: value}, remove?: [key]}`. A patch with another key, or one that sets and removes the same key, is refused. A prop value that is exactly `some(v)` or `none` is refused, because the store kept the `Option` as a value (review, round 3). A value with a `tag` and other keys is data, and it stays.
- 0.4 kept a prop whose value is `null`, and 0.5 refused it at the result of a run, so such a node could not be read or written back (review). Each open of 0.5 removes these keys from the head rows in a base commit, as 0.4 did for the views. A `null` inside a value is not a key, and it stays. Older versions keep their rows. The check runs at each open (about 80 ms for 200k rows, measured), because a session of 0.4 that still runs on the same file can write such a key after the first open of 0.5 (review, round 2).
- The page server of the session refuses a viewport from a page with a missing or a non-finite field (400). Before, it kept a null.
- Type spike (TypeScript 7.0.2, `tsc --strict`): the types refused each misuse that was tried (an `Option` as a view id, a plain number as a view id, `null`, the patch and the `view.nodes` rows of 0.4, a label used as a string, a `Set`, `undefined` in a list, the value of an `Option` with no check of the tag). They do not refuse a write outside a task or `Infinity`: the runtime refuses those. A plain `yield` has one type for all ops (`TS7057: 'yield' expression implicitly results in an 'any' type`), so an op is also iterable, and `yield*` gives its type. The package is 31 MB with the binary of one platform, and a check took 0.3 s.
- `server/edsl.d.ts` holds the signatures, and `REFERENCE` includes it (12241 characters; 5872 in 0.4). `run` takes `lang: 'ts'`: `tsc` checks the code and writes JavaScript, and a type error stops the run before the store opens. The result of a TypeScript run must be JSON (`Json | void`). The check uses `--strict`, `--noUncheckedIndexedAccess`, `--exactOptionalPropertyTypes` and the lib `es2024`, which QuickJS 0.32 has (es2022 refused `findLast` and `Object.groupBy`; review). Without `--noUncheckedIndexedAccess`, `n.props.k` had the type `Json` and could be undefined at run time (review). `tools/quiver/test-types.mjs` compares the declared ops with the ops, and keeps a list of misuses that must not compile.
- Limits of the sandbox, measured on Node 24: a recursion of about 680 levels of `yield*`, or about 1360 levels of a plain function, overflows the stack of 256 KB. `log` stops at 100 levels, because it overflowed at about 300 levels of a list with the limit of 500 (review, round 3). A failed run cuts its error at 2000 characters, so a long error cannot push `committed` out of the cut text. A store that does not open gives a failed run. The time limit of `tsc` kills its process group, because without `process.execve` the wrapper of the package runs the native `tsc` as a child.
- A second review loop (Opus, Sonnet and Codex) found more silent failures, and the agent was the reader for each decision. The prelude sends a copy of the value that it checked, because a getter or a `toJSON` changed the value after the check (a filter `{k: 1}` became `{}`). The CSV ops refuse a column name that the header does not have, and a row with another number of fields (`ragged: true` reads it, because the agent has no other way to read the file). A `where` value compares the JSON type too. A paged read with no `limit` throws when there are more than 1000 rows, because an agent read the first 1000 as the whole graph. The read connection of the pages does not migrate. The null migration changes only props that are an object.
- Round 2 of that loop found holes in these fixes, and the decisions moved each check to one place. The boundary (`__carry`) refuses a string with a lone surrogate at any depth, as a value and as a key, because SQLite stores it as U+FFFD: an id became another id, `json_extract` read a `where` value as three U+FFFD, and a task name changed. This is the rule of Rust strings and of PostgreSQL `jsonb` (refuse where UTF-16 becomes UTF-8); `toWellFormed` would replace it with no error. The boundary also refuses a key named `toJSON` or `__proto__`, also as data, and so does the header of a CSV file. The CSV parser skips only an empty line (a `""` line is a row), a repeated column name gets a number (`k (2)`), an empty column name is a name, and an error gives the line of the file. The copy of the boundary counts in the step limit of 2 s (200000 small rows in one op passed it on one machine), so the error of that limit and REFERENCE now name it. `run()` catches a throw of `runCode` itself (QuickJS aborted at dispose) and gives a failed run with `committed`. The type of a union in `SHAPES` comes from its checks.
- Round 3: a CSV quote that is not closed is refused with its line, because it made the rest of the file one field. Repeated column names are numbered with a counter for each name, as pandas `dedup_names` does, because a search from 2 for each repeat took quadratic time on the host. The step error gives its advice in values (about 300000), because the time of a step grows with the values that the code builds and the boundary copies, and the run limit has its own error.
- Left out on purpose: a raw `begin`, `commit` or `rollback` has no shape check; `-0`, symbol keys and extra properties of an array are not refused. A change of a built-in prototype (`Object.prototype.toJSON`) by the code is a change of the prelude and is not refused: normal code does not do it. Such a change can still make the `rolledBack` and `logs` of a failed run wrong (review, round 3).
- Checked: a test calls each op once and fails when a result has a null at any depth. A property-based test (fast-check, 400 runs: 174 values sent, 226 refused) compared the boundary with a model of these rules. A model broken once made it fail after 13 runs. The property-based test is not in the repo.

## Decided on 2026-12-23, for 0.15.0: a selection and details on the page (issue #158)

- A selection is a set of node ids and a set of edge ids. It belongs to a web session (one browser tab) and a graph. This is the third design: the first put it on an event stream, and the second on a view, as rows of a second SQLite file.
- The server holds it in memory, and it is the one place of truth (`tools/quiver/tla/Select.tla`). The server cuts it to the view when the page comes to another view, and keeps the cut value.
- The agent reads and sets the selection of each open page with `cam.selection` and `cam.select`.
- Changed on 2026-12-24, after a field test on a phone: a page in the background has no event stream, so `cam.selection` gave no row. `cam.selection`, `cam.select` and the run result now also cover a web session that has a kept value and no stream, with `page: 'away'`.
- A selection that stays after a restart, a history or undo of selections, owners, agent selections and a map of a selection along a hom are not in 0.15.0.
- An item takes a click in max(its size as shown, a minimum): 22 px from a node, 12 px from the center line of an edge. An item whose drawn shape holds the point wins over one that holds it only in its minimum area. A node wins over an edge at each of the two levels. The mark of hidden edges counts as an edge and gives all of them.
- The look is quiet: a selection is 浅縹 `#84b9cb`. Reserved for agents later: 芥子色 `#d0af4c` and 青磁色 `#7ebeab`.

### Known limits of the drawing of looks in 0.7.0 (issue #164)

- Known limit, kept by the user's decision: the trim of a curved edge finds the cut at each end from the tangent at that end. A curve that bends much ends a little short of the rim plus the gap, and it can end inside the disc. Two parallel edges of width 20 between nodes of radius 10 whose centers are 25 px apart end 9.26 px from a center, where 11 px is wanted. The outer edge of three parallel edges with no width, between nodes of radius 10 whose centers are 100 px apart, ends 14.56 px from a center, where 15 px is wanted (both at 1 CSS px per world unit, from `trimmed` in `page.html`). The user decided to keep it, and to look at it again if it affects use. The way out: find the cut at each end by bisection, as a loop does.
- Limit: the halo of a label or a mark is a stroke in the background color, not a cut-out. It gives the same result while the background is one flat color. If the background gets a grid, an image or a layer with alpha, the way out is a stencil buffer, with the labels drawn on the GPU (they are on a separate 2D canvas now).
- Limit: whether an edge hides depends on the zoom. The drawn part must be at least `MIN_EDGE` (6 CSS px), a screen term, and the gap is a screen term too, while the distance, the radii and the room grow with the zoom. So an edge between two discs with a short free span hides when the view is far, and shows when the human zooms in: two discs of radius 1 with centers 3 apart hide the edge at 2 and 5 CSS px per world unit, and show it at 10 and 20 (`trimmed` in `page.html`). Between two discs that touch or overlap, a straight edge hides at every zoom, and so does a parallel edge in a group with no width: its bend is a screen term, capped by the free span, which is 0. A parallel edge in a group with widths bends by those widths, in world units, and can show: two parallel edges of width 20 between discs of radius 10 with centers 20 apart show at 1, 4 and 16 CSS px per world unit (`trimmed`, 2026-12-12). An end that is a point has half the point size as its radius, and the point size changes with the zoom (2 to 14 CSS px).
- Decided by the owner: the checks of a view stay on the writes, and a read warns. At commit, each node of a view that the task made is a node of its version, and each edge look names an edge of that version with both ends in the view; else the task fails. A read of a view that does not match its version (a store that an older version or another program wrote) gives what it can, and a warning with the view, the kind of problem and the first 5 ids: in `warnings` of the run result, and on the page as one `!` in the title box with an `aria-label`, and the full lines in `console.warn`. quiver sends the warnings to no other plugin. Cost: a run checks each view once, and does not check a view that it made: that view matched when it was made, and the commit checks each write after it. The page server runs `mismatch()` once on each `/data` and on each `moved` event, for the new view only. It draws the old view of a change only to compare, with `drawView(w, { check: false })`. No warnings are cached for a view, because another program can break a view later. On a view of 50000 nodes, `viewProblems` (one `mismatch()`) took 52 to 56 ms with no looks and 179 to 201 ms with 49999 edge looks, for a view of an older version after a removal of 5000 nodes. For a view of the newest version it took 37 to 39 ms and 157 to 179 ms (5 runs each, with the script of the Opus reviewer and a copy of it). A loop of 5 `view.place` writes on a name with that view, one task for each write, took 2103 to 2176 ms with no looks before a run skipped its own views, and 1916 to 1979 ms after. With the edge looks it took 4269 to 4365 ms before and 3592 to 3712 ms after (3 rounds each). `drawView` checks each time: for a view of the newest version with 50000 nodes and 49999 edge looks it took 469 to 498 ms, and 338 to 376 ms before the check. A view of an older version also reads the rows that ended after its version: 1277 ms, and 797 ms before, for 100000 nodes and 99999 edge looks after a removal of 50000 nodes (Node, one machine, 2026-12-12).
- Decided by the owner, with a known limit: only the CPU decides whether an edge hides. `marks()` sets a hide flag for each curved edge, and the curve pass reads it as instance data; `CURVE_VS` only trims the ends. Before, the shader decided too, in float32 after the camera offset, and near `MIN_EDGE` the two answers could differ, so an edge could be neither drawn nor marked. `marks()` runs `trimmed` for each curved edge: one pass on 300000 curved edges (100000 pairs of 3) took 161 to 324 ms in Node (160 to 314 ms before the change). So when the last pass took at most 4 ms, a zoom runs it on each frame; when it took more, as at that size, a zoom keeps the last result, and the pass runs again when the zoom has stopped for 150 ms. A pan changes nothing. Limit: at every moment an edge is drawn or marked, never neither, but during a long zoom of a large view the hidden set can be stale, so an edge can show short (even inside its discs) or a mark can stay until the zoom stops.
- Limit: `bends` in `page.html` puts every edge of the view in a group by its two nodes, at each change of the data (not on each frame). For 300000 edges between 100000 nodes this took 306 ms in Node (the reviewer), and 106 to 235 ms in 7 runs on random pairs (2026-12-12). A large view waits that long at each change. The way out: group only the pairs that have more than one edge, if a key that is cheaper than the map of all pairs can find them.

## Facts

### Measured

WebGL2 limits, from a throwaway page: clustered graphs of about 1 to 16 million nodes, with edges inside and between clusters. The page has **no culling**: when the view is close, each frame still processes all vertices. So these numbers are the worst case.

Mode `CPU + upload` moves the nodes in JavaScript and uploads all positions each frame. Mode `shader` moves the nodes in the vertex shader. All runs used the LOD mode `auto`.

- **Manual:** the user zoomed in to the full graph and read the live FPS (the user confirmed this method). The page changed during the afternoon. Some manual rows came from a version with no labels and only one quotient level.
- **Tune:** the page did a bisection over the size, with `e = 0.5 n` and labels on. Each run was a 5 s bench that zooms in and out (130 to 195 frames of the full graph). A size passes when the average frame time of the full graph is at most 1.05 × the display period, and the 95th percentile is at most 1.25 × the period. The range in the table means: passed at the low value, failed at the high value.

| Device | Mode | Nodes at 60 FPS | Edges | Method |
|---|---|---|---|---|
| Intel Mac, Iris Plus, Chrome, 1680×1003 | CPU + upload | 700k | 350k | manual |
| Intel Mac | shader | 600k | 500k | manual |
| Intel Mac | CPU + upload | 2.2M | 0 | manual |
| Intel Mac | shader | 8M | 0 | manual |
| Intel Mac | shader | 1.12M to 1.19M | 0.5 n | tune |
| iPhone, Chrome on iOS 18.7, 1320×2388 | CPU + upload | 2.5M | 1M | manual |
| iPhone | shader | 16M | 0 | manual |
| iPhone | shader | 2.14M to 2.27M | 0.5 n | tune |

Other measured facts:

- On the Intel Mac, `CPU + upload` with 8M nodes and 10k edges took 46 ms for each frame in JavaScript. An agent read this from the bench log. That log entry was lost later.
- Labels, in the tune runs, frames with labels only (bench log): the Intel Mac drew 830 to 900 labels in 4.1 to 5.6 ms (mean of each run). The iPhone drew about 250 labels in 3.0 to 6.4 ms.
- Near the limit, the result changes from run to run. On the Intel Mac, 1.19M nodes passed 1 of 5 runs.
- wingman reads `tls.cert`, `tls.key` and `tls.ca` from its `config.json` (`server/voice.mjs`). On the user's main machine, these paths point to the user's own local CA, not to a CA that `bin/wingman-tls` made. So wingman can use a CA that the user already has.
- `node:sqlite` works in Node v24.22.1 with no `ExperimentalWarning` (`node -e` with `DatabaseSync`, SQLite 3.53.4).
- `quickjs-emscripten` 0.32.0 runs generator code in a sandbox, and the host drives it. The guest yields plain op objects. The host runs each op and sends the result back. The cases of the sandbox spike:
  - A: a task with ops that only take time (`wait`, `flyTo`) runs in order. The undo log has one named unit.
  - B: a nested task merges into the outer undo unit.
  - C: if the host aborts the guest in a task, the `finally` block of the guest emits a rollback.
  - D: if a host op fails, the guest gets the error and the task rolls back.
  - E: if the guest catches the error of an inner task, only the inner task rolls back.
  - F: at the deadline, the guest stops with `interrupted`, and its `finally` block **does not run**. The host must roll back all open tasks.
  - G: at the memory limit (8 MB, with a deadline of 20 s), the guest stops with `out of memory`, and its `finally` block runs and emits a rollback. With a deadline of 1 s, the deadline came first.
  - H: in the sandbox, `require`, `process`, `fetch`, `setTimeout` and `WebAssembly` are undefined. `eval` and `Function` exist, but only inside the sandbox.
  - I: one op round trip takes about 17 µs (20000 ops in 336 to 353 ms). The store in the spike is an in-memory `Map`, not SQLite.

- The force layout in `server/ops.mjs`, 200 rounds, random graphs with 3 edges for each node (`node -e` with `forceLayout`): 10k nodes in 1.5 s, 50k nodes in 7.8 s. d3-force 3.0.1 took 10.4 s and 80.7 s for the same sizes with 150 rounds.
- The prototype page on the Linux machine, headless Chromium with ANGLE on Vulkan (RTX 4060 Ti), 1280×800: a clustered graph of 50k nodes and 152.5k edges loads in 1 s, and a moving camera draws each frame in 16.7 ms (the vsync limit). The import of that graph from CSV and its layout take 13 s in one `run`. Without the GPU flags, headless Chromium uses SwiftShader.

### Chosen by the agent, not yet agreed

The agent chose these items while it built the prototype. The user did not decide them yet.

- A node has a list of labels. An edge has one label.
- Node and edge ids have at most 1024 characters. Graph and hom ids match `[A-Za-z0-9_-]{1,64}`, because they go in the URL.
- A second map of the same node or edge replaces the first. Undo exists, redo does not.
- The layout runs in the host when the agent calls `view.layout` (`g.layout` until 0.3). The page does not compute a layout.
- The tool `inspect` is not a separate tool: `run` reads the store too.
- A long task holds the write lock of SQLite, and the lock is for the whole file: while a task is open, no other session can write any graph. Another session waits at most 10 s (`busy_timeout`).
- The code of `run` can read each file that the session can read (`io.readCsv`, `io.importCsv`). The user accepted this on 2026-12-10, because the agent can already read these files with its other tools.

### Inferred: check before use

| # | Fact | How to check | Step |
|---|---|---|---|
| 1 | A plugin update keeps `${CLAUDE_PLUGIN_DATA}`. The plugin documentation says so (read on 2026-12-10, not tested). | An update test | 1 |
| 2 | The Node version on each other machine has `node:sqlite`. quiver runs on the Linux machine first, where this is measured. | `node --version` on that machine | before it runs there |
| 3 | Measured on 2026-12-10: the marketplace install of quiver 0.1.0 put `node_modules` in the plugin cache. | done | 1 |
| 4 | "GML" is Graph Modelling Language, not Geography Markup Language | The first GML file from the user | 4 |
| 5 | The layout of the user's CSV files (one file for nodes and one for edges, or another layout) | The first CSV files from the user | 4 |
| 6 | With bulk ops, an op round trip of 17 µs is fast enough, also with SQLite behind it | Import of 1M nodes, timed | 4 |
| 7 | Edges cost more than nodes because of vertex work and rasterization of lines, not because long lines fill many pixels | A spike page with edges inside clusters only | 6 |
| 8 | Culling with a spatial index keeps the cost of a frame bounded by the screen, not by the size of the graph | The tune bench on the new renderer | 6 |
| 9 | A hierarchy from community detection (for example Leiden) gives a useful LOD pyramid | Maintenance of the library, then a run on the user's data | 8 |
| 10 | Neo4j can store a homomorphism (a node map and an edge map) in a useful form | Design it with the user before step 10 | 10 |
| 11 | quiver and wingman work in one session: the user speaks on the wingman page, and the agent changes the quiver page | Start both plugins in one session | 5 |

## Steps

Each step names the proposed items that it uses. The user accepted them (see above).

1. **Plugin skeleton.** Make `plugins/quiver/` with `.claude-plugin/plugin.json`, `.mcp.json`, a Node MCP server, and a daemon that holds the port (a copy of the wingman daemon). Serve one page for each graph, over HTTPS.
   - Done on 2026-12-10: `view(graph, on)`, the daemon, the token, and `tools/quiver/test-daemon.mjs`. Also in `marketplace.json` and the README, so that the user can install it early.
   - CA: as in wingman, `config.json` gives the paths of the server certificate, its key and the CA certificate. If the user has no CA, guide the user to make one (wingman uses `bin/wingman-tls`).
   - Check: two sessions share one port. The daemon stops 10 s after the last session.
   - Facts: 1, 3.
2. **Store.** Make the SQLite schema: graphs, nodes, edges, properties, homomorphisms (node map and edge map), and an op log. Each edge has its own id, so parallel edges and self-loops are legal.
   - Decided on 2026-12-10: a map can be partial. Preservation is checked on the mapped part when the outermost task commits. The Alloy model `tools/quiver/alloy/store.als` gives the rules.
   - Done on 2026-12-10: `server/store.mjs` and `tools/quiver/test-store.mjs`. Undo uses inverse rows. Not done: names and the notebook (step 9).
   - Check: tests for parallel edges, self-loops, a homomorphism round trip, and the undo of a task.
3. **eDSL runtime.** Done on 2026-12-10: `server/runtime.mjs`, `tools/quiver/test-runtime.mjs`, and the writer lock in the store. Run the QuickJS sandbox and the generator driver, with `task`, a host rollback when the guest stops at the deadline, a deadline, a memory limit, and one FIFO run queue for each session. The SQLite write lock is for the whole file, not for each graph.
   - The lock for one writer for each graph, in SQLite.
   - Check: the sandbox spike cases A to I (listed above) become tests.
4. **Bulk ops, import and loading in parts.** Partly done on 2026-12-10: CSV import (`io.importCsv`, one file for nodes and one for edges). Not done: GML, loading in parts, the import of 1M nodes. Import CSV and GML into a graph, with one op for each batch. Load a graph in parts.
   - Proposed: the frontier.
   - Check: import 1M nodes, and give the time.
   - Facts: 4, 5, 6.
5. **Tools and skill.** Partly done on 2026-12-10: the tools `run` and `view`. Not done: the skill, and the check of fact 11. Make the tools, and a skill that gives the types of the eDSL.
   - Proposed: the three tools `run`, `inspect` and `view`.
   - Fact: 11.
   - Check: the skill is a prompt output, so its behavior claims need five simulation runs across model tiers (see the review-loop skill).
6. **Renderer.** Partly done on 2026-12-10: points, lines, labels in sparse views, the minimap, `cam.fly`, and the viewport. Not done: culling, the quotient levels, and the tune bench on the Intel Mac and the iPhone. Draw the graph with WebGL2, with the quotient levels, the labels and the minimap.
   - Proposed: culling, the label budget, the camera rule, the readable viewport.
   - Check: the tune bench on the Intel Mac and the iPhone. Compare with the measured table.
   - Facts: 7, 8.
7. **Homomorphism view.** Show G and H side by side, with the map between them.
   - Check: a quotient G → T on the page.
8. **Structure finding.** Add the quotient by label, a community hierarchy, and type graph inference.
   - Check: a run on the user's data.
   - Fact: 9.
9. **Long sessions.** Run the page for several hours, and watch its memory and FPS (a soak test).
   - Proposed: names, the notebook, checkpoints of the op log.
   - Check: memory and FPS after 8 hours, and the token use of a real session.
10. **Export to Neo4j.**
    - Check: a round trip of a graph with parallel edges and self-loops.
    - Fact: 10.

## Not in this plan

- 3D.
- Edges that point to edges (option a).
- Search or editing by the human.
- The quiver page inside the wingman page. The user plans a local-only iframe in wingman, and a quiver page can go in it later. So do not block framing of the quiver page for all origins. A later step can allow only the wingman origin (`frame-ancestors`).

## Spike code

The code of the WebGL page and of the sandbox spike is not in this repository. A private copy is on the machine of the user. After the implementation, the agent decides whether a part of it comes into this repository (for example, the bench page as a tool in `tools/quiver/`).
