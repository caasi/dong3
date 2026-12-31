// The harness of the browser tests of the quiver page: start() makes a world with one quiver session and one Chromium.
// A test file calls it (or nav() of nav.mjs, which calls it) in its before hook, and end() of ../harness.mjs in its after
// hook. node --test runs each file in its own process, so the files run at the same time. Needs npm ci in
// plugins/quiver and tools/quiver, and the Chromium of Playwright (npx playwright install chromium).
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { atEnd, live, sleep, world } from '../harness.mjs'

export const sessionOf = page => page.evaluate(() => sessionStorage.getItem('quiver-session'))
export const closed = async ctx => { await ctx.close(); await sleep(300) }

export async function start() {
  const w = await world()
  // A page that the browser closed opens no new stream, so the daemon must not end between two tests.
  const { child, call } = await w.open({ QUIVER_GRACE_MS: '20000' })
  const run = async code => { const r = await call('run', { code }); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text).result }
  live()
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] })
  await atEnd(() => browser.close())
  live()
  // Network errors are expected: a route fake fails, and the server answers 409 to a viewport of a place that has no stream yet. Any
  // other error of a page, an uncaught exception or a console error, is a fault of page.html and fails the suite.
  const network = [], faults = []
  const isNetwork = t => t.startsWith('Failed to load resource:')
  // Every page of the suite comes from here, so that no flow escapes the fault check.
  async function newPage(options = {}) {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...options }), page = await ctx.newPage()
    page.on('pageerror', e => faults.push(String(e)))
    page.on('console', m => {
      if (m.type() === 'error') (isNetwork(m.text()) ? network : faults).push(m.text())
      // The browser reports a WebGL call that is not valid as a warning.
      if (m.type() === 'warning' && m.text().includes('INVALID_')) faults.push(m.text())
    })
    return { ctx, page }
  }
  // Every page fault of the file fails the file, also when a name pattern ran one test alone.
  await atEnd(() => { console.log('network errors (expected):', network.length); assert.deepEqual(faults, [], 'page faults') })
  // For a test that makes a page fault on purpose: it takes the faults so far, and compares them.
  const takeFaults = () => faults.splice(0)
  // For a test that makes a server of its own: the end of the file closes the others.
  const finish = async () => { await browser.close(); await w.close() }
  return { DATA: w.DATA, child, call, run, newPage, takeFaults, finish }
}
