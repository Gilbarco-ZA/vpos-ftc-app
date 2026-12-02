import assert from 'node:assert/strict'
import test from 'node:test'
import { HeartbeatWritePolicy } from '@/src/shared/runtime/heartbeat-write-policy'

test('periodic unchanged heartbeats coalesce, transitions persist immediately', async () => {
  let now = 0
  let writes = 0
  const policy = new HeartbeatWritePolicy(5000, () => now)
  const persist = async () => { writes++ }
  await policy.write('worker', 'running', persist)
  now = 4999
  await policy.write('worker', 'running', persist)
  assert.equal(writes, 1)
  await policy.write('worker', 'error', persist)
  assert.equal(writes, 2)
  now += 5000
  await policy.write('worker', 'error', persist)
  assert.equal(writes, 3)
})

test('concurrent writes coalesce and failed writes do not advance liveness', async () => {
  const policy = new HeartbeatWritePolicy(5000, () => 0)
  let writes = 0
  await assert.rejects(policy.write('worker', 'running', async () => { throw new Error('db') }))
  await Promise.all(Array.from({ length: 10 }, () =>
    policy.write('worker', 'running', async () => { writes++ }),
  ))
  assert.equal(writes, 1)
})

test('30-second checkpoints preserve live observations without rewriting the row', async () => {
  let now = 0
  let writes = 0
  const policy = new HeartbeatWritePolicy<number>(30_000, () => now)
  const persist = async () => String(++writes)
  await policy.write('worker', 'running', persist, now)
  now = 5000
  await policy.write('worker', 'running', persist, now)
  assert.equal(writes, 1)
  assert.equal(policy.observation('worker', '1', 'running'), 5000)
  assert.equal(policy.observation('worker', 'foreign', 'running'), undefined)
  assert.equal(policy.observation('worker', '1', 'error'), undefined)
  now = 30_000
  await policy.write('worker', 'running', persist, now)
  assert.equal(writes, 2)
  await policy.write('worker', 'error', persist, now)
  assert.equal(writes, 3)
})

test('failed or invalidated checkpoints never advance local liveness', async () => {
  const policy = new HeartbeatWritePolicy<number>(30_000, () => 0)
  await policy.write('worker', 'running', async () => 'a', 1)
  await assert.rejects(policy.write('worker', 'error', async () => { throw new Error('db') }, 2))
  assert.equal(policy.observation('worker', 'a', 'running'), undefined)
  await policy.write('worker', 'running', async () => 'b', 3)
  let release!: (value: string) => void
  const pending = policy.write('worker', 'error', () => new Promise(resolve => { release = resolve }), 4)
  await Promise.resolve()
  policy.invalidate('worker')
  release('c')
  await pending
  assert.equal(policy.observation('worker', 'c', 'error'), undefined)
  await policy.write('worker', 'error', async () => 'd', 5)
  assert.equal(policy.observation('worker', 'd', 'error'), 5)
})

test('station invalidation is scoped to that station', async () => {
  const policy = new HeartbeatWritePolicy<number>(30_000, () => 0)
  const a = JSON.stringify(['a', 'worker'])
  const b = JSON.stringify(['ab', 'worker'])
  await policy.write(a, 'running', async () => 'a', 1)
  await policy.write(b, 'running', async () => 'b', 2)
  policy.invalidateStation('a')
  assert.equal(policy.observation(a, 'a', 'running'), undefined)
  assert.equal(policy.observation(b, 'b', 'running'), 2)
})

test('unchanged pending checkpoint keeps the last successful observation, not the new one', async () => {
  let now = 0
  const policy = new HeartbeatWritePolicy<number>(30_000, () => now)
  await policy.write('worker', 'running', async () => 'a', 0)
  now = 25_000
  await policy.write('worker', 'running', async () => 'unused', now)
  now = 30_000
  let release!: (value: string) => void
  const pending = policy.write('worker', 'running', () => new Promise(resolve => { release = resolve }), now)
  await Promise.resolve()
  assert.equal(policy.observation('worker', 'a', 'running'), 25_000)
  assert.equal(policy.observation('worker', 'b', 'running'), undefined)
  release('b')
  await pending
  // A reader that received the old database row after commit must fall back to persisted freshness.
  assert.equal(policy.observation('worker', 'a', 'running'), undefined)
  assert.equal(policy.observation('worker', 'b', 'running'), 30_000)
})

test('failed unchanged checkpoint clears the old observation and retries', async () => {
  let now = 0
  const policy = new HeartbeatWritePolicy<number>(30_000, () => now)
  await policy.write('worker', 'running', async () => 'a', 0)
  now = 30_000
  await assert.rejects(policy.write('worker', 'running', async () => { throw new Error('db') }, now))
  assert.equal(policy.observation('worker', 'a', 'running'), undefined)
  await policy.write('worker', 'running', async () => 'b', now)
  assert.equal(policy.observation('worker', 'b', 'running'), 30_000)
})

test('invalidation discards queued calls from a previous generation', async () => {
  const policy = new HeartbeatWritePolicy<number>(30_000, () => 0)
  let release!: (value: string) => void
  const pending = policy.write('worker', 'running', () => new Promise(resolve => { release = resolve }), 1)
  await Promise.resolve()
  let obsoleteWrites = 0
  const queued = policy.write('worker', 'error', async () => { obsoleteWrites++; return 'obsolete' }, 2)
  policy.invalidate('worker')
  const current = policy.write('worker', 'running', async () => 'current', 3)
  release('old')
  await Promise.all([pending, queued, current])
  assert.equal(obsoleteWrites, 0)
  assert.equal(policy.observation('worker', 'old', 'running'), undefined)
  assert.equal(policy.observation('worker', 'current', 'running'), 3)
})
