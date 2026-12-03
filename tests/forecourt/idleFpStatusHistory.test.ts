import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { IdleFpStatusHistory } from '../../src/modules/forecourt/infrastructure/jpl/idleFpStatusHistory'

const idle = (id = '01') => ({
  FpId: id, SmId: '01', FpMainState: { value: '02H' },
  FpSubStates: { value: 86 }, FpLockId: '00',
})
const type = 'FpStatus_resp_00H'

test('only a committed identical healthy idle snapshot is suppressed for 60 seconds', () => {
  let now = 0
  const h = new IdleFpStatusHistory(() => now)
  const first = h.prepare('a', type, idle())
  assert.ok(first)
  first()
  now = 59_999
  assert.equal(h.prepare('a', type, idle()), null)
  assert.ok(h.prepare('b', type, idle()))
  assert.ok(h.prepare('a', type, idle('02')))
  now = 60_000
  assert.ok(h.prepare('a', type, idle()))
})

test('state transitions, flags, other variants and failures never hide the next idle snapshot', () => {
  const h = new IdleFpStatusHistory(() => 10)
  h.prepare('a', type, idle())!()
  for (const changed of [
    { ...idle(), FpMainState: { value: '09H' } },
    { ...idle(), FpSubStates: { value: 118 } },
    { ...idle(), FpLockId: '01' },
    { ...idle(), unexpectedDiagnostic: 'error' },
    { ...idle(), FpSubStates: { value: 82 } },
  ]) {
    assert.ok(h.prepare('a', type, changed))
    assert.ok(h.prepare('a', type, idle())) // failed or uncommitted insert
    h.prepare('a', type, idle())!()
    assert.equal(h.prepare('a', type, idle()), null)
  }
  assert.ok(h.prepare('a', 'FpStatus_resp_03H', idle()))
  h.prepare('a', type, idle())!()
  const changed = { ...idle(), SmId: '02' }
  assert.ok(h.prepare('a', type, changed))
  h.prepare('a', type, changed)!()
  h.reset()
  assert.ok(h.prepare('a', type, changed))
})

test('late completion cannot restore a checkpoint invalidated by a newer state or reset', () => {
  const h = new IdleFpStatusHistory(() => 10)
  const pending = h.prepare('a', type, idle())!
  h.prepare('a', type, { ...idle(), FpMainState: { value: '04H' } })
  pending()
  const next = h.prepare('a', type, idle())
  assert.ok(next)
  h.reset()
  next()
  assert.ok(h.prepare('a', type, idle()))
})

test('empty materialization guard precedes transaction and JPL history is independent of live processing', () => {
  const source = readFileSync('src/modules/forecourt/infrastructure/persistence.ts', 'utf8')
  const body = source.slice(source.indexOf('async function materializeForecourtEventState'))
  assert.match(body, /fpId == null[\s\S]*norm\.pumpStatus\?\.fpId == null[\s\S]*norm\.priceSetStatus\?\.priceSetId == null[\s\S]*norm\.priceSet\?\.priceSetId == null[\s\S]*!norm\.transactions\?\.length[\s\S]*return[\s\S]*await withTransaction/)
  const lifecycle = readFileSync('src/modules/forecourt/infrastructure/jpl/lifecycle.ts', 'utf8')
  assert.match(lifecycle, /resetIdleFpStatusHistory\(\)/)
  assert.match(lifecycle, /void persistJplEventOnce\([\s\S]*void enqueueJplEventProcessing\(/)
})
