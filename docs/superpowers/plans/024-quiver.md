# 024 quiver: plan

Branch: `feat/quiver`. There is no spec file. This plan and the commit messages are the design record.

## Read this first

This plan is a list of hypotheses, not a list of facts. Each fact below has a source:

- **Decided:** the user decided it.
- **Measured:** a command or a run gave it. The command or the method is next to the fact.
- **Inferred:** nobody checked it yet.

Before you start a step, check each inferred fact that the step uses. If a fact is wrong, stop and tell the user. Do not change the goal to make the plan fit. The plan follows the goal.

A step is done only when its check passes. If a step needs a decision that is not in this file, ask the user. Do not decide it from the plan.

## Goal (decided)

quiver is a Claude Code plugin. With it, a user and an agent explore property graphs together.

- The user gives data (CSV, GML). The agent makes graphs and type graphs with the same small set of tools. A type graph is a graph.
- The user and the agent can work together for about 8 hours in one day.
- The human only pans and zooms the camera. The agent changes the graphs and can also move the camera. The agent does the search. The page has no search box.
- Each graph has a page at `/g/<graphId>`, on the LAN or the tailnet, over HTTPS with a local CA.
- The page draws with WebGL2, in 2D first, with a minimap. When the view is far out, the page draws a quotient level. When the view is close, the page shows the names of nodes and edges.
- The first version stores graphs in SQLite. A later version can save a graph to Neo4j and other databases.
- A graph homomorphism is a first-class object, with a node map and an edge map (option b). An edge that points to an edge (option a) comes later.
- The agent writes generator code in an embedded DSL. `task(name, body)` is a named undo unit.
- The daemon has the same lifecycle as the wingman daemon. Several sessions share one port. The daemon stops 10 s after the last session ends.
- One graph has one writer at a time: the agent of one session.

## Facts

### Measured

WebGL2 limits, from a throwaway page: about 1 to 16 million nodes in clusters, edges inside and between clusters, a quotient pyramid of four levels, labels, and a minimap. The page has **no culling**: when the view is close, each frame still processes all vertices. So these numbers are the worst case.

Mode `CPU + upload` moves the nodes in JavaScript and uploads all positions each frame. Mode `shader` moves the nodes in the vertex shader. "Manual" means that the user zoomed in to the full graph and read the live FPS. "Tune" means that the page did a bisection over the size with `e = 0.5 n` and labels on.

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

- On the Intel Mac, `CPU + upload` with 8M nodes took 46 ms for each frame in JavaScript (bench log).
- About 600 labels took 3 to 3.6 ms for each frame on the Intel Mac, and 1.8 to 3.6 ms on the iPhone (bench log).
- Near the limit, the result changes from run to run. On the Intel Mac, 1.19M nodes passed 1 of 5 runs.
- `node:sqlite` works in Node v24.22.1 with no `ExperimentalWarning` (`node -e` with `DatabaseSync`, SQLite 3.53.4).
- `quickjs-emscripten` 0.32.0 runs generator code in a sandbox, and the host drives it (script `spike.mjs`). The guest yields plain op objects. The host runs each op and sends the result back.
  - A nested `task` merges into the outer undo unit.
  - If the host aborts the guest in a task, or a host op fails, the `finally` block of the guest emits a rollback.
  - If the guest catches the error of an inner task, only the inner task rolls back.
  - At the deadline, the guest stops with `interrupted`. At the memory limit, it stops with `InternalError: out of memory`. In both cases the `finally` block of the guest **does not run**. The host must roll back all open tasks.
  - In the sandbox, `require`, `process`, `fetch`, `setTimeout` and `WebAssembly` are undefined.
  - One op round trip takes about 17 µs (20000 ops in 339 ms).

### Inferred: check before use

| # | Fact | How to check | Step |
|---|---|---|---|
| 1 | A plugin update replaces `${CLAUDE_PLUGIN_ROOT}`, so the database goes in `${CLAUDE_PLUGIN_DATA}` | Plugin documentation, or an update test | 1 |
| 2 | The Node version on the macOS machine has `node:sqlite` | `node --version` there | 1 |
| 3 | A plugin can ship npm dependencies in the same way as wingman (`package.json` at the plugin root) | The wingman notes in `CLAUDE.md`, then an install test | 1 |
| 4 | "GML" is Graph Modelling Language, not Geography Markup Language | The first GML file from the user | 4 |
| 5 | With bulk ops, an op round trip of 17 µs is fast enough | Import of 1M nodes, timed | 4 |
| 6 | Edges cost more than nodes because of vertex work and rasterization of lines, not because long lines fill many pixels | A spike page with edges inside clusters only | 6 |
| 7 | Culling with a spatial index keeps the cost of a frame bounded by the screen, not by the size of the graph | The tune bench on the new renderer | 6 |
| 8 | A hierarchy from community detection (for example Leiden) gives a useful LOD pyramid | Maintenance of the library, then a run on the user's data | 8 |

## Steps

1. **Plugin skeleton.** Make `plugins/quiver/` with `.claude-plugin/plugin.json`, `.mcp.json`, a Node MCP server, and a daemon that holds the port. Serve a page at `/g/<id>` with a token, over HTTPS.
   - Daemon (decided): copy the wingman daemon. Do not share code with wingman yet.
   - CA (decided): as in wingman. If the user has a local CA, use it to sign the server certificate. If not, guide the user to make one and to trust it on each device (see `/wingman:init`, section TLS). How the user tells quiver where an existing CA is: not decided. Ask before you build it.
   - Check: two sessions share one port. The daemon stops 10 s after the last session.
   - Facts: 1, 2, 3.
2. **Store.** Make the SQLite schema: graphs, nodes, edges, properties, homomorphisms (node map and edge map), names, a notebook, and an op log with inverse patches. Each edge has its own id, so parallel edges and self-loops are legal.
   - Check: tests for parallel edges, self-loops, a homomorphism round trip, and the undo of a task.
3. **eDSL runtime.** Run the QuickJS sandbox and the generator driver, with `task`, a host rollback when the guest dies, a deadline, a memory limit, and one FIFO write queue for each graph.
   - Check: the spike cases A to I become tests.
4. **Bulk ops and import.** Import CSV and GML into a graph, with one op for each batch.
   - Check: import 1M nodes, and give the time.
   - Facts: 4, 5.
5. **Tools and skill.** Make three tools: `run(code)`, `inspect(ref, budget)` and `view(ref)`. Write a skill that gives the `.d.ts` of the eDSL.
   - Check: the skill is a prompt output, so its behavior claims need five simulation runs across model tiers (see the review-loop skill).
6. **Renderer.** Start from the spike page. Add culling, the LOD pyramid, labels with a budget, and the minimap. A pan or a zoom by the human stops a fly animation of the agent. The agent can read the current viewport.
   - Check: the tune bench on the Intel Mac and the iPhone. Compare with the measured table.
   - Facts: 6, 7.
7. **Homomorphism view.** Show G and H side by side, with the map between them.
   - Check: a quotient G → T on the page.
8. **Structure finding.** Add the quotient by label, a community hierarchy, and type graph inference.
   - Check: a run on the user's data.
   - Fact: 8.
9. **Long sessions.** Add names, the notebook, and checkpoints of the op log. Do a soak test of the page for several hours.
   - Check: memory and FPS after 8 hours, and the token use of a real session.
10. **Export to Neo4j.**
    - Check: a round trip of a graph with parallel edges and self-loops.

## Not in this plan

- 3D.
- Edges that point to edges (option a).
- Search or editing by the human.
