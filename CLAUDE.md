# CLAUDE.md

## What This Is

A Claude Code plugin marketplace (`caasi/dong3`) containing independent plugins under `plugins/`. No traditional build system — this is a skill/plugin distribution repo.

Install: `claude plugin marketplace add caasi/dong3`

## Repository Structure

```
.claude-plugin/marketplace.json   # Central manifest (all plugin versions)
plugins/
  compose/                        # Arrow-style DSL for workflow pipelines
  constraint/                     # NL constraints → deterministic test artifacts
  dataflow/                       # Explore a codebase with the user, one step at a time (data flow + types)
  kami/                           # Socratic dialogue on human-AI stewardship
  old-react/                      # FP-thinking review/refactor for pre-RSC React
  review-loop/                    # Assisted review loop; never auto-merges
  tsugu/                          # Git-native preparation & convergence (init/prepare/converge/prune)
  wingman/                        # Voice channel: LAN page, local ASR/TTS backends, reply tool
  quiver/                         # Property graph explorer: eDSL in QuickJS, SQLite store, WebGL page per graph (prototype, plan 024)
tools/<plugin>/                   # Repo-level dev tooling (NOT shipped to skill users)
docs/superpowers/                 # Design specs and implementation plans
```

Each plugin follows this layout:
```
plugins/<name>/
  .claude-plugin/plugin.json      # Plugin metadata
  skills/<skill-name>/
    SKILL.md                      # System prompt (Claude reads this)
    README.md                     # User-facing documentation
    references/                   # Deep reference materials
```

## Plugin Details

> Versions live in `.claude-plugin/marketplace.json` — don't duplicate them here. The compose binary comes from GitHub releases of `caasi/ocaml-compose-dsl`; there is no package registry.

**compose:** Validates with the `ocaml-compose-dsl` binary (`scripts/install.sh` puts it in `~/.local/bin/`): `ocaml-compose-dsl pipeline.arr`, or `--literate doc.md` for Markdown. Grammar in `references/dsl-grammar.md`, examples in `examples/`.

**dataflow:** One skill, auto-triggered. Explore a codebase with the user, one step at a time. The SKILL.md is deliberately short: it states only what the model does not do by default. Measured with `claude -p` simulation runs; the numbers are in the skill README. Design record: issue #91 — **no spec file**.

**constraint:** Three skills for NL metaprogramming — humans write constraints in structured natural language (`constraints/*.md` with Given/When/Then/Unless/Examples/Properties), agents generate deterministic test artifacts. `constraint-write` for authoring, `constraint-generate` for language-agnostic artifact generation (see `references/toolchain-matrix.md`; TS is the primary reference, OCaml verified), `constraint-enforce` for running the enforcement pipeline.

