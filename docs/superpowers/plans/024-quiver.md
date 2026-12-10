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

### Inferred: check before use

| # | Fact | How to check | Step |
|---|---|---|---|
| 1 | A plugin update keeps `${CLAUDE_PLUGIN_DATA}`. The plugin documentation says so (read on 2026-12-10, not tested). | An update test | 1 |
| 2 | The Node version on each other machine has `node:sqlite`. quiver runs on the Linux machine first, where this is measured. | `node --version` on that machine | before it runs there |
| 3 | A marketplace install runs the dependency install when the plugin root has `package.json` and a lockfile. The plugin documentation says so (read on 2026-12-10, not tested). A plugin from a local path gets no install. | An install from the marketplace | 1 |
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
   - Done on 2026-12-10: `view(graph, on)`, the daemon, the token, and `tools/quiver/test-daemon.mjs`. Not done: the entry in `marketplace.json` and the README. Add them when quiver is useful.
   - CA: as in wingman, `config.json` gives the paths of the server certificate, its key and the CA certificate. If the user has no CA, guide the user to make one (wingman uses `bin/wingman-tls`).
   - Check: two sessions share one port. The daemon stops 10 s after the last session.
   - Facts: 1, 3.
2. **Store.** Make the SQLite schema: graphs, nodes, edges, properties, homomorphisms (node map and edge map), and an op log. Each edge has its own id, so parallel edges and self-loops are legal.
   - Proposed: inverse patches, names, the notebook.
   - Check: tests for parallel edges, self-loops, a homomorphism round trip, and the undo of a task.
3. **eDSL runtime.** Run the QuickJS sandbox and the generator driver, with `task`, a host rollback when the guest stops at the deadline, a deadline, a memory limit, and one FIFO write queue for each graph.
   - The lock for one writer for each graph, in SQLite.
   - Check: the sandbox spike cases A to I (listed above) become tests.
4. **Bulk ops, import and loading in parts.** Import CSV and GML into a graph, with one op for each batch. Load a graph in parts.
   - Proposed: the frontier.
   - Check: import 1M nodes, and give the time.
   - Facts: 4, 5, 6.
5. **Tools and skill.** Make the tools, and a skill that gives the types of the eDSL.
   - Proposed: the three tools `run`, `inspect` and `view`.
   - Fact: 11.
   - Check: the skill is a prompt output, so its behavior claims need five simulation runs across model tiers (see the review-loop skill).
6. **Renderer.** Draw the graph with WebGL2, with the quotient levels, the labels and the minimap.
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
