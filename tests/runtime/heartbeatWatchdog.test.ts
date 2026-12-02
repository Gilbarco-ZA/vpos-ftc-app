import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assessWorkerHeartbeat,
  HeartbeatRestartConfirmation,
  isHeartbeatDatabasePressured,
} from '@/src/shared/runtime/heartbeat-watchdog'

const base = { now: 100_000, startedAt: 0, staleMs: 25_000, checkpointAllowanceMs: 25_000, ownerPid: 42 }
const heartbeat = (at: number, source: 'local' | 'persisted', pid = 42) => ({
  pid, lastHeartbeatAt: new Date(at).toISOString(), heartbeatSource: source,
})

test('matching local observations retain the fast-worker timeout', () => {
  assert.equal(assessWorkerHeartbeat({ ...base, heartbeat: heartbeat(75_000, 'local') }).stale, false)
  assert.equal(assessWorkerHeartbeat({ ...base, heartbeat: heartbeat(74_999, 'local') }).stale, true)
})

test('persisted fallback during checkpoint/read race receives bounded allowance', () => {
  const result = assessWorkerHeartbeat({ ...base, heartbeat: heartbeat(65_000, 'persisted') })
  assert.equal(result.stale, false)
  assert.equal(result.thresholdMs, 50_000)
  assert.equal(assessWorkerHeartbeat({ ...base, heartbeat: heartbeat(49_999, 'persisted') }).stale, true)
  assert.equal(assessWorkerHeartbeat({ ...base, checkpointAllowanceMs: 0, heartbeat: heartbeat(65_000, 'persisted') }).stale, true)
})

test('startup grace, previous generation and missing heartbeat are distinct', () => {
  assert.equal(assessWorkerHeartbeat({ ...base, startedAt: 90_000, heartbeat: null }).reason, 'startup_grace')
  assert.equal(assessWorkerHeartbeat({ ...base, startedAt: 70_000, heartbeat: heartbeat(69_999, 'persisted') }).reason, 'previous_generation')
  assert.equal(assessWorkerHeartbeat({ ...base, heartbeat: null }).reason, 'missing')
  assert.equal(assessWorkerHeartbeat({ ...base, heartbeat: { lastHeartbeatAt: 'invalid' } }).reason, 'invalid_timestamp')
  assert.equal(assessWorkerHeartbeat({ ...base, startedAt: 70_000, heartbeat: heartbeat(69_999, 'persisted', 43) }).reason, 'foreign_fresh')
})

test('stale reading must be confirmed and fresh reading cancels suspicion', () => {
  const policy = new HeartbeatRestartConfirmation()
  assert.equal(policy.observe('tx', true, false), 'suspect')
  assert.equal(policy.observe('tx', false, false), 'healthy')
  assert.equal(policy.observe('tx', true, false), 'suspect')
  assert.equal(policy.observe('tx', true, false), 'restart')
  policy.clear('tx')
  assert.equal(policy.observe('tx', true, false), 'suspect')
})

test('database pressure interrupts confirmation without refreshing liveness', () => {
  const policy = new HeartbeatRestartConfirmation()
  assert.equal(isHeartbeatDatabasePressured({ totalCount: 5, idleCount: 0, waitingCount: 1, max: 20 }), true)
  assert.equal(isHeartbeatDatabasePressured({ totalCount: 20, idleCount: 0, waitingCount: 0, max: 20 }), true)
  assert.equal(isHeartbeatDatabasePressured({ totalCount: 6, idleCount: 4, waitingCount: 0, max: 20 }), false)
  assert.equal(policy.observe('tx', true, false), 'suspect')
  assert.equal(policy.observe('tx', true, true), 'deferred')
  assert.equal(policy.observe('tx', true, true), 'still_deferred')
  assert.equal(policy.observe('tx', true, false), 'suspect')
  assert.equal(policy.observe('tx', true, false), 'restart')
  assert.equal(policy.observe('pos', true, false), 'suspect')
})
