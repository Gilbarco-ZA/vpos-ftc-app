import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { awaitQueuesDrained } = require('../../src/platform/runtime/persist-readiness.cjs')

function q(active = 0, queued = 0, failed = 0) {
  return [{ active, queued, failed }]
}

test('suspend readiness acknowledges only stable idle queues and a healthy database', async () => {
  let checked = 0
  const result = await awaitQueuesDrained(
    () => q(),
    async () => { checked++; return true },
    { timeoutMs: 500, pollMs: 5, requiredStableSamples: 3 },
  )
  assert.deepEqual(result, { ok: true, status: 'persisted' })
  assert.equal(checked, 1)
})

test('suspend readiness waits for pending and active writes to drain', async () => {
  let calls = 0
  const result = await awaitQueuesDrained(
    () => {
      calls++
      return calls < 3 ? q(1, 2, 0) : q()
    },
    async () => true,
    { timeoutMs: 500, pollMs: 5, requiredStableSamples: 2 },
  )
  assert.equal(result.ok, true)
  assert.ok(calls >= 4)
})

test('suspend readiness blocks when persistence queue has reported failures', async () => {
  const result = await awaitQueuesDrained(
    () => q(0, 0, 1),
    async () => true,
    { timeoutMs: 200, pollMs: 5, requiredStableSamples: 1 },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /failures/)
})

test('suspend readiness blocks when PostgreSQL is unavailable', async () => {
  const result = await awaitQueuesDrained(
    () => q(),
    async () => false,
    { timeoutMs: 200, pollMs: 5, requiredStableSamples: 2 },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /PostgreSQL/)
})

test('suspend readiness blocks rather than guessing after a timeout', async () => {
  const result = await awaitQueuesDrained(
    () => q(1, 0, 0),
    async () => true,
    { timeoutMs: 25, pollMs: 5, requiredStableSamples: 2 },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /timeout/)
})

test('suspend readiness rejects missing or malformed queue diagnostics', async () => {
  for (const diagnostics of [[], [null], [{ active: -1, queued: 0, failed: 0 }]]) {
    const result = await awaitQueuesDrained(
      () => diagnostics, async () => true,
      { timeoutMs: 200, pollMs: 5, requiredStableSamples: 1 },
    )
    assert.equal(result.ok, false)
  }
})

test('FTC is wired to a token-protected loopback suspend endpoint and blocks incoming work', () => {
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')
  const ws = readFileSync(new URL('../../server/forecourtWs.ts', import.meta.url), 'utf8')
  const config = readFileSync(new URL('../../.config/config.js', import.meta.url), 'utf8')
  assert.match(server, /isLoopback\(req\.socket\.remoteAddress\)/)
  assert.match(server, /req\.headers\['x-vpos-lifecycle-token'\] !== lifecycleToken/)
  assert.match(server, /await withinDeadline\(stopRuntimeOnce\(\), 9000\)/)
  assert.match(server, /checkPostgresHealth/)
  assert.match(server, /return sendJson\(res, 503, \{ ok: false, status: 'suspending' \}\)/)
  assert.match(ws, /globalThis\.__vposLifecycleSuspending/)
  assert.match(config, /enableNodeWebPersistHook:/)
  assert.match(config, /persistHookPort: 3080/)
})

test('suspend includes PostgreSQL leases, suppresses new JPL connections and propagates worker stop failures', () => {
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')
  const pg = readFileSync(new URL('../../src/platform/db/postgres/core.ts', import.meta.url), 'utf8')
  const jpl = readFileSync(new URL('../../src/modules/forecourt/infrastructure/jpl/lifecycle.ts', import.meta.url), 'utf8')
  const workers = readFileSync(new URL('../../src/modules/runtime/infrastructure/inProcessRuntime.ts', import.meta.url), 'utf8')
  assert.match(server, /beginJplSuspension\(\)/)
  assert.match(server, /getPostgresSuspendDiagnostics\(\)/)
  assert.match(server, /persistence acknowledgement rejected/)
  assert.match(pg, /pool\.on\('connect'/)
  assert.match(pg, /client\.on\('error'/)
  assert.match(pg, /pool\.totalCount - pool\.idleCount/)
  assert.match(pg, /__vposPostgresSuspendErrors/)
  assert.match(jpl, /export const beginJplSuspension/)
  assert.match(jpl, /if \(globalThis\.__jplTcpShuttingDown\) return/)
  assert.match(workers, /await fn\?\.\(\)/)
  assert.match(workers, /await pendingMonitor/)
  assert.match(workers, /in-process runtime worker or monitor stop failed/)
})

const { createWorkerDrain } = require('../../src/platform/runtime/worker-drain.cjs')

test('worker drain wakes idle sleeps and waits for work spawned during stop', async () => {
  const drain = createWorkerDrain()
  let finish
  const child = new Promise(resolve => { finish = resolve })
  let completed = false
  drain.track((async () => {
    await drain.sleep(60_000)
    await drain.track(child)
  })())
  const stop = drain.stop().then(() => { completed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(completed, false)
  finish()
  await stop
  assert.equal(completed, true)
})

test('worker drain rejects an operation failure during stop', async () => {
  const drain = createWorkerDrain()
  let reject
  drain.track(new Promise((_resolve, fail) => { reject = fail }))
  const stop = drain.stop()
  reject(new Error('write failed'))
  await assert.rejects(stop, /worker operation failed/)
})

test('suspend rechecks queues after database verification', async () => {
  let failed = 0
  const result = await awaitQueuesDrained(
    () => q(0, 0, failed),
    async () => { failed++; return true },
    { timeoutMs: 500, requiredStableSamples: 1 },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /failures/)
})

test('idle PostgreSQL shutdown is distinguished from checked-out client or query failures', () => {
  const core = readFileSync(new URL('../../src/platform/db/postgres/core.ts', import.meta.url), 'utf8')
  assert.match(core, /checkedOut\.has\(client\)/)
  assert.match(core, /pool\.on\('acquire'/)
  assert.match(core, /pool\.on\('release'/)
  assert.match(core, /recordPostgresSuspendFailure\(\)/)
  assert.match(core, /commit\.command !== 'COMMIT'/)
})

test('tracked bus work remains visible to the final persistence queue check', async () => {
  const drain = createWorkerDrain()
  let finish
  drain.track(new Promise(resolve => { finish = resolve }))
  assert.deepEqual(drain.diagnostics(), { active: 1, queued: 0, failed: 0 })
  const stop = drain.stop()
  finish()
  await stop
  assert.deepEqual(drain.diagnostics(), { active: 0, queued: 0, failed: 0 })
})

test('server-facing configuration watcher returns a real asynchronous drain handle', () => {
  const facade = readFileSync(new URL('../../src/modules/forecourt/application/forecourtRuntime.ts', import.meta.url), 'utf8')
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')
  assert.match(facade, /startForecourtRuntimeConfigWatcher\([\s\S]*?\): \(\) => Promise<void>/)
  assert.match(facade, /drain\.track\(loadForecourtRuntimeConfigFromDbImpl\(stationId\)\)/)
  assert.match(facade, /return async \(\) => \{\s*unsubscribe\(\)\s*await drain\.stop\(\)/)
  assert.match(server, /watcher\?\.\(\)/)
  assert.doesNotMatch(facade, /setInterval/)
})
