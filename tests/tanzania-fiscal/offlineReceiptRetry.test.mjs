import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

function load(relative, dependencies = {}, globals = {}) {
  const source = readFileSync(new URL('../../' + relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const exports = {}
  runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected import: ${name}`)
      return dependencies[name]
    },
    ...globals,
  })
  return exports
}

function fixture() {
  let now = 0
  let registered = false
  let enabled = true
  let unexpected = false
  let timer
  let pending
  let stopped = false
  let beforeQueries = 0
  let beforeAttempts = 0
  let recoveryAttempts = 0
  const errors = []
  const heartbeats = []
  const domain = load('src/modules/tanzania-fiscal/domain/receiptVerificationPrefix.ts')
  const policy = load('src/shared/runtime/idle-poll-policy.ts', {}, {
    performance: { now: () => now },
  })
  const worker = load(
    'src/modules/transactions/infrastructure/fiscalization/offlineReceiptPrintWorker.ts',
    {
      '@/src/platform/runtime/worker-drain.cjs': {
        createWorkerDrain: () => ({
          track(work) { pending = work; return work },
          async stop() { await pending; stopped = true },
        }),
      },
      '@/src/platform/db/postgres': {
        async queryOne() { return { auto_print_receipts: enabled } },
        async queryAll(sql) {
          if (sql.includes('JOIN LATERAL')) return [{ transaction_id: 'recovery', response_payload: {} }]
          beforeQueries++
          return [{ transaction_id: 'before' }]
        },
      },
      '@/src/shared/runtime/idle-poll-policy': policy,
      '@/src/shared/runtime/heartbeats': {
        async upsertProcessHeartbeat(value) { heartbeats.push(value) },
      },
      '@/src/shared/utils/getStationId': { getStationId: () => 'station' },
      '@/src/shared/utils/logger': {
        logger: { error(tag, value) { errors.push(value) }, info() {} },
      },
      '@/src/modules/tanzania-fiscal/domain/receiptVerificationPrefix': domain,
      './autoPrintFiscalReceipt': {
        async enqueueAutoPrintFiscalReceipt(input) {
          if (input.phase === 'before_fiscalization') {
            beforeAttempts++
            if (unexpected) throw new Error('database failure')
            domain.resolveTanzaniaReceiptVerificationPrefix({
              registeredReceiptCode: registered ? 'ABC123' : null,
            })
          } else {
            recoveryAttempts++
          }
          return { enqueued: true }
        },
      },
      './proxyOfflineSubmission': { isOfflineProxySubmission: () => true },
    },
    {
      process: { pid: 42 },
      setInterval(callback) { timer = callback; return { unref() {} } },
      clearInterval() { timer = undefined },
    },
  )
  const stop = worker.startOfflineReceiptPrintWorker()
  return {
    async initial() { await pending },
    async tick(at) { now = at; timer(); await pending },
    register() { registered = true },
    disable() { enabled = false },
    failUnexpectedly() { unexpected = true },
    stop,
    snapshot: () => ({
      beforeQueries, beforeAttempts, recoveryAttempts, errors,
      heartbeat: heartbeats.at(-1), stopped, timer,
    }),
    domain,
  }
}

test('missing registered code defers only before-fiscalization and preserves degraded heartbeat', async () => {
  const f = fixture()
  await f.initial()
  let s = f.snapshot()
  assert.equal(s.beforeAttempts, 1)
  assert.equal(s.recoveryAttempts, 1)
  assert.equal(s.heartbeat.connected, false)
  assert.match(s.heartbeat.lastError, /receiptCode is unavailable/)
  assert.equal(s.errors[0].retryDelayMs, 4000)
  await f.tick(2000)
  s = f.snapshot()
  assert.equal(s.beforeQueries, 1)
  assert.equal(s.beforeAttempts, 1)
  assert.equal(s.recoveryAttempts, 2)
  assert.equal(s.errors.length, 1)
  assert.equal(s.heartbeat.connected, false)
  await f.tick(4000)
  assert.equal(f.snapshot().errors[1].retryDelayMs, 8000)
  f.register()
  await f.tick(12000)
  s = f.snapshot()
  assert.equal(s.beforeAttempts, 3)
  assert.equal(s.heartbeat.connected, true)
  assert.equal(s.heartbeat.lastError, null)
  assert.equal(s.heartbeat.metrics.beforeReceiptRetryDelayMs, 0)
  await f.stop()
  assert.equal(f.snapshot().stopped, true)
  assert.equal(f.snapshot().timer, undefined)
})

test('retry delay remains bounded and disabling auto-print clears the deferred state', async () => {
  const f = fixture()
  await f.initial()
  let at = 0
  for (let i = 0; i < 8; i++) {
    at += f.snapshot().errors.at(-1).retryDelayMs
    await f.tick(at)
  }
  assert.equal(f.snapshot().errors.at(-1).retryDelayMs, 60000)
  f.disable()
  await f.tick(at + 2000)
  assert.equal(f.snapshot().heartbeat.connected, true)
  assert.equal(f.snapshot().heartbeat.lastError, null)
  await f.stop()
})

test('unexpected errors still use the ordinary failure path', async () => {
  const f = fixture()
  await f.initial()
  f.failUnexpectedly()
  await f.tick(4000)
  const s = f.snapshot()
  assert.equal(s.errors.at(-1).msg, 'tick failed')
  assert.match(s.heartbeat.lastError, /database failure/)
  assert.equal(s.heartbeat.connected, false)
  await f.stop()
})
