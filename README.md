# dong3

A Claude Code plugin marketplace by [caasi](https://github.com/caasi).

## Skills

### compose

Describe multi-step agent workflows using an Arrow-style DSL and validate them structurally with the `ocaml-compose-dsl` binary. The DSL is a planning language — the agent expands it into concrete tool calls.

See [plugins/compose/skills/compose/README.md](plugins/compose/skills/compose/README.md) for full documentation.

### constraint

Natural language constraints → deterministic test artifacts. Write constraints in structured Markdown (`constraints/*.md` with Given/When/Then/Unless/Examples/Properties), generate unit tests / PBT / mutation tests, and enforce with a 4-layer deterministic pipeline.

- [constraint-write](plugins/constraint/skills/constraint-write/README.md) — conversational constraint authoring
- [constraint-generate](plugins/constraint/skills/constraint-generate/README.md) — artifact generation (TypeScript)
- [constraint-enforce](plugins/constraint/skills/constraint-enforce/README.md) — enforcement pipeline

### dataflow

Explore an unfamiliar codebase together with the agent, one step at a time. The agent follows one value through the code, reads the types along its path, marks each finding `[read]` or `[spike]`, and ends each answer with where to read next.

See [plugins/dataflow/skills/dataflow/README.md](plugins/dataflow/skills/dataflow/README.md) for full documentation.

### kami

Reflect on human-AI stewardship through Socratic dialogue. A mirror, not a checklist — rooted in Audrey Tang's Humane Intelligence framework and Civic AI 6-Pack of Care.

See [plugins/kami/skills/kami/README.md](plugins/kami/skills/kami/README.md) for full documentation.

### old-react

FP-thinking review and refactor for pre-RSC React (classes, hooks, Redux/MobX/observable, Reselect, Immer). Ships only architectural rules where neither TypeScript nor `eslint-plugin-react-hooks` already enforces the principle. Five active categories: state architecture (`model-`), effects (`effect-`), composition (`compose-`), render purity (`purity-`), and hook applicability (`hooks-`). Two categories (`immutable-`, `message-`) defer to existing tooling. One slash command: `/old-react [review|refactor] [path]`.

See [plugins/old-react/skills/old-react/README.md](plugins/old-react/skills/old-react/README.md) and [SKILL.md](plugins/old-react/skills/old-react/SKILL.md) for the canonical rule list.

### review-loop

Assisted (not autonomous) multi-reviewer convergence loop for any change — code or design artifacts. Local reviewers answer **blind and in parallel** on the same unfixed diff (a Claude subagent always, plus any models/CLIs you enrol per host — Codex via headless `codex exec` when present). It does not use a forge reviewer such as Copilot. The verdict names which reviewers actually ran; heterogeneity is a bonus, not a gate, and same-family review is never treated as a downgrade. Classifies comments into tiers, auto-fixes the mechanical ones, pauses for your judgment on the architectural ones, and never merges on its own. Each stop message begins with its stop rule, and the loop holds to it, and a T3 that comes back after a fix makes that round's message a question about the whole change's direction as well as asking for the item's own fix. How a finding is settled follows who reads the artifact: a behaviour claim about a runtime prompt is settled by five independent simulation runs, never by a string comparison. Two slash commands: `/review-loop:review-loop [branch | blank]` (the skill itself) and `/review-loop:init` (enrol the roster for this host).

See [plugins/review-loop/skills/review-loop/README.md](plugins/review-loop/skills/review-loop/README.md) for full documentation.

### tsugu

A git-native skill for unattended work preparation and human–agent convergence. Using git's DAG as the coordination substrate, an agent prepares engineering work privately on git branches (often while you are away), records evidence in committed `.tsugu/` notes, and packages a convergence packet; when you return you converge — review the prepared evidence, decide together what becomes public, and complete the disposition in the same session (cut a handoff branch / open a PR, human-gated — the merge lands when you approve it). Three routines: `init` (set up or migrate the repo's `.tsugu/` workspace + `policy.md`), `prepare` (private git work on the configured work prefixes — defaults `prepare/* investigate/* review/*` — + tests + evidence while you are absent), `converge` (present the packet, decide with you, and complete the disposition + a read-only morning status view). State is derived from refs and the DAG, not stored in status fields, so **merge commits are recommended**; `.tsugu/` MAY land on the mainline by default (`public-branch-tsugu: include|exclude`). Never auto-merges; light and script-free; invokes no user-installed skill by default (per-repo `policy.md` may opt-in). Three slash commands: `/tsugu:init`, `/tsugu:prepare`, `/tsugu:converge`.

