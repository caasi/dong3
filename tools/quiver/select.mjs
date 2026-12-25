// Which test files of quiver read a changed file. test.mjs runs the answer, and test-select.mjs checks it.
//
// A test file is a file tools/quiver/test-<name>.mjs or tools/quiver/<dir>/test-<name>.mjs: the file name decides, and
// no list names the test files. A test file reads a file of the product in three ways:
// 1. a static import with a relative path: imports() finds it, also through the modules that the file imports;
// 2. an import of a computed path, a read from disk or a child process: READS names it;
// 3. the test file starts the server, which then reads as 1 and 2.
// A missing entry of READS hides a failure: a change of the file then does not select its reader. So write each path
// of kind 2 in the code as one string from the root of the repo ('plugins/quiver/server/store.mjs'):
// test-select.mjs fails when the text of a file of tools/quiver has such a string and reach() of the file does not.
// It cannot see a path that the code joins from parts, and it does not read the files of the server: a server file
// reads a file next to it, so only READS names that read.
import fs from 'node:fs'
import path from 'node:path'

const SERVER = 'plugins/quiver/server'
const TOOLS = 'tools/quiver'

/** The name has small letters, digits and '-', and the directory small letters and digits: the two parts join with
 * '-' to the name for the runner. problems() reports a test-*.mjs with another name.
 * @param {string} file a path from the root of the repo */
export const isTest = file => /^tools\/quiver\/(?:[a-z0-9]+\/)?test-[a-z0-9-]+\.mjs$/.test(file)
/** The name that test.mjs takes for a test file: `store`, or `daemon-start` for a file in a directory.
 * @param {string} file */
export const nameOf = file => file.slice(TOOLS.length + 1, -'.mjs'.length).replace('test-', '').replace('/', '-')

/** The files of tools/quiver and of each directory of it, without the packages: the one list of the runner and of
 * test-select.mjs. @param {string} repo the root of the repo @returns {string[]} paths from the root */
export function listed(repo) {
  const names = dir => fs.readdirSync(path.join(repo, dir), { withFileTypes: true })
  return names(TOOLS).flatMap(e => !e.isDirectory() ? [`${TOOLS}/${e.name}`]
    : e.name === 'node_modules' ? [] : names(`${TOOLS}/${e.name}`).filter(f => !f.isDirectory()).map(f => `${TOOLS}/${e.name}/${f.name}`))
}

/** What is wrong with the names of the test files: a test-*.mjs that isTest refuses would never run, and two test
 * files with one name would run as one. @param {ReadonlyArray<string>} files the result of listed() @returns {string[]} */
export function problems(files) {
  const odd = files.filter(f => /\/test-[^/]*\.mjs$/.test(f) && !isTest(f))
    .map(f => `${f} is not a test file for the runner: use small letters, digits and '-' in its name, and small letters and digits in its directory`)
  const names = files.filter(isTest).map(nameOf)
  const twice = files.filter(isTest).filter(f => names.indexOf(nameOf(f)) !== names.lastIndexOf(nameOf(f))).map(f => `${f} has the name ${nameOf(f)}, and another test file has it too`)
  return [...odd, ...twice]
}

// The reads of kind 2: file -> the files and directories that it reads. A directory ends with '/'.
export const READS = new Map([
  [`${SERVER}/quiver.mjs`, [`${SERVER}/page.html`, `${SERVER}/daemon.mjs`, 'plugins/quiver/package.json']],
  [`${SERVER}/reference.mjs`, [`${SERVER}/edsl/`]],
  [`${SERVER}/typecheck.mjs`, [`${SERVER}/edsl/`]],
  [`${TOOLS}/harness.mjs`, [`${SERVER}/quiver.mjs`, 'plugins/wingman/bin/wingman-tls']],
  [`${TOOLS}/test-store.mjs`, [`${SERVER}/store.mjs`]],
  [`${TOOLS}/test-store-pbt.mjs`, [`${SERVER}/store.mjs`]],
  [`${TOOLS}/test-oracle.mjs`, [`${SERVER}/store.mjs`, `${TOOLS}/lean/`, `${TOOLS}/test-lean.sh`]],
  [`${TOOLS}/test-views.mjs`, [`${SERVER}/store.mjs`, `${SERVER}/page.html`]],
  [`${TOOLS}/test-runtime.mjs`, [`${SERVER}/runtime.mjs`, `${SERVER}/store.mjs`]],
  [`${TOOLS}/test-ops.mjs`, [`${SERVER}/ops.mjs`, `${SERVER}/store.mjs`, `${SERVER}/typecheck.mjs`, `${SERVER}/edsl/`]],
  [`${TOOLS}/test-types.mjs`, [`${SERVER}/store.mjs`, `${SERVER}/ops.mjs`, `${SERVER}/reference.mjs`, `${SERVER}/runtime.mjs`, `${SERVER}/typecheck.mjs`, `${SERVER}/edsl/`]],
])

