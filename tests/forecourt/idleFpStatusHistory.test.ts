import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { IdleFpStatusHistory, basicFpStatusProjection } from '../../src/modules/forecourt/infrastructure/jpl/idleFpStatusHistory'

const idle = (id = '01') => ({
  FpId: id, SmId: '01', FpMainState: { value: '02H', enum: { Idle: '02H' } },
  FpSubStates: { value: 86 }, FpLockId: '00',
})
const type = 'FpStatus_resp_00H'

test('healthy idle checkpoints and identical basic non-idle bursts use distinct windows', async () => {
  let now = 0
  let writes = 0
  const h = new IdleFpStatusHistory(() => now)
  const write = async () => { writes += 1 }
  const persist = (p = idle(), station = 'a', event = type) => h.persist(station, event, p, write)
  await persist()
  now = 59_999
  await persist()
  assert.equal(writes, 1)
  await persist(idle(), 'b')
  await persist(idle('02'))
  now = 60_000
  await persist()
  assert.equal(writes, 4)
  const closed = { ...idle(), FpMainState: { value: '01H', enum: { Idle: '01H' } } }
  await persist(closed)
  now += 2_999
  await persist(closed)
  assert.equal(writes, 5)
  now += 1
  await persist(closed)
  assert.equal(writes, 6)
  await persist()
  assert.equal(writes, 7)
})

test('in-flight identical writes share completion and failed inserts can be retried', async () => {
  let writes = 0
  let reject!: (error: Error) => void
  const h = new IdleFpStatusHistory(() => 10)
  const first = () => {
    writes += 1
    return new Promise<void>((_resolve, fail) => { reject = fail })
  }
  const a = h.persist('a', type, idle(), first)
  const b = h.persist('a', type, idle(), first)
  const results = Promise.allSettled([a, b])
  await Promise.resolve()
  assert.equal(writes, 1)
  reject(new Error('insert failed'))
  assert.deepEqual((await results).map(r => r.status), ['rejected', 'rejected'])
  await h.persist('a', type, idle(), async () => { writes += 1 })
  assert.equal(writes, 2)
})

test('changed states, flags, service mode, lock and alternate or unknown fields remain observable', async () => {
  let writes = 0
  const h = new IdleFpStatusHistory(() => 10)
  const write = async () => { writes += 1 }
  await h.persist('a', type, idle(), write)
  for (const changed of [
    { ...idle(), FpMainState: { value: '09H', enum: { Idle: '02H' } } },
    { ...idle(), FpSubStates: { value: 118 } },
    { ...idle(), FpLockId: '01' },
    { ...idle(), SmId: '02' },
    { ...idle(), unexpectedDiagnostic: 'error' },
  ]) {
    const before = writes
    await h.persist('a', type, changed, write)
    await h.persist('a', type, idle(), write)
    assert.equal(writes, before + 2)
  }
  await h.persist('a', 'FpStatus_resp_03H', idle(), write)
  const before = writes
  await h.persist('a', type, idle(), write)
  assert.equal(writes, before + 1)
  const unknown = { ...idle(), unexpectedDiagnostic: 'error' }
  await h.persist('a', type, unknown, write)
  await h.persist('a', type, unknown, write)
  assert.equal(writes, before + 3)
})

test('late completion cannot restore a checkpoint after a newer state or reset', async () => {
  const h = new IdleFpStatusHistory(() => 10)
  let resolve!: () => void
  let writes = 0
  const first = h.persist('a', type, idle(), () => new Promise<void>(done => { resolve = done }))
  await Promise.resolve()
  const write = async () => { writes += 1 }
  await h.persist('a', type, { ...idle(), SmId: '02' }, write)
  resolve()
  await first
  await h.persist('a', type, idle(), write)
  assert.equal(writes, 2)
  h.reset()
  await h.persist('a', type, idle(), write)
  assert.equal(writes, 3)
})

test('basic projection uses real FpId and the matching enum label', () => {
  assert.deepEqual(basicFpStatusProjection(type, idle('04')), { fpId: 4, status: 'Idle' })
  assert.equal(basicFpStatusProjection(type, { ...idle(), FpId: '00' }), null)
  assert.equal(basicFpStatusProjection(type, { FpMainState: '02H' }), null)
  assert.equal(basicFpStatusProjection('FpStatus_resp_03H', idle()), null)
})

test('basic projection is one upsert and empty materialization is skipped without changing live processing', () => {
  const source = readFileSync('src/modules/forecourt/infrastructure/persistence.ts', 'utf8')
  const body = source.slice(source.indexOf('async function materializeForecourtEventState'))
  assert.match(body, /if \(basicStatus\)[\s\S]*await query\([\s\S]*INSERT INTO forecourt_state[\s\S]*ON CONFLICT \(station_id, fp_id\)[\s\S]*return/)
  assert.match(body, /fpId == null[\s\S]*norm\.pumpStatus\?\.fpId == null[\s\S]*norm\.priceSetStatus\?\.priceSetId == null[\s\S]*norm\.priceSet\?\.priceSetId == null[\s\S]*!norm\.transactions\?\.length[\s\S]*return[\s\S]*await withTransaction/)
  const lifecycle = readFileSync('src/modules/forecourt/infrastructure/jpl/lifecycle.ts', 'utf8')
  assert.match(lifecycle, /resetIdleFpStatusHistory\(\)/)
  assert.match(lifecycle, /void persistJplEventOnce\([\s\S]*void enqueueJplEventProcessing\(/)
})


test('both pump projection upserts match the migrated composite-key schema and bind the event reference', () => {
  const migration = readFileSync(
    'scripts/migrations/postgres/1050_runtime_operations_and_archival.sql',
    'utf8',
  )
  const table = migration.match(/CREATE TABLE IF NOT EXISTS forecourt_state \(([\s\S]*?)\n\);/)?.[1]
  assert.ok(table, 'forecourt_state schema missing')
  assert.match(table, /PRIMARY KEY \(station_id, fp_id\)/)
  assert.match(table, /last_event_id UUID REFERENCES forecourt_events\(id\)/)
  const schemaColumns = table.split('\n')
    .map(line => line.trim().match(/^([a-z_]+)\s+[A-Z]/)?.[1])
    .filter(Boolean)
  const source = readFileSync('src/modules/forecourt/infrastructure/persistence.ts', 'utf8')
  const writes = [...source.matchAll(/INSERT INTO forecourt_state\s*\(([^)]+)\)\s*VALUES\s*\((\$1,\$2,\$3,\$4,\$5,\$6,NOW\(\))\)\s*ON CONFLICT \(station_id, fp_id\)/g)]
  assert.equal(writes.length, 2, 'both basic and generic upserts must match the schema')
  for (const write of writes) {
    assert.deepEqual(write[1].split(',').map(c => c.trim()), schemaColumns)
  }
  assert.match(source, /\[stationId, basicStatus\.fpId, basicStatus\.status, id, eventType, payload\]/)
  assert.match(source, /\[stationId, fpId, status, id, eventType, payload\]/)
  assert.doesNotMatch(source, /INSERT INTO forecourt_state\s*\(id,/)
})
