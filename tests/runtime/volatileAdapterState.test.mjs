import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { AdapterSnapshotFile, isFreshAdapterConnection } = require('../../src/shared/forecourt/volatileAdapterState.cjs')
const skip = process.platform !== 'linux' || !fs.existsSync('/dev/shm') ||
  fs.statfsSync('/dev/shm').type !== 0x01021994
const fixture = fn => {
  const root = fs.mkdtempSync('/dev/shm/vpos-adapter-')
  try { fn(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
test('bounded atomic snapshot is visible to another reader and rejects stale or wrong generation', { skip }, () => fixture(root => {
  const writer = new AdapterSnapshotFile(root)
  writer.initialize('station-a')
  const now = Date.now()
  const state = { connected: true, loggedOn: true, reconnectAttempts: 0, lastMessageAt: now }
  assert.equal(writer.publish('station-a', state, 'one'), true)
  assert.equal(writer.publish('station-a', state, 'one'), false)
  assert.equal(writer.publish('station-b', state, 'one'), false)
  const reader = new AdapterSnapshotFile(root)
  assert.deepEqual(reader.read('station-a'), state)
  assert.equal(reader.read('station-b'), null)
  assert.equal(reader.read('station-a', now + 31_000).connected, false)
  assert.equal(reader.read('station-a', now + 61_000), null)
  assert.equal(reader.read('station-a', now - 1000), null)
  assert.equal(fs.statSync(writer.file).mode & 0o777, 0o600)
  assert.equal(fs.existsSync(writer.stage), false)
  const record = JSON.parse(fs.readFileSync(writer.file, 'utf8'))
  record.owner.startTicks = '0'
  fs.writeFileSync(writer.file, JSON.stringify(record))
  assert.equal(reader.read('station-a'), null)
}))
test('restart clears exact old staging files and retains unknown entries', { skip }, () => fixture(root => {
  const writer = new AdapterSnapshotFile(root)
  fs.writeFileSync(writer.stage, 'partial', { mode: 0o600 })
  fs.writeFileSync(path.join(root, 'unknown'), 'keep')
  writer.initialize('station-a')
  assert.equal(fs.existsSync(writer.stage), false)
  assert.equal(fs.readFileSync(path.join(root, 'unknown'), 'utf8'), 'keep')
  assert.throws(() => writer.publish('station-a', { data: 'x'.repeat(65536) }, 'big'), /size bound/)
  assert.equal(fs.existsSync(writer.stage), false)
}))
test('unsafe file links are rejected without touching target', { skip }, () => fixture(root => {
  const writer = new AdapterSnapshotFile(root)
  const outside = path.join(root, 'unknown')
  fs.writeFileSync(outside, 'keep', { mode: 0o600 })
  fs.symlinkSync(outside, writer.stage)
  assert.throws(() => writer.initialize('station-a'), /unsafe/)
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
  fs.unlinkSync(writer.stage)
  fs.linkSync(outside, writer.file)
  assert.throws(() => writer.initialize('station-a'), /unsafe/)
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
}))
test('connection freshness does not use historical event timestamps', () => {
  assert.equal(isFreshAdapterConnection({ connected: true, lastMessageAt: 1 }, 30_001), true)
  assert.equal(isFreshAdapterConnection({ connected: true, lastMessageAt: 1 }, 30_002), false)
  assert.equal(isFreshAdapterConnection({ connected: true, lastMessageAt: 2 }, 1), false)
  assert.equal(isFreshAdapterConnection({ connected: false, lastMessageAt: 1 }, 1), false)
})
