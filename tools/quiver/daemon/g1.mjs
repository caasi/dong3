// The world of a daemon test file: two sessions a and b with their page URLs, and graph g1 with its view main, made
// from CSV. A test file calls g1() in its before hook, and end() of ../harness.mjs in its after hook.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { urlOf } from '../harness.mjs'
import { daemonWorld } from './harness.mjs'

export async function g1() {
  const w = await daemonWorld(), { tmp } = w
  const a = await w.open(), b = await w.open()
  const urlA = urlOf(await a.call('view', { graph: 'g1' })), urlB = urlOf(await b.call('view', { graph: 'g1' }))
  // The URL of a place of the session of urlA: a page URL ("main/:12", ":12") or a bare name.
  const placeUrl = (graph, seg, base = urlA) => { const u = new URL(base); return `${u.origin}${u.pathname.replace(/\/g\/.*$/, `/g/${graph}/${seg}`)}${u.search}` }
  const runOk = async (code, who = a) => { const r = await who.call('run', { code }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text).result }
  const runAll = async (code, who = a) => { const r = await who.call('run', { code }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text) }
  const newestOf = async (graph, name) => (await runOk(`return yield view.of(${JSON.stringify(`/g/${graph}/${name}`)})`)).value
  fs.writeFileSync(path.join(tmp, 'n.csv'), 'id,kind\na,Person\nb,Person\nc,City\n')
  fs.writeFileSync(path.join(tmp, 'e.csv'), 'src,tgt\na,b\na,b\nb,c\n')
  // The first view of g1 main, and its page URL.
  const main = await runOk(`
    return yield* task('import', function* () {
      yield g.addGraph('/g/g1')
      yield g.addNodes('/g/g1', [])
      yield io.importCsv('/g/g1', { nodes: { path: ${JSON.stringify(path.join(tmp, 'n.csv'))}, label: 'kind' }, edges: { path: ${JSON.stringify(path.join(tmp, 'e.csv'))} } })
      const v = yield view.layout('/g/g1/:' + (yield view.make('/g/g1')))
      yield view.name('/g/g1/main/:' + v)
      return v
    })`)
  return { ...w, a, b, urlA, urlB, placeUrl, runOk, runAll, newestOf, main, mainA: placeUrl('g1', `main/:${main}`) }
}
