import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HEARTBEAT_BATCH_MAX_ROWS,
  HeartbeatCheckpointBatcher,
  buildHeartbeatCheckpointBatch,
  canBatchHeartbeatCheckpoint,
  type HeartbeatCheckpointInput,
  type HeartbeatCheckpointRow,
} from '../../src/shared/runtime/heartbeat-checkpoint-batch'
import { HeartbeatWritePolicy } from '../../src/shared/runtime/heartbeat-write-policy'

const stationA = '00000000-0000-4000-8000-000000000001'
const stationB = '00000000-0000-4000-8000-000000000002'

const heartbeat = (processName = 'worker', stationId = stationA): HeartbeatCheckpointInput => ({
  stationId, processName, pid: 42, status: 'running', connected: true,
  metrics: { heartbeat: true }, lastError: null, restartCount: 0,
})

const returned = (rows: readonly HeartbeatCheckpointInput[]): HeartbeatCheckpointRow[] =>
  rows.map(row => ({
    stationId: row.stationId, processName: row.processName,
    checkpoint: `${row.stationId}/${row.processName}`,
  }))

test('only healthy hosted routine checkpoints are eligible; opt-out and legacy remain direct', () => {
  const eligible = { routine: true, hosted: true, enabled: true, checkpointMs: 30_000, suspending: false }
  assert.equal(canBatchHeartbeatCheckpoint(heartbeat(), eligible), true)
  assert.equal(canBatchHeartbeatCheckpoint({ ...heartbeat(), status: 'idle' }, eligible), true)
  assert.equal(canBatchHeartbeatCheckpoint({ ...heartbeat(), status: 'OK' }, eligible), true)
  for (const patch of [
    { routine: false }, { hosted: false }, { enabled: false },
    { checkpointMs: 5000 }, { suspending: true },
  ]) {
    assert.equal(canBatchHeartbeatCheckpoint(heartbeat(), { ...eligible, ...patch }), false)
  }
  for (const patch of [
    { connected: false }, { lastError: 'failure' }, { status: 'stopped' },
    { status: 'waiting-for-printer' }, { stationId: 'legacy' },
    { metrics: { lastError: 'failure' } },
  ]) {
    assert.equal(canBatchHeartbeatCheckpoint({ ...heartbeat(), ...patch }, eligible), false)
  }
})

test('multirow upsert has typed placeholders, exact composite key and original update columns', () => {
  const a = heartbeat('worker', stationA)
  const b = { ...heartbeat('worker', stationB), pid: null, metrics: { count: 4 } }
  const { sql, params } = buildHeartbeatCheckpointBatch([a, b])
  assert.match(sql, /INSERT INTO process_heartbeats/)
  assert.match(sql, /\(\$1::uuid,\$2::text,\$3::integer,\$4::text,\$5::boolean,\$6::jsonb,\$7::text,\$8::integer,NOW\(\)\)/)
  assert.match(sql, /\(\$9::uuid,\$10::text,\$11::integer,\$12::text,\$13::boolean,\$14::jsonb,\$15::text,\$16::integer,NOW\(\)\)/)
  assert.match(sql, /ON CONFLICT \(station_id, process_name\) DO UPDATE/)
  for (const column of ['pid', 'status', 'connected', 'metrics', 'last_error', 'restart_count']) {
    assert.ok(sql.includes(`${column} = EXCLUDED.${column}`))
  }
  assert.match(sql, /last_heartbeat_at = NOW\(\),\s*updated_at = NOW\(\)/)
  assert.match(sql, /RETURNING station_id::text AS "stationId", process_name AS "processName",\s*last_heartbeat_at::text AS checkpoint/)
  assert.deepEqual(params, [
    stationA, 'worker', 42, 'running', true, { heartbeat: true }, null, 0,
    stationB, 'worker', null, 'running', true, { count: 4 }, null, 0,
  ])
  assert.throws(() => buildHeartbeatCheckpointBatch([]), /batch size/)
  assert.throws(() => buildHeartbeatCheckpointBatch([a, a]), /Duplicate/)
  assert.throws(() => buildHeartbeatCheckpointBatch(Array.from({ length: 33 }, (_, i) => heartbeat(String(i)))), /batch size/)
})

test('nearby checkpoints share one commit and RETURNING order cannot mix stations', async () => {
  const calls: HeartbeatCheckpointInput[][] = []
  const batcher = new HeartbeatCheckpointBatcher(async rows => {
    calls.push([...rows])
    return returned(rows).reverse()
  }, () => false, 60_000)
  const first = batcher.enqueue(heartbeat('worker', stationA))
  const second = batcher.enqueue(heartbeat('worker', stationB))
  assert.equal(batcher.diagnostics().queued, 2)
  assert.equal(calls.length, 0)
  await batcher.drain()
  assert.deepEqual(await Promise.all([first, second]), [`${stationA}/worker`, `${stationB}/worker`])
  assert.equal(calls.length, 1)
  assert.deepEqual(batcher.diagnostics(), {
    active: 0, queued: 0, failed: 0, batches: 1, committedBatches: 1,
    committedRows: 2, avoidedStatements: 1, largestBatch: 2, failedBatches: 0,
  })
})

