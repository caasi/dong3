#!/usr/bin/env node
// Checks select.mjs: the map from a changed file to the test files that read it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALL, MODELS, NOT_RUN, READS, imports, isTest, listed, nameOf, problems, reach, select, under } from './select.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = file => { try { return { kind: 'text', text: fs.readFileSync(path.join(REPO, file), 'utf8') } } catch { return { kind: 'none' } } }
// The modules that the runner lists too.
const files = listed(REPO), modules = files.filter(f => f.endsWith('.mjs'))
const tests = modules.filter(isTest)
const reaches = new Map(tests.map(file => [file, reach(file, read)]))
const pick = (...changed) => { const r = select(changed, reaches); return r.kind === 'some' ? { ...r, files: r.files.map(nameOf) } : r }
// The expected selections name the test files that exist now. A new test file that reads one of these files adds
// its name to the result, so each check gives the names that must be in the result and the names that must not.
const DAEMON = tests.filter(f => f.startsWith('tools/quiver/daemon/')).map(nameOf)
const BROWSER = tests.filter(f => f.startsWith('tools/quiver/browser/')).map(nameOf)
function picks(changed, yes, no, notes = []) {
  const r = pick(changed)
  assert.equal(r.kind, 'some', changed)
  assert.deepEqual(yes.filter(n => !r.files.includes(n)), [], `${changed} must select these`)
  assert.deepEqual(no.filter(n => r.files.includes(n)), [], `${changed} must not select these`)
  assert.deepEqual(r.notes, notes, changed)
}
const ORACLE = file => `${file} changed: test.mjs does not run tools/quiver/test-oracle.mjs, which reads it. Run bash tools/quiver/test-lean.sh, then node --test tools/quiver/test-oracle.mjs`

test('the file name makes a test file, and gives its name', () => {
  assert.deepEqual(['tools/quiver/test-a.mjs', 'tools/quiver/x/test-a-b.mjs', 'tools/quiver/harness.mjs', 'tools/quiver/x/y/test-a.mjs', 'tools/quiver/test-alloy.sh', 'plugins/quiver/test-a.mjs'].map(isTest), [true, true, false, false, false, false])
  assert.deepEqual(['tools/quiver/test-store-pbt.mjs', 'tools/quiver/daemon/test-start.mjs'].map(nameOf), ['store-pbt', 'daemon-start'])
  assert.ok(tests.length >= 17 && DAEMON.length >= 4 && BROWSER.length >= 5, 'the listing finds the test files')
})

test('a test file that would not run, or that shares its name, is a problem', () => {
  assert.deepEqual(problems(files), [])
  assert.deepEqual(problems(['tools/quiver/test-a.mjs', 'tools/quiver/harness.mjs', 'tools/quiver/x/sel.mjs']), [])
  assert.equal(problems(['tools/quiver/test-a_b.mjs', 'tools/quiver/test-Foo.mjs', 'tools/quiver/page-server/test-a.mjs']).length, 3)
  assert.equal(problems(['tools/quiver/test-daemon-start.mjs', 'tools/quiver/daemon/test-start.mjs']).length, 2)
})

test('each path of the map exists, so a rename of a file breaks this test and not the selection', () => {
  const paths = [...READS.keys(), ...[...READS.values()].flat(), ...ALL, ...NOT_RUN.keys(), ...MODELS.map(([entry]) => entry)]
  assert.deepEqual(paths.filter(p => !fs.existsSync(path.join(REPO, p))), [])
})

