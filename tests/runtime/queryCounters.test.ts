import assert from 'node:assert/strict'
import test from 'node:test'
import { queryFamily, QueryCounters } from '@/src/platform/db/observability/query-counters'

test('query family classification uses only fixed labels', () => {
  assert.equal(queryFamily('SELECT * FROM public.station_kv WHERE value = $1'), 'station_kv')
  assert.equal(queryFamily('WITH claimed AS (SELECT id FROM report_queue) UPDATE report_queue SET status = $1'), 'report_queue')
  assert.equal(queryFamily('SELECT pg_try_advisory_lock(hashtext($1))'), 'advisory_lock')
  assert.equal(queryFamily('SELECT secret FROM arbitrary_customer_table'), 'other')
  assert.equal(queryFamily('SELECT 1 ' + ' '.repeat(2048) + ' FROM tanks'), 'other')
})

test('bounded interval counters count empty and failed calls separately', () => {
  let now = 0
  const counters = new QueryCounters(() => now)
  counters.record('SELECT * FROM station_kv WHERE key = $1', 10, 0)
  counters.record('SELECT * FROM station_kv WHERE key = $1', 20, 2)
  counters.record('SELECT * FROM station_kv WHERE key = $1', 30, null, true)
  for (let n = 0; n < 1000; n++) counters.record('SELECT ' + n, 1, 1)
  now = 299_999
  assert.equal(counters.snapshotIfDue(), undefined)
  now = 300_000
  const snapshot = counters.snapshotIfDue()
  assert.deepEqual(snapshot, {
    windowMs: 300_000,
    calls: 1003,
    families: {
      station_kv: { calls: 3, empty: 1, failed: 1, elapsedMs: 60 },
      other: { calls: 1000, empty: 0, failed: 0, elapsedMs: 1000 },
    },
  })
  assert.equal(counters.snapshotIfDue(), undefined)
  now = 600_000
  assert.deepEqual(counters.snapshotIfDue(), { windowMs: 300_000, calls: 0, families: {} })
})