test('fixed timer dispatches a singleton without waiting for other workers', async () => {
  const batcher = new HeartbeatCheckpointBatcher(async rows => returned(rows), () => false, 1)
  assert.equal(await batcher.enqueue(heartbeat()), `${stationA}/worker`)
  assert.equal(batcher.diagnostics().committedRows, 1)
  assert.equal(batcher.diagnostics().avoidedStatements, 0)
})

test('maximum batch size dispatches immediately; duplicate pending callers are rejected', async () => {
  const calls: number[] = []
  const batcher = new HeartbeatCheckpointBatcher(async rows => {
    calls.push(rows.length)
    return returned(rows)
  }, () => false, 60_000)
  const first = batcher.enqueue(heartbeat('0'))
  await assert.rejects(batcher.enqueue(heartbeat('0')), /Duplicate pending/)
  const rest = Array.from({ length: HEARTBEAT_BATCH_MAX_ROWS - 1 }, (_, i) => batcher.enqueue(heartbeat(String(i + 1))))
  assert.equal(batcher.diagnostics().queued, 0)
  assert.equal(calls[0], HEARTBEAT_BATCH_MAX_ROWS)
  await Promise.all([first, ...rest])
  const extra = batcher.enqueue(heartbeat('extra'))
  await batcher.drain()
  await extra
  assert.deepEqual(calls, [HEARTBEAT_BATCH_MAX_ROWS, 1])
})

test('failed or incomplete batch results reject every caller, never invent checkpoints', async () => {
  let suspending = false
  let mode: 'failure' | 'partial' | 'success' = 'failure'
  const batcher = new HeartbeatCheckpointBatcher(async rows => {
    if (mode === 'failure') throw new Error('database unavailable')
    return mode === 'partial' ? returned(rows).slice(0, 1) : returned(rows)
  }, () => suspending, 60_000)
  const pair = () => Promise.allSettled([
    batcher.enqueue(heartbeat('a')), batcher.enqueue(heartbeat('b')),
  ])
  const failed = pair()
  await batcher.drain()
  assert.deepEqual((await failed).map(x => x.status), ['rejected', 'rejected'])
  assert.equal(batcher.diagnostics().failedBatches, 1)
  assert.equal(batcher.diagnostics().failed, 0)
  assert.equal(batcher.diagnostics().committedRows, 0)
  mode = 'partial'
  const partial = pair()
  suspending = true
  await batcher.drain()
  assert.deepEqual((await partial).map(x => x.status), ['rejected', 'rejected'])
  assert.equal(batcher.diagnostics().failed, 1)
  assert.equal(batcher.diagnostics().avoidedStatements, 0)
  mode = 'success'
  suspending = false
  const recovered = pair()
  await batcher.drain()
  assert.deepEqual((await recovered).map(x => x.status), ['fulfilled', 'fulfilled'])
  assert.equal(batcher.diagnostics().committedRows, 2)
  // A failure during suspension remains a blocker for that runtime.
  assert.equal(batcher.diagnostics().failed, 1)
})

test('drain waits for the dispatched database statement before completing', async () => {
  let finish!: (rows: readonly HeartbeatCheckpointRow[]) => void
  let drained = false
  const batcher = new HeartbeatCheckpointBatcher(() => new Promise(resolve => { finish = resolve }), () => true, 60_000)
  const result = batcher.enqueue(heartbeat())
  const drain = batcher.drain().then(() => { drained = true })
  await Promise.resolve()
  assert.equal(batcher.diagnostics().active, 1)
  assert.equal(drained, false)
  finish(returned([heartbeat()]))
  await drain
  await result
  assert.equal(batcher.diagnostics().active, 0)
  assert.equal(drained, true)
})

test('write policy identifies only a due unchanged successful checkpoint as routine', async () => {
  let now = 0
  let version = 0
  const modes: boolean[] = []
  const policy = new HeartbeatWritePolicy<number>(30_000, () => now)
  const persist = async (routine: boolean) => {
    modes.push(routine)
    return String(++version)
  }
  await policy.write('worker', 'running', persist, now)
  now = 5000
  await policy.write('worker', 'running', persist, now)
  now = 30_000
  await policy.write('worker', 'running', persist, now)
  await policy.write('worker', 'error', persist, now)
  policy.invalidate('worker')
  await policy.write('worker', 'error', persist, now)
  assert.deepEqual(modes, [false, true, false, false])
})

test('failed batch invalidates the prior observation and retry is immediate', async () => {
  let now = 0
  const policy = new HeartbeatWritePolicy<number>(30_000, () => now)
  const batcher = new HeartbeatCheckpointBatcher(async () => { throw new Error('db') }, () => false, 60_000)
  await policy.write('worker', 'running', async routine => {
    assert.equal(routine, false)
    return 'previous'
  }, 0)
  now = 30_000
  const pending = policy.write('worker', 'running', async routine => {
    assert.equal(routine, true)
    return await batcher.enqueue(heartbeat())
  }, now)
  const rejected = assert.rejects(pending, /db/)
  await Promise.resolve()
  assert.equal(policy.observation('worker', 'previous', 'running'), 0)
  assert.equal(batcher.diagnostics().queued, 1)
  await batcher.drain()
  await rejected
  assert.equal(policy.observation('worker', 'previous', 'running'), undefined)
  await policy.write('worker', 'running', async routine => {
    assert.equal(routine, false)
    return 'recovered'
  }, now)
  assert.equal(policy.observation('worker', 'recovered', 'running'), now)
})