See [plugins/tsugu/skills/tsugu/README.md](plugins/tsugu/skills/tsugu/README.md) for full documentation.

### wingman

Talk with a Claude Code session by voice, from a different device. Claude Code and the device with the microphone and the speaker often run on different machines, so wingman serves a token-gated HTTPS page on the LAN. A local ASR backend changes your speech into text for the session. The session answers with the full text on the page and a short spoken version from a local TTS backend. Nothing starts until you run `/wingman:start`. Several sessions can each have a page, on one port. A reply can have a level (`progress`, `done`, `attention`, `error`), which the page shows with a colour and a sound. The page also shows images from the session, and has a drop zone for text and files that you give to the session. The `reply` result tells the session when its speech paused on the page, so that it keeps its speech short. Claude shows the URL of the page with a QR code. Five slash commands: `/wingman:init`, `/wingman:start`, `/wingman:qr` (show the URL and the QR code again), `/wingman:stop`, `/wingman:reload` (apply a change of the configuration while wingman runs).

See [plugins/wingman/skills/wingman/README.md](plugins/wingman/skills/wingman/README.md) for full documentation.

### quiver

Explore property graphs together with a Claude Code session. The agent changes the graphs and the camera. You pan and zoom a WebGL page. quiver is a prototype, and the plan is in [docs/superpowers/plans/024-quiver.md](docs/superpowers/plans/024-quiver.md).

It has three tools:

- `run` runs code that the agent writes, in a QuickJS sandbox. The code builds graphs and maps between graphs (homomorphisms) in a SQLite file, imports CSV files, makes views and lays them out, and moves the camera of the pages. Each `task` is one unit of undo, and makes a new version of the graphs that it wrote. The agent can read an older version, and can undo a task of a session that ended.
- `reference` gives the agent the types and the rules of one namespace of the eDSL (`g`, `view`, `io` or `cam`). Claude Code cuts the description of a tool that loads upfront after 4,096 characters, so the description of `run` stays under that limit and the long text is here.
- `view` gives the URL of a token-gated page for a view name of a graph (`main` by default), or for one view, on the LAN or the tailnet. Several sessions share one port.

A page shows a view, not the whole graph. A view is a subgraph with positions in the coordinates of the graph, pinned to a version of the graph, and it never changes. The camera of a page looks at these coordinates. A view name points to a view, as a git branch points to a commit. A page of a name follows the name: when the agent moves the name, also from another session, the page draws the new view with WebGL2. A page of one view at its newest view follows the views that writes make from that view. An undo of the move moves the name back. You can pan and zoom, and select nodes and edges to read their properties, but you cannot change the graph. A pan or a zoom stops a camera move by the agent. One session at a time can write a graph. Other sessions can read it. The code that `run` runs can read each file that the session can read, for example the CSV files to import.

The page has no buttons for the camera. You move it with a pointer or with the keyboard:

| Input | What it does |
|---|---|
| Drag | Moves the view. |
| Wheel, or two fingers on a touch screen | Changes the zoom at the pointer, or between the two fingers. |
| Click on the minimap | Puts the center of the window at that point. |
| Arrow keys | Move the view while a key is down, at 900 px each second on each axis. Two keys move it on a diagonal. `Alt`, `Ctrl` or `Meta` stops the move. |
| `+` or `=` | Zooms in by a factor of 1.25, at the center of the window. |
| `-` | Zooms out by a factor of 0.8, at the center of the window. |
| `Home` | Shows the whole view with a margin, as a new page does. |

