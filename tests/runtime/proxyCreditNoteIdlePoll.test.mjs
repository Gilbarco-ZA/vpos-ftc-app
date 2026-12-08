import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const read = (path) =>
  readFileSync(new URL('../../' + path, import.meta.url), 'utf8')

function load(source, globals = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const exports = {}
  runInNewContext(outputText, { exports, ...globals })
  return exports
}

function fixture() {
  let now = 0
  let invoiceClaims = 0
  let creditClaims = 0
  let creditSends = 0
  let stationLoads = 0
  let heartbeats = 0
  let queued = false
  let routeReads = 0
  let linkingWindow = 30
  let fallbackReads = 0
  const claimWindows = []
  const timers = []
  const pending = []
  const { IdlePollPolicy } = load(
    read('src/shared/runtime/idle-poll-policy.ts'),
    { performance: { now: () => now } },
  )
  const source = read(
    'src/modules/transactions/infrastructure/fiscalization/proxySenderWorker.ts',
  )
  const start = source.indexOf('export function startProxyFiscalSenderWorker(')
  assert.ok(start >= 0)
  const { startProxyFiscalSenderWorker } = load(source.slice(start), {
    IdlePollPolicy,
    WORKER_NAME: 'proxySenderWorker',
    HEARTBEAT_MS: 5000,
    process: { env: {} },
    Date: { now: () => now + 1000000 },
    setInterval(callback) {
      const timer = { callback, active: true }
      timers.push(timer)
      return timer
    },
    clearInterval(timer) { timer.active = false },
    createWorkerDrain: () => ({
      track(work) { pending.push(work); return work },
      async stop() { await Promise.allSettled(pending) },
    }),
    logger: { info() {}, warn() {} },
    async getStationFiscalizationRoute() {
      routeReads++
      return { route: 'proxy', country: 'ZA' }
    },
    async getStationFiscalizationRouteSnapshot() {
      routeReads++
      return { route: { route: 'proxy', country: 'ZA' }, linkingWindowSeconds: linkingWindow }
    },
    async getStationLinkingWindowSeconds() { fallbackReads++; return 45 },
    normalizeLinkingWindowSeconds(value) { return value },
    async reconcilePendingProxyFiscalizations() {
      return { finalized: 0, failed: 0 }
    },
    async claimEligibleProxyFiscalizationTransactionsRepo(input) {
      claimWindows.push(input.linkingWindowSeconds)
      invoiceClaims++
      return []
    },
    async claimCreditNoteQueueItems() {
      creditClaims++
      if (!queued) return []
      queued = false
      return [{ id: 'credit-note', payload: { creditNoteId: 'credit-note' } }]
    },
    async loadStation() { stationLoads++; return {} },
    async safeAsync(work) { return work },
    async sendCreditNoteQueueItemToProxy() { creditSends++ },
    async upsertProcessHeartbeat() { heartbeats++ },
    getFiscalizationLegacyFallbackReadCount: () => 0,
  })
  const stop = startProxyFiscalSenderWorker({ stationId: 'station' })
  async function settle() {
    while (pending.length) await Promise.all(pending.splice(0))
  }
  return {
    settle,
    async tick(at) {
      now = at
      // Registration order is heartbeat, invoice, credit-note.
      if (at % 5000 === 0 && timers[0].active) timers[0].callback()
      for (const timer of timers.slice(1)) {
        if (timer.active) timer.callback()
      }
      await settle()
    },
    queue() { queued = true },
    setLinkingWindow(value) { linkingWindow = value },
    configReads: () => ({ fallbackReads, claimWindows: [...claimWindows] }),
    stop,
    snapshot: () => ({ invoiceClaims, creditClaims, creditSends, stationLoads, heartbeats, routeReads }),
  }
}

test('empty credit-note claims back off without delaying invoices or heartbeats', async () => {
  const f = fixture()
  await f.settle()
  for (let t = 1000; t <= 11000; t += 1000) await f.tick(t)
  const s = f.snapshot()
  assert.equal(s.invoiceClaims, 12)
  // Credit-note claims at 0, 2, 6 and 11 seconds.
  assert.equal(s.creditClaims, 4)
  assert.equal(s.routeReads, 16)
  assert.equal(s.stationLoads, 0)
  assert.equal(s.heartbeats, 2)
  await f.stop()
  await f.tick(12000)
  assert.deepEqual(f.snapshot(), s)
})

test('a real credit-note batch resets polling to the active interval', async () => {
  const f = fixture()
  await f.settle()
  await f.tick(1000)
  f.queue()
  await f.tick(2000)
  assert.equal(f.snapshot().creditSends, 1)
  assert.equal(f.snapshot().stationLoads, 1)
  f.queue()
  await f.tick(3000)
  assert.equal(f.snapshot().creditSends, 2)
  assert.equal(f.snapshot().invoiceClaims, 4)
  await f.stop()
})

test('invoice poll uses fresh linking-window values and retains missing-row fallback', async () => {
  const f = fixture()
  await f.settle()
  f.setLinkingWindow(60)
  await f.tick(1000)
  f.setLinkingWindow(null)
  await f.tick(2000)
  assert.deepEqual(f.configReads(), { fallbackReads: 0, claimWindows: [30, 60, null] })
  f.setLinkingWindow(undefined)
  await f.tick(3000)
  assert.deepEqual(f.configReads(), { fallbackReads: 1, claimWindows: [30, 60, null, 45] })
  await f.stop()
})
