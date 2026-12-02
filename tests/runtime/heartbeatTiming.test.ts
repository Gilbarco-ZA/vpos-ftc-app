import assert from 'node:assert/strict'
import test from 'node:test'

import {
  forecourtConfigSyncPollMs,
  heartbeatCheckpointMs,
  heartbeatReadMaxAgeMs,
  tanzaniaDailyTotalsPollMs,
  workerHeartbeatStaleMs,
} from '@/src/shared/runtime/heartbeat-timing'

test('checkpoint cadence is bounded and supports legacy compatibility', () => {
  assert.equal(heartbeatCheckpointMs('30000'), 30_000)
  assert.equal(heartbeatCheckpointMs('5000'), 5000)
  assert.equal(heartbeatCheckpointMs('invalid'), 30_000)
  assert.equal(heartbeatCheckpointMs('60000'), 30_000)
  assert.equal(heartbeatCheckpointMs('1'), 5000)
})

test('slow worker cadence is not subject to the fast worker timeout', () => {
  assert.equal(forecourtConfigSyncPollMs('invalid'), 600_000)
  assert.equal(forecourtConfigSyncPollMs(1), 60_000)
  assert.equal(tanzaniaDailyTotalsPollMs(1), 10_000)
  assert.equal(workerHeartbeatStaleMs('posCommandsWorker', 20_000), 20_000)
  assert.equal(workerHeartbeatStaleMs('atgPollingWorker', 15_000), 60_000)
  assert.ok(workerHeartbeatStaleMs('forecourtConfigSyncWorker', 15_000) >= 180_000)
  assert.ok(workerHeartbeatStaleMs('tanzaniaDailyTotalsWorker', 15_000) >= 180_000)
})

test('only persisted-only readers receive checkpoint cadence allowance', () => {
  assert.equal(heartbeatReadMaxAgeMs(20_000, 'local'), 20_000)
  assert.equal(heartbeatReadMaxAgeMs(20_000), 20_000)
  assert.equal(heartbeatReadMaxAgeMs(20_000, 'persisted'), 20_000 + heartbeatCheckpointMs() - 5000)
})