// test-select.mjs reads the text of each module of tools/quiver and of the server, and READS cannot say so: a
// directory entry for it would make it the reader of each file, and then no file is without a reader. So select()
// adds it for each such module.
const GUARD = `${TOOLS}/test-select.mjs`

// A change of one of these runs every test file: the runner, and the packages of the product and of the tests.
export const ALL = [`${TOOLS}/test.mjs`, `${TOOLS}/select.mjs`, 'plugins/quiver/package-lock.json', `${TOOLS}/package.json`, `${TOOLS}/package-lock.json`]

// The test files that test.mjs does not run, each with its command: a change of a file that one reads gives a note.
// The oracle needs the binary that test-lean.sh builds.
export const NOT_RUN = new Map([[`${TOOLS}/test-oracle.mjs`, `bash ${TOOLS}/test-lean.sh, then node --test ${TOOLS}/test-oracle.mjs`]])

// The model checks, which are not node:test files: a change under the directory gives a note with the command.
export const MODELS = [
  [`${TOOLS}/alloy/`, `bash ${TOOLS}/test-alloy.sh`],
  [`${TOOLS}/test-alloy.sh`, `bash ${TOOLS}/test-alloy.sh`],
  [`${TOOLS}/tla/`, `bash ${TOOLS}/test-tla.sh`],
  [`${TOOLS}/test-tla.sh`, `bash ${TOOLS}/test-tla.sh`],
  [`${TOOLS}/lean/`, `bash ${TOOLS}/test-lean.sh`],
  [`${TOOLS}/test-lean.sh`, `bash ${TOOLS}/test-lean.sh`],
]

// Files of tools/quiver that are no test: a change runs nothing.
const QUIET = [`${TOOLS}/bench-store.mjs`]

/** The files that the text of a module imports with a static relative path, as paths from the root of the repo.
 * @param {string} file @param {string} text @returns {string[]} */
export function imports(file, text) {
  // A comment in the braces of an import can hold a quote, which would end the match.
  return [...text.replace(/(^|\s)\/\/.*$/gm, '$1').matchAll(/^\s*(?:import|export)\s[^'";]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/gm)]
    .map(m => path.posix.join(path.posix.dirname(file), m[1] ?? m[2]))
}

/** Each file and directory that a file reads, itself too: the static imports and READS, followed to the end.
 * @param {string} file @param {(file: string) => { kind: 'text', text: string } | { kind: 'none' }} read @returns {Set<string>} */
export function reach(file, read) {
  const seen = new Set()
  for (const todo = [file]; todo.length;) {
    const f = /** @type {string} */ (todo.pop())
    if (seen.has(f)) continue
    seen.add(f)
    if (f.endsWith('/')) continue
    todo.push(...(READS.get(f) ?? []))
    const src = f.endsWith('.mjs') ? read(f) : { kind: 'none' }
    if (src.kind === 'text') todo.push(...imports(f, src.text))
  }
  return seen
}

/** @param {string} file @param {string} entry a file, or a directory that ends with '/' */
export const under = (file, entry) => entry.endsWith('/') ? file.startsWith(entry) : file === entry

/** The test files to run for a list of changed files, and the notes for the checks that test.mjs does not run.
 * @param {ReadonlyArray<string>} changed paths from the root of the repo
 * @param {ReadonlyMap<string, ReadonlySet<string>>} reaches test file -> reach() of it, for each test file
 * @returns {{ kind: 'all', because: string, notes: string[] } | { kind: 'some', files: string[], notes: string[] }} */
export function select(changed, reaches) {
  const files = new Set(), notes = new Set(), unknown = []
  for (const file of changed) {
    const model = MODELS.find(([entry]) => under(file, entry))
    if (model) notes.add(`${file} changed: test.mjs does not run its check. Run ${model[1]}`)
    const hit = [...reaches].filter(([, reach]) => [...reach].some(entry => under(file, entry))).map(([test]) => test)
    for (const test of hit) {
      const command = NOT_RUN.get(test)
      if (command === undefined) files.add(test)
      else notes.add(`${file} changed: test.mjs does not run ${test}, which reads it. Run ${command}`)
    }
    if (reaches.has(GUARD) && (file.startsWith(`${TOOLS}/`) || file.startsWith(`${SERVER}/`)) && file.endsWith('.mjs') && !file.includes('/node_modules/')) files.add(GUARD)
    if (ALL.includes(file)) unknown.push(file)
    // A file of the product or of the tests that no test file reads: the map does not know what it is for.
    else if (!hit.length && !model && !QUIET.includes(file) && !file.endsWith('.md') && !file.includes('/node_modules/')
      && (file.startsWith('plugins/quiver/') || file.startsWith(`${TOOLS}/`))) unknown.push(`${file} (no test file reads it)`)
  }
  if (unknown.length) return { kind: 'all', because: unknown[0], notes: [...notes] }
  return { kind: 'some', files: [...reaches.keys()].filter(test => files.has(test)), notes: [...notes] }
}