On a keyboard of a Mac laptop, which has no `Home` key, press `Fn` and the left arrow key.

For example, ask the agent: "Import `nodes.csv` and `edges.csv` into a graph, make a view of the 50 nodes with the most edges, lay it out, and show it to me."

quiver uses a local CA that you already have. Write `config.json` in the data folder of the plugin (`~/.claude/plugins/data/quiver-caasi-dong3/`):

```json
{
  "host": "192.168.1.10",
  "port": 41700,
  "tls": { "cert": "/path/to/server.pem", "key": "/path/to/server-key.pem", "ca": "/path/to/ca.pem" }
}
```

The graphs are in `quiver-2.db` in the same folder. Version 0.3 copies the graphs of an older `quiver.db` once, as the first version, and does not change or remove the old file. A session that still runs 0.2 keeps writing `quiver.db`, and those writes do not reach `quiver-2.db`. After you update the plugin, reload the plugins in each open session before you write graphs. Each change keeps the old rows, so the file only grows.

Version 0.4 keeps the positions in views, not in the graph. Its first open makes a view named `main` of each graph that has positions. An undo cannot take back this step, nor any task before it on such a graph. The page URL of 0.3 (`/g/<graph>`) no longer works: ask the agent for the URL again.

Version 0.5 removes `null` from the code of a run. A value that can be absent is `some(value)` or `none`, as `{tag: 'some', value}` or `{tag: 'none'}`. This applies to `view.of`, `g.undo`, `cam.viewport`, the positions of `view.nodes`, the label of an edge and the `undo` of `g.history`. A prop change is `{set, remove}`, not `{key: null}`. An op refuses `null` and values that JSON cannot carry, and the error gives the place of the value. Code that you wrote for 0.4 and that uses these ops must change. Each open of 0.5 removes each prop whose value is `null` from the newest version of the graphs, also a prop that a session of 0.4 wrote after the last open. An undo cannot take back this step, nor any task before it on such a graph. An older version, which you read with `{version}`, keeps its `null`. A `null` inside a value, such as `[1, null]` or `{a: null}`, also stays, because only a key can be removed. A run that returns such a `null`, or sends it to an op, fails with its place. Other changes that break code of 0.4: the code runs in strict mode, so a write to an undeclared name is an error. `cam.fly` gives `{pages}` only, with no `note`. `g.nodes`, `g.edges`, `g.neighbors` and `view.nodes` with no `limit` throw when there are more than 1000 rows; give `limit` to read a page. A `where` value matches a prop of the same JSON type only (`true` does not match `1`). The CSV ops refuse a column name that the file does not have, and a row with another number of fields than the header (`ragged: true` reads it); a repeated column name gets a number (`k (2)`), and a quote that is not closed is refused. A string with half of a character (a lone surrogate), and a key named `toJSON` or `__proto__`, are refused at any depth. The code can run for 2 s between two ops: send at most about 300000 values (10000 rows of 30 props) in one op. The agent can also write the code in TypeScript (`lang: 'ts'`): the server then checks it against the types of the ops before it runs, and a type error changes nothing.

Version 0.6 lets the agent work on a view name, as you do: `view.show`, `view.add`, `view.remove`, `view.place`, `view.layout` and `view.refresh` take a name or a view id, and a write on a name moves the name, so the open page of the name changes in place. `view.drop` removes a name, and `g.undo` gives it back. The arguments of `view.get`, `view.nodes`, `view.place` and `view.layout` change: each takes the graph first, then the name or the view id. `view.names` gives the graph of each name. Code that you wrote for 0.5 and that uses these ops must change. The page URL holds the id of the session, so it changes with each session: ask the agent for the URL of a name again. The names stay in the store.