**old-react:** FP-thinking review/refactor for pre-RSC React. Ships **architectural** rules only; what the React-Compiler diagnostics in `eslint-plugin-react-hooks` v5+ and TypeScript discriminated unions cover is deferred. The rule list lives in `plugins/old-react/skills/old-react/SKILL.md` (don't duplicate counts here — they drift). Rules ship from real review examples (spec §9). One slash command: `/old-react [review|refactor] [path]`. Spec: `docs/superpowers/specs/001-old-react-skill-design.md`. Lineage source: `docs/old-react.md`.

**review-loop:** Assisted, not autonomous. Local reviewers answer blind and in parallel on the same unfixed diff; each gives its own per-round verdict; the loop runs until K dry rounds. No forge reviewer (Copilot was removed in 0.16.0). Every rule of the loop lives in `skills/review-loop/SKILL.md` — do not restate it here. Specs: `docs/superpowers/specs/*-review-loop-*`. Releases with no spec file, where the issue or the commit is the design record: 0.6.0 reviewer-owned convergence (#64), 0.12.0 kept command (#84), 0.13.0 roster stamp 2 (#96), 0.14.0 usage record (#92), 0.15.0 chat-subagent dropped (commit message), 0.16.0 fewer stops: no message before round 1, the stop rule opens each stop, T2 is the facilitator's, Copilot and the command file removed (commit messages), 0.18.0 record first, ask at the end whether to keep a run's records (commit messages), 0.18.1 keep without asking, discard only on a no (commit message). Two slash commands: `/review-loop:review-loop [branch | blank]` (the skill itself, no command file: a command of the same name hides the skill from the Skill tool) and `/review-loop:init`.

**wingman:** A channel plugin (MCP server `server/voice.mjs`, Node). A plugin with runtime code and npm dependencies (quiver is the other one): `package.json` + `package-lock.json` at the plugin root, so a marketplace install runs the dependency install; a local-path marketplace does not (run `npm ci` in `plugins/wingman/`). `defaultEnabled: false`, and the server binds no port until the `start` tool. Settings are `<data>/config.json` (no `userConfig`), written by `/wingman:init` and read at each start. Several sessions share one port: each serves its page on `<data>/sessions/<id>.sock` and registers it over `<data>/daemon.sock` with the wingman daemon (`server/daemon.mjs`, Node built-ins only, run from a copy in `<data>/daemon/`). The daemon holds the port, forwards `/<id>/`, owns the backends, and exits 10 s after the last session. Its rules were checked with TLA+ and are numbered in its comments: keep them. Increase `DAEMON_VERSION` in every change to `daemon.mjs`. `bin/wingman-daemon status|stop <data>` shows or ends it. `bin/wingman-tls` makes the local CA (run `shellcheck` on it). wingman knows only the HTTP contract of its backends (`skills/wingman/references/backends.md`), and, with `tts.api` `"openai"`, the OpenAI speech API, through its own client `server/speech.mjs`. The reference ASR backend is in `backends/`, the example TTS servers in `examples/tts/` (Python); `/wingman:init` installs their packages with `uv` under `<data>` after one yes. A page line that helps only to find a fault shows when the URL has `&debug` (README, Debug). Write such a line with `dbg()`. Write a line that the user needs with `add('dbg', …)`. Tests (in a new worktree, run `npm ci` in `plugins/wingman/` first, or `test-start-stop.mjs` waits without end): `node tools/wingman/test-start-stop.mjs` (server and daemon), `node tools/wingman/test-page.mjs` (the page script, with a stub DOM), `node tools/wingman/test-speech.mjs` (the speech client and the data of the pause line of the `reply` result, with a fake server), `python3 -I tools/wingman/test-calibrate.py` (`bin/wingman-calibrate`, with a fake server; needs ffmpeg), `python3 -I tools/wingman/test-tts.py` (the example TTS server `examples/tts/tts.py`, with a fake engine, and the `openai-speech` engine with a fake server; needs numpy), `python3 -I tools/wingman/test-asr-qwen.py` (the join of the chunk texts in `backends/asr_qwen.py`, with empty modules in place of qwen-asr) and `bash tools/wingman/test-index-tts-platform.sh` (the profile and GPU shares of `examples/tts/index-tts-platform.sh`, with a fake platform; run `shellcheck` on both). `bash tools/wingman/test-reload-model.sh <tla2tools.jar>` checks the TLA+ model of a reload (`tools/wingman/tla/Reload.tla`): it passes with rules 13 and 14 of `daemon.mjs`, and fails without either; the race test of `test-start-stop.mjs` cannot hit that window. `bash tools/wingman/test-restart-model.sh <tla2tools.jar>` checks the TLA+ model of the restart watcher (`tools/wingman/tla/Restart.tla`): it passes with rule 15 of `daemon.mjs`, and fails with no check, with a check when the timer fires, or with a check before the await of `answers()` (a session register breaks it). The register race test of `test-start-stop.mjs` hits its window on purpose: an ASR URL that never answers makes each `answers()` take 2 s. `bash tools/wingman/test-stream-model.sh <tla2tools.jar>` checks the TLA+ model of streaming ASR (`tools/wingman/tla/Stream.tla`, #169): it passes when the page sends one piece at a time and `/finish` gives the piece count, and fails without either. Keep both when you change `piece()` in `voice.mjs` or `post()` in `page.html`. The other engines in `examples/tts/engines/` need their models, so no test runs them. No spec file: the design record is the commit messages.

**quiver:** A prototype. Plan `docs/superpowers/plans/024-quiver.md` gives the steps and labels each fact as decided, measured or inferred. An MCP server (`server/quiver.mjs`, Node) with `package.json` + `package-lock.json` at the plugin root, as wingman. Settings are `<data>/config.json`: `host`, `port`, and `tls.cert`, `tls.key`, `tls.ca` (the paths of a CA that the user already has). The first `view` call starts the pages of the session at `/<session id>/g/<graph id>/<view name>?t=<token>` (the page follows the name) and `/<session id>/g/<graph id>/v/<view id>?t=<token>` (one view). The daemon `server/daemon.mjs` is a copy of the wingman daemon without the backends and the reload: rules 1 to 9 keep their numbers. Increase `DAEMON_VERSION` in every change to it. The URL does not lock a graph: two sessions can open the same graph, so the lock for one writer goes in the store (step 3). The store `server/store.mjs` (`node:sqlite`) holds graphs, nodes, edges and homomorphisms. Its rules come from the Alloy model `tools/quiver/alloy/store.als`: keep the composite foreign keys of `hom_node` and `hom_edge`, and keep `IS NOT` in the preservation query (a missing map row gives NULL). A map can be partial. The commit of the outermost task checks preservation, and stores the inverse rows for undo. The tool `run` gives the agent an eDSL: the agent writes the body of a generator, and each `yield` sends one op (`{op, args}`) to the host. `server/runtime.mjs` runs it in QuickJS with a deadline and a memory limit. When the guest stops in a task, the host rolls back the open tasks, because the `finally` of the guest does not run at a deadline. `server/ops.mjs` maps the op names to the store and holds `REFERENCE`, the text of the eDSL in the description of `run`. Keep `REFERENCE` in step with the ops. `SHAPES` in the same file gives the shape of each argument of each op, and the host refuses an unknown key, another shape and an extra argument before the op runs, because a JS run has no type check. Change `SHAPES` with `edsl.d.ts`: `test-ops.mjs` checks that the ops and the names of their params are the same, and `tsc` compares the keys, the optional keys and the leaf types of each argument. The signatures are `server/edsl.d.ts`, which `REFERENCE` includes. With `lang: 'ts'`, `run` checks the code against it with `tsc` (`server/typecheck.mjs`, the `typescript` package) before the run, so a type error writes nothing. The package is found at the first TypeScript run, so a JavaScript run works without it. Node 22.16 or later, or 24 or later (`engines`): the store uses `DatabaseSync.isTransaction`, which Node 23 does not have. The time limit of `tsc` kills its process group, because the launcher of `tsc` can run the binary as a child; this works on POSIX systems only. An op is iterable, so `yield* op` gives its result with its type. No null crosses the boundary of the sandbox: an absent value is `some(value)` or `none` (rule in Conventions). The store keeps null inside, and the ops change it. A run that ends with a task still open rolls it back and fails. Host ops that make long work by themselves (`view.layout`, the CSV ops) take the deadline of the run (`until` of `makeOps`). The CSV ops read the file in chunks with an async stream, so the event loop goes on, a read stops when it has the rows it needs, and the deadline aborts the read. `io.*` reads regular files only. The ops that take a list from the code (`g.addNodes`, `view.place` and the others) have no deadline check: the memory limit of the sandbox (64 MB) limits the size of the list. A write claims the graph (or `hom:<id>`) for the session in the table `writer`: another session gets an error while the process of the claim is alive. A removal that deletes map rows also claims their homs. A nested rollback restores the claims of its outer task. The owner of a task in the op log is an id of the server process, so a new process cannot undo the tasks of an earlier one. The SQLite write lock is for the whole file: while a task of one session is open, the writes of the other sessions wait (`busy_timeout`, 10 s). A page shows only a view, never the whole graph. A view is a list of node ids with positions, pinned to a version of its graph, and it never changes (Alloy model `tools/quiver/alloy/views.als`). Its edges are the edges of that version whose two ends are in the list. A view name moves like a git branch: a move is a row of the graph scope, so undo moves it back. Keep the three rules of the model in the store: the ids of a view are nodes of its version, a name points only to a view of its own graph, and the view exists when the name moves to it. The layout is data: `view.layout` makes a new view with positions, and the page only draws. The page `server/page.html` gets `/data` (read on a second connection, which sees only committed data), `/events` (SSE: for a page of a name, `moved` with the view and the version of the move as its id, after each run and when `PRAGMA data_version` shows a commit of another session; `fly` from `cam.fly`) and posts `/viewport` (only while a page of the graph is open; forgotten when the last one closes). A page of a name draws an answer only when its event id is newer than the id that it shows: without this check, two loads that answer in the other order leave an old view (TLA+ model `tools/quiver/tla/ViewNames.tla`). After a failed load, the page is stale and reads the head of its name again. When no open page of the graph sent a viewport (a page sends one only after its first fit of the view), `cam.viewport` gives `none`. All posts of the viewport go through `moved()`, which posts nothing before the first fit of the view, so a new page does not replace the view of another page. With two pages after their fit, the last one that moves wins. A benchmark of the page in headless Chromium needs the GPU flags (`--enable-gpu --ignore-gpu-blocklist --use-angle=vulkan`): without them, the renderer is SwiftShader, on the CPU. Read `__quiver.renderer` first. Tests (run `npm ci` in `plugins/quiver/` first): `node tools/quiver/test-daemon.mjs` (also the run tool and the page routes, end to end), `node --test tools/quiver/test-store.mjs tools/quiver/test-views.mjs tools/quiver/test-runtime.mjs tools/quiver/test-ops.mjs tools/quiver/test-types.mjs`, `bash tools/quiver/test-alloy.sh` (needs `ALLOY_JAR`, about 15 s) and `bash tools/quiver/test-tla.sh` (needs `tla-ts`).

**tsugu:** Git-native preparation and convergence (継ぐ — "to carry forward"). Four routines, each a slash command: `/tsugu:init`, `/tsugu:prepare`, `/tsugu:converge`, `/tsugu:prune`. Never auto-merges; no scripts shipped; invokes no user-installed skill by default. Every rule lives in `skills/tsugu/SKILL.md`. Schema 8. Specs: `docs/superpowers/specs/*-tsugu-*`, read in number order (004 → 022).

## Conventions

- Commits follow **conventional commits** scoped by plugin: `feat(compose):`, `docs(kami):`, `chore(tsugu):`, etc.
- Planning docs (specs, plans) can go directly on `main`. Code changes must go on a feature branch.
- Bash scripts use `set -euo pipefail`.

### An absent value is a case of a sum type

The author decided this on 2026-12-10. A silent failure is not allowed, so code that we write shows each absent value as a case of a sum type (a tagged union), as an ADT does. This applies to the values of every type: a result that was not found, a field with no value, a node with no position.

- Do not use `null`, `undefined`, `NaN`, `-1`, an empty string or a missing key to mean "no value" in a data shape, an API or the result of a function.
- Give each case a tag, for example `{tag: 'none'}` and `{tag: 'some', value}`. In one plugin, use one tag name for one meaning.
- An optional argument that the caller does not give is not a value. Leave it out of the call.
- A format from outside can contain `null` (JSON, SQL `NULL`, a file). Read it at the boundary and change it into a sum type there. If the `null` has no meaning there, refuse it with an error that gives its place. Do not drop it, and do not read it as "no value".
- Code that existed before this rule is not changed by it, for example quiver up to 0.4.0. Do not add a new `null` meaning to that code. Move it to sum types in a change of its own.

## Skill-Authoring Principles

### Dev tooling stays out of `plugins/<name>/`

A plugin's directory boundary is its install boundary — anything inside `plugins/<name>/` reaches the user's disk via the marketplace install. Test fixtures, validators, CI helpers, and other dev-time tooling belong outside that boundary. Convention: repo-level `tools/<plugin>/` (e.g. `tools/old-react/` for the rule-file validator + fixtures + test runner). The `compose` plugin is the deliberate exception — its `scripts/install.sh` is a *user-facing* installer, so it ships intentionally.

### constraint-generate 已驗證的非 TypeScript 語言對照

Skill 本身已語言無關（SKILL.md step 3 會偵測語言並改寫產出），這裡記錄已人工驗證的語言/工具對應，新增時請更新：

| 語言 | PBT 框架 | Test runner | 產出檔名慣例 |
|------|---------|-------------|-------------|
| TypeScript | fast-check | vitest/jest | `*.constraint.pbt.test.ts` |
| OCaml | QCheck (qcheck-core + qcheck-alcotest) | alcotest | `test/test_<slug>_properties.ml` |

### 不要建議不存在的 Claude Code hook 事件

Claude Code hooks **沒有 `PreCommit` 事件**（有的是 `PreToolUse`、`PostToolUse`、`Stop`、`Notification` 等）。要讓 agent 頻繁跑測試，直接在 skill 的工作流程裡指示它每次產出後執行，不要推給可能不存在的 hook。