test('a path of the repo in the text of a module is in what the module reads, so READS has it', () => {
  // The three files of the selection name paths as data, not as reads. The benchmark is no test.
  const DATA = ['tools/quiver/select.mjs', 'tools/quiver/test-select.mjs', 'tools/quiver/test.mjs', 'tools/quiver/bench-store.mjs']
  const missing = []
  for (const file of modules.filter(f => !DATA.includes(f))) {
    const got = [...reach(file, read)]
    // A comment names a model or a command for the reader: it is no read.
    for (const [found] of read(file).text.replace(/^\s*\/\/.*$/gm, '').matchAll(/\b(?:plugins|tools)\/[\w./-]*\w/g)) {
      // A module can name a directory as the base of the paths that it joins (test-types.mjs), so a directory is
      // covered when the module reads a file in it. A module that lists a directory needs the entry of the directory
      // in READS: this check cannot tell the two apart.
      const covered = got.some(entry => under(found, entry) || entry.startsWith(`${found}/`))
      if (!covered && fs.existsSync(path.join(REPO, found))) missing.push(`${file}: ${found}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('each file of the server selects test files, and not every test file for a lack of a reader', () => {
  const server = fs.readdirSync(path.join(REPO, 'plugins/quiver/server'), { recursive: true }).map(f => `plugins/quiver/server/${f}`).filter(f => fs.statSync(path.join(REPO, f)).isFile())
  assert.deepEqual(server.filter(f => { const r = pick(f); return r.kind === 'all' || !r.files.length }), [])
})

test('imports() reads the static imports with a relative path, and no other import', () => {
  const text = `import fs from 'node:fs'\nimport { a } from './a.mjs'\nimport {\n  b,\n} from "../b.mjs"\nimport './c.mjs'\nexport { d } from './d.mjs'\nconst e = await import('./e.mjs')\n// import { f } from './f.mjs'\n`
  assert.deepEqual(imports('x/y/z.mjs', text), ['x/y/a.mjs', 'x/b.mjs', 'x/y/c.mjs', 'x/y/d.mjs'])
})

test('imports() skips a comment in the braces of an import', () => {
  assert.deepEqual(imports('x/a.mjs', "import {\n  b, // the page's\n} from './b.mjs'\nconst u = 'https://e.org/x'\nimport { c } from './c.mjs'\n"), ['x/b.mjs', 'x/c.mjs'])
})

test('a file of the server selects the test files that read it, through the imports of the server too', () => {
  const E2E = [...DAEMON, ...BROWSER]
  picks('plugins/quiver/server/page.html', ['views', ...E2E], ['store', 'ops', 'runtime', 'types', 'select'])
  picks('plugins/quiver/server/store.mjs', ['select', 'store', 'store-pbt', 'views', 'ops', 'runtime', 'types', ...E2E], [], [ORACLE('plugins/quiver/server/store.mjs')])
  picks('plugins/quiver/server/runtime.mjs', ['select', 'runtime', 'types', ...E2E], ['store', 'views'])
  picks('plugins/quiver/server/edsl/cam.d.ts', ['ops', 'types', ...E2E], ['store', 'views', 'select'])
  picks('plugins/quiver/server/reference.mjs', ['select', 'types', ...E2E], ['store', 'ops'])
  picks('plugins/quiver/package.json', E2E, ['store', 'ops', 'types', 'select'])
  // The harness runs the CA script of wingman.
  picks('plugins/wingman/bin/wingman-tls', E2E, ['store', 'select'])
})

test('a test file selects itself, and a module of the tests selects the files that import it', () => {
  const others = (...names) => [...DAEMON, ...BROWSER, 'store'].filter(n => !names.includes(n))
  picks('tools/quiver/browser/test-panel.mjs', ['browser-panel'], others('browser-panel'))
  picks('tools/quiver/browser/sel.mjs', ['browser-selection', 'browser-panel', 'browser-drawing'], [...DAEMON, 'browser-navigation', 'browser-camera', 'store'])
  picks('tools/quiver/browser/nav.mjs', ['browser-navigation', 'browser-camera', 'browser-drawing'], [...DAEMON, 'browser-panel', 'browser-selection', 'store'])
  picks('tools/quiver/browser/harness.mjs', BROWSER, [...DAEMON, 'store'])
  picks('tools/quiver/daemon/sel.mjs', ['daemon-selection'], others('daemon-selection'))
  picks('tools/quiver/daemon/g1.mjs', ['daemon-run', 'daemon-selection', 'daemon-streams'], [...BROWSER, 'daemon-start', 'store'])
  picks('tools/quiver/daemon/harness.mjs', DAEMON, [...BROWSER, 'store'])
  picks('tools/quiver/harness.mjs', [...DAEMON, ...BROWSER], ['store'])
  picks('tools/quiver/test-store.mjs', ['store'], [...DAEMON, ...BROWSER, 'views'])
})

test('a change of a module of tools/quiver or of the server selects the check of READS too', () => {
  // test-select.mjs reads the text of each module, so a new path in a module with no entry of READS fails in the same run.
  for (const file of ['tools/quiver/harness.mjs', 'tools/quiver/test-views.mjs', 'tools/quiver/browser/test-panel.mjs', 'tools/quiver/daemon/g1.mjs']) picks(file, ['select'], [])
  // It follows the imports of the server modules too.
  picks('plugins/quiver/server/ops.mjs', ['select'], [])
  picks('plugins/quiver/server/page.html', [], ['select'])
})

test('the runner and the packages select every test file, and so does a file of quiver that no test file reads', () => {
  for (const file of ALL) assert.deepEqual(pick('README.md', file), { kind: 'all', because: file, notes: [] })
  assert.deepEqual(pick('plugins/quiver/server/new.mjs'), { kind: 'all', because: 'plugins/quiver/server/new.mjs (no test file reads it)', notes: [] })
  assert.deepEqual(pick('plugins/quiver/lib/new.mjs').kind, 'all')
  assert.deepEqual(pick('tools/quiver/helper.mjs').kind, 'all')
  assert.deepEqual(pick('tools/quiver/tla/Select.tla', 'tools/quiver/test.mjs'), { kind: 'all', because: 'tools/quiver/test.mjs', notes: ['tools/quiver/tla/Select.tla changed: test.mjs does not run its check. Run bash tools/quiver/test-tla.sh'] }, 'the notes stay when every test file runs')
})

test('a model and the oracle give a note with the command, and a file of another plugin or a document gives nothing', () => {
  picks('tools/quiver/tla/Select.tla', [], [], ['tools/quiver/tla/Select.tla changed: test.mjs does not run its check. Run bash tools/quiver/test-tla.sh'])
  picks('tools/quiver/test-oracle.mjs', ['select'], ['store'], [ORACLE('tools/quiver/test-oracle.mjs')])
  assert.deepEqual(pick('tools/quiver/test-lean.sh').notes.length, 2)
  picks('tools/quiver/lean/Oracle.lean', [], [], ['tools/quiver/lean/Oracle.lean changed: test.mjs does not run its check. Run bash tools/quiver/test-lean.sh', ORACLE('tools/quiver/lean/Oracle.lean')])
  assert.deepEqual(pick('plugins/wingman/server/voice.mjs', 'CLAUDE.md', 'plugins/quiver/skills/quiver/README.md', 'tools/quiver/README.md'), { kind: 'some', files: [], notes: [] })
  assert.deepEqual(pick(), { kind: 'some', files: [], notes: [] })
})