Version 0.8 gives each page the URL of one view. `/g/<graph>/<name>/:<id>` shows view `<id>` and follows the name, and `/g/<graph>/:<id>` shows one view with no name. The URL of a bare name, `/g/<graph>/<name>`, opens its newest view. When the agent moves a name, each page of that name at its newest view goes to the new view and adds an entry to the browser history. The Back and Forward buttons of the browser show the older views. A page that is not at the newest view of its name shows a hint at the top right, with a link to the newest view. An undo moves a name to a copy of its older view, with a new view id. When a page is not at its newest view, the result of a run has `behind`, and the agent moves the page with `cam.go` only when you agree. `cam.fly(graph, ref, target)` and `cam.viewport(graph, ref)` take a ref now: a view name, `name/:id` or `:id`. The target of `cam.fly` is absolute, and `zoom` is required. The flies of a run play one after another, and `target.ms` sets the time of each fly (700 ms by default), so the agent can show a path with the camera. A pan or a zoom of yours stops them. `view.pages` gives one row for each place that has an open page. Code that you wrote for 0.7 and that uses these three ops must change. Click the page once after it opens: until then, Chrome can skip the entries that the page adds, and Back leaves quiver. Only Chromium is tested.

Version 0.9 lets the agent move a page to a view of another graph, with no reload. Back returns to the graph before it. The camera stays where it is (a page that shows no node fits the new view), so the agent flies to the part that you must see. The cam ops name a place with the path of its page URL after the session id, without the token: `cam.go('/g/G/main', '/g/H/main')`, `cam.fly('/g/H/main', { node: 'a', zoom: 2 })` and `cam.viewport('/g/H/:40')`. They have no graph argument now, so code that you wrote for 0.8 and that uses these three ops must change. Each row of `view.pages` and of `behind` has `path`, the place in that form. When you give the agent a page URL, it can use the part from `/g/` to the `?`. The token in the URL is not part of a place. The token now has 8 letters and digits (about 47.6 bits), as in wingman, in place of 32 hexadecimal digits. The page has a new look: the text is 14 px, the HUD, the hint and the minimap have one background, and the bar at the top grows from the left while a view loads. The minimap shows the whole viewport, also when the viewport goes past the graph: then the graph gets smaller in the minimap.

Version 0.11 makes a page of one view (`/g/<graph>/:<id>`) follow the new view when it is at the newest view, as a page of a name does. Its URL changes to the id of the new view, and Back returns to the old one. A page of one view at an older view stays, and its hint links to the newest view. Each view now records its parent, the view that its write started from, as a git commit records its parent. A view name is a branch name. The newest view of a page of one view is the newest view that descends from its view. A view on another branch is not newer, also when its id is larger. `view.make` makes a view with no parent, also with `from`. `view.name` and `view.drop` make no view, so they do not move a page of one view. The copy that an undo makes is a child of the view of the name before the undo, or for the undo of a drop, of the view where the name was dropped: a page of one view there follows the copy. When you ask the agent to go on from an older view, it moves the name to a new view with `view.name`, as `git reset` does: a page of one view at the old newest view stays and shows no hint. The views that an older version made have no parent, so a page of one such view gets no hint until a write starts from that view.

Version 0.12 gives each edge a sort: directed or undirected. A directed edge is `{src, tgt}`, as before. An undirected edge is `{ends: [a, b]}`: one edge for a relation with no direction, such as "A cooperates with B". The order of its two ends has no meaning. The page draws the head of an arrow at the `tgt` of a directed edge, and no head on an undirected edge. `g.edges` and `g.neighbors` give an undirected edge with `ends` and without `src` and `tgt`, so code that you wrote for 0.11 and that reads `src` or `tgt` of each edge must test `'ends' in e` first when a graph has undirected edges. `g.darts` gives the directions of the edges, to count degrees and to walk a graph: one dart for a directed edge, two for an undirected edge between two nodes, and one for an undirected edge from a node to itself. `io.importCsv` takes `undirected: true` for its edges. A homomorphism keeps the sort of each edge that it maps. Each edge of an older store is directed. After you update the plugin, reload the plugins in each open session before you write graphs: a session that still runs 0.11 reads an undirected edge as a directed one, and its undo or its change of the props of such an edge writes the edge back as a directed one.

