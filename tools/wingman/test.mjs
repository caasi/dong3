#!/usr/bin/env node
// Runs the tests of the wingman server and daemon (tools/wingman/daemon/test-<name>.mjs) with node --test: all of them, or
// the ones that you name.
//
//   node tools/wingman/test.mjs                  every test file
//   node tools/wingman/test.mjs reload glossary  the test files with these names
//   node tools/wingman/test.mjs --list           print the names and run nothing
//
// Arguments after `--` go to node --test, for example `-- --test-name-pattern='^idle'`.
// Needs npm ci in plugins/wingman, bash and openssl.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon')
// One file for each core. The tests mostly wait for timers, but the restart race tests have a window of about 1 s, and a
// start has 10 s to reach its daemon: a machine that is too busy misses them. Measured on a machine of 8 cores, 3 runs
// each: 8 at a time takes 26 s alone, and passes when two copies of the set run at the same time (34 s); all 17 at a time
// takes 20 s alone, and fails when two copies run. On a busy machine, give a lower value with `-- --test-concurrency=4`.
const CONCURRENCY = os.availableParallelism()
// A test or a hook that waits for a server that does not answer must end.
const TIMEOUT_MS = 60000

const names = fs.readdirSync(DIR).map(f => /^test-(.+)\.mjs$/.exec(f)?.[1]).filter(Boolean).sort()
const argv = process.argv.slice(2), split = argv.indexOf('--')
const own = split < 0 ? argv : argv.slice(0, split), passed = split < 0 ? [] : argv.slice(split + 1)
if (own.length === 1 && own[0] === '--list') { console.log(names.join('\n')); process.exit(0) }
const unknown = own.filter(name => !names.includes(name))
if (unknown.length) { console.error(`unknown: ${unknown.join(' ')}\nThe names: ${names.join(' ')}`); process.exit(2) }
const files = (own.length ? own : names).map(name => path.join(DIR, `test-${name}.mjs`))
const done = spawnSync(process.execPath, ['--test', `--test-concurrency=${CONCURRENCY}`, `--test-timeout=${TIMEOUT_MS}`, ...passed, ...files], { stdio: 'inherit' })
process.exit(done.status ?? 1)
