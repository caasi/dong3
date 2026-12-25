#!/usr/bin/env node
// Runs the test files of quiver with node --test: all of them, the ones that read the changed files, or the ones
// that you name. select.mjs has the map from a file to the test files that read it.
//
//   node tools/quiver/test.mjs                    every test file
//   node tools/quiver/test.mjs --changed          the test files that read a file that differs from origin/main
//   node tools/quiver/test.mjs --changed --base HEAD   only the work that is not committed yet
//   node tools/quiver/test.mjs browser-panel browser-camera   the test files with these names
//   node tools/quiver/test.mjs --list [--changed] print the selection and run nothing
//
// Arguments after `--` go to node --test, for example `-- --test-name-pattern='^BACK returns'`.
// Needs npm ci in plugins/quiver and in tools/quiver, and the Chromium of Playwright for the browser test files.
import { spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NOT_RUN, isTest, listed, nameOf, problems, reach, select } from './select.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// Each browser test file runs a Chromium with a software renderer, and its camera tests read animation frames. With
// five files at a time, 1 run of 3 failed on a machine of 8 cores; with three, 0 of 6.
const CONCURRENCY = 3
// A test or a hook that waits for a server that does not answer must end. The slowest test takes about 15 s.
const TIMEOUT_MS = 60000

const read = file => { try { return { kind: 'text', text: fs.readFileSync(path.join(REPO, file), 'utf8') } } catch { return { kind: 'none' } } }
const files = listed(REPO), wrong = problems(files)
if (wrong.length) { console.error(wrong.join('\n')); process.exit(2) }
const tests = files.filter(isTest).sort((x, y) => x.split('/').length - y.split('/').length || (x < y ? -1 : 1))
const runnable = tests.filter(file => !NOT_RUN.has(file))
const byName = new Map(runnable.map(file => [nameOf(file), file]))

const argv = process.argv.slice(2)
const split = argv.indexOf('--'), own = split < 0 ? argv : argv.slice(0, split), passed = split < 0 ? [] : argv.slice(split + 1)
function usage(message) {
  console.error(`${message}\n\n${fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map(l => l.replace(/^\/\/ ?/, '')).join('\n')}\n\nThe names: ${[...byName.keys()].join(' ')}`)
  process.exit(2)
}
const opts = { changed: false, list: false, base: { kind: 'default', ref: 'origin/main' }, names: [] }
for (let i = 0; i < own.length; i++) {
  const a = own[i]
  if (a === '--changed') opts.changed = true
  else if (a === '--list') opts.list = true
  else if (a === '--base' && own[i + 1] !== undefined) opts.base = { kind: 'given', ref: own[++i] }
  else if (byName.has(a)) opts.names.push(a)
  else usage(`unknown argument: ${a}`)
}
if (opts.changed && opts.names.length) usage('give --changed or names, not both')
if (opts.base.kind === 'given' && !opts.changed) usage('--base needs --changed')

// With -z, git gives each path as it is: without it, git quotes a path that has a character outside ASCII.
const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)

let chosen = runnable
if (opts.names.length) chosen = opts.names.map(name => byName.get(name))
else if (opts.changed) {
  try { git('rev-parse', '--verify', '--quiet', `${opts.base.ref}^{commit}`) } catch { console.error(`${opts.base.ref} is not a commit of this repository. Give the base with --base <ref>.`); process.exit(2) }
  // The commits of the branch, the changes of the working tree, and the new files that git does not track yet. With
  // --no-renames a moved file gives its old path too: the old path can be the one that a test file reads.
  const changed = [...new Set([...git('diff', '-z', '--name-only', '--no-renames', '--merge-base', opts.base.ref), ...git('ls-files', '-z', '--others', '--exclude-standard')])]
  const picked = select(changed, new Map(tests.map(file => [file, reach(file, read)])))
  for (const note of picked.notes) console.log(`note: ${note}`)
  if (picked.kind === 'all') console.log(`every test file: ${picked.because} changed`)
  else {
    chosen = picked.files
    if (!chosen.length) { console.log(`no test file of quiver reads a file that differs from ${opts.base.ref}`); process.exit(0) }
  }
}
console.log(`test files: ${chosen.map(nameOf).join(' ')}`)
if (opts.list) process.exit(0)
const timeout = passed.some(a => a.startsWith('--test-timeout')) ? [] : [`--test-timeout=${TIMEOUT_MS}`]
const done = spawnSync(process.execPath, ['--test', `--test-concurrency=${CONCURRENCY}`, ...timeout, ...passed, ...chosen], { cwd: REPO, stdio: 'inherit' })
process.exit(done.status ?? 1)