Version 0.13 lets the agent see the page. `cam.snapshot('/g/G/main')` asks the open pages that show a view for a PNG picture of it, and takes the first answer, and the agent reads the file. With no `box`, the picture shows the part of the view that the window of that page shows. With `box`, the picture shows a part of the view that you choose in world units, and `px` sets the longer side of the picture (600 by default, at most 2000). The page draws the picture for a camera of its own, so your window does not change. The request names the view, the newest view of the name by default, and a view does not change: so a write of the same run shows in the picture, and a page that is behind does not answer. The picture is not a copy of your window: the names, the marks and the sizes in px are those of a window of `px` that shows the box. A page in a background tab, or on a phone whose screen is off, can answer late or not at all, because the browser slows it down or stops it: the agent then gets a timeout after 5 seconds, and asks you to bring the page to the front. The files are in `snapshots/<session id>/` of the data directory of the plugin, and the session deletes them when it stops. A session that is killed leaves its files: you can delete them.

Version 0.14 gives each op one form for the thing that it names: a path. `/g/G` is the graph `G`, `/h/H` is the homomorphism `H`, and a view has the path of its page URL after the session id, without the token: `/g/G/main`, `/g/G/main/:12` or `/g/G/:12`. So `g.nodes('/g/G')`, `view.show('/g/G/main', ids)`, `view.name('/g/G/main/:12')` and `g.undo('/h/H')` replace `g.nodes('G')`, `view.show('G', 'main', ids)`, `view.name('G', 'main', 12)` and `g.undo({hom: 'H'})`. The `from` of `view.make` is the path of a view too. A write on a name at an older view (`/g/G/main/:12`) takes each page of the name at view 12 to the new view, and a page at another view stays. Code that you wrote for 0.13 must change: an op refuses an id in place of a path, and the error gives the form. The cam ops do not change. Each row of `g.graphs`, `g.homs` and `view.names` has `path`. A write on a name at a view id, such as `view.place('/g/G/main/:12', rows)`, starts from view 12, keeps the version of view 12, and moves the name to the new view. When you tell the agent "I am at :12, start from here", the agent uses the path of your page. Before 0.14, the agent made the view from the id and moved the name in a second step. The stored data does not change.

Version 0.15 lets you select nodes and edges on a page, and lets the agent read and set that selection. Click an item to select it. Shift-click it, or hold a finger on it, to add it to the selection or to remove it. Click on nothing to end the selection. While the tab loads another view, and when a view does not load, it takes no click and no long press. A panel shows the properties of one item, or a list of the items; a click on a row of the list shows that item, and `CLOSE` ends the selection. A node takes a click in its disc, and at least 22 px around its center. An edge takes a click up to the larger of half its width and 12 px from its center line, and on the head of its arrow. When the page draws a mark in place of edges that are too short to show, a click on the mark selects all those edges, as a click on an edge, and the mark shows as selected when one of them is selected. While a selection exists, each selected item has its own color at full strength, one band goes around the selected items, and the rest of the graph is dim. A node whose disc holds the point wins over a mark, and between small near nodes only the tick itself takes the click. A mark that lies inside the discs of its nodes takes no click: zoom in to show the edges, or, when the discs overlap and the edges stay hidden, let the agent select them with `cam.select`. When a click can take more than one item, an item whose drawn shape holds the point wins over an item that holds it only in its minimum area, so an edge on its drawn line wins over a node that is only near. Between two items that are equal in this, a node wins over an edge. A selection belongs to one browser tab: two tabs have two selections. It stays after a reload, after Back and Forward, after a lost connection, and while the tab is in the background. When the tab shows another view of the graph, the selection keeps only the items that the view has. Each graph has its own selection. The server holds it in memory: it ends when the agent session ends, or 24 hours after the last connection of the tab closed, and `g.undo` does not change it. The agent reads what each page has selected with `cam.selection('/g/G/main')`, and sets it with `cam.select('/g/G/main', { nodes: ['a'] })`, to point at items. Each row says if the page is `open` or `away`. A page is away when it has no connection for the graph: a phone browser closes the connection of a tab in the background. So on a phone you can select items, change to another app, and talk to the agent about them. A selection that the agent sets on an away page shows when the page comes back. The result of a run also has `selection` when a page of a graph that the run used has selected items: the counts of the nodes and edges of each such page. The agent reads the ids with `cam.selection`. A selection holds up to 10,000 ids and 1 MiB as JSON. Known limits: clicks that come faster than the round trip to the server can lose one, and a copied tab can share the selection of the first one. The agent cannot set the selection of a page that went to the background with nothing selected. On an away page, the agent can select only the items of the last view that the page showed.

Version 0.16 makes the panel of a selection easier to read. In the list, the nodes and the edges are two groups, each with its count. A node row is a dot in the color of the node and its title. An edge row reads from top to bottom: its source, an arrow with the title of the edge (a line for an undirected edge), and its target, so two edges with the same label between other nodes do not look the same. Two edges with the same ends and the same title still do. The title of an opened item is the same drawing. In the details, the `EDGES` of a node and the `ENDS` of an edge are rows too: click one to open that item, and `BACK` returns one step. An item that you open this way is not selected, so the agent still reads only what you selected on the canvas. A new selection closes the items that you opened.

Version 0.17 lets the agent read nodes and edges by their ids. Before, the agent got the ids of your selection, and then had to read the whole graph and match the ids in its own code to find the labels and the properties of those items. Now `g.nodes`, `g.edges` and `g.darts` take `ids`, a list of at most 10000 ids, which is what one selection can hold. With the version of the view, the agent reads the items as your page shows them, also when a later change removed one of them.

Version 0.18 lets the agent put new data beside the data that a view already shows. `view.layout` with `keep: 'beside'` holds the placed nodes, gives the new nodes a layout of their own, and moves them as one group to the nearest free place beside the placed nodes. `keep` now has three values: `'none'` (the default) is the `false` of before, and `'among'` is the `true` of before. A boolean is refused, so code that you wrote for 0.17 and that gives `keep` must change.

Version 0.18.1 keeps an edge a plain line when its look has only a color, so a color alone adds no marks in a far view, and its reference tells the agent how to show a hom with colors.

Version 0.19 lets the agent show a group of nodes on each page, in the size of the window of that page. Before, the agent had to give a zoom to `cam.fly`, and it did not know the size of your window. Now `view.bounds('/g/G/main', {ids})` gives the box of those nodes in a view, and `cam.fly('/g/G/main', {box})` sends the box to the pages. Each page computes the zoom that fits the box in its own window, so a phone and a desktop each show the whole box. A box is `{x0, y0, x1, y1}`: two corners in world units. The union of two boxes is the smallest `x0` and `y0` and the largest `x1` and `y1`, so the agent joins boxes with no other computation. `cam.fly` fits a box with no margin: for a margin, the agent makes the box larger. The `box` of `cam.snapshot` has this shape too. Code that you wrote for 0.18 and that gives `cam.snapshot` a box as `{x, y, width, height}` must change: the op refuses that shape. Two limits: a box is correct for the view that `view.bounds` read, and a node with no position is not in the box, but the page draws it.

Version 0.19.1 makes the arrow keys move the view smoothly. Before, each key event moved the view by 80 px, so a key that stayed down moved it in steps, at the key repeat rate of the system. Now the view moves in each frame while a key is down, at 900 px each second on each axis, and two arrow keys together move it on a diagonal. An arrow key with `Alt`, `Ctrl` or `Meta` does not move the view, and each of these three keys stops a move: the browser uses those keys, for example `Alt` and the left arrow for Back.

The server certificate must name the address in `host`. If you have no local CA, you can make one with `/wingman:init` or with `plugins/wingman/bin/wingman-tls`. Then trust the CA on each device that opens the page.

## Install

```bash
claude plugin marketplace add caasi/dong3
```

## License

MIT
