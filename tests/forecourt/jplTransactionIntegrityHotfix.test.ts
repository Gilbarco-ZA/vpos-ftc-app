import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createJplSolicitedRequestGate } from '../../src/modules/forecourt/infrastructure/jpl/requestGate'

test('disconnect rejects queued and subsequent solicited requests', async () => {
  const gate = createJplSolicitedRequestGate({ client: {} })
  let release!: () => void
  const active = gate.run(() => new Promise<void>((resolve) => { release = resolve }))
  let ran = false
  const queued = gate.run(async () => { ran = true })
  await Promise.resolve()
  gate.cancel(new Error('session ended'))
  await assert.rejects(queued, /session ended/)
  await assert.rejects(gate.run(async () => { ran = true }), /session ended/)
  release()
  await active
  assert.equal(ran, false)
})

const source = readFileSync('src/modules/forecourt/infrastructure/jpl/lifecycle.ts', 'utf8')
test('special record drains stop after persistence or clear-attempt failure', () => {
  for (const family of ['service log', 'back office record']) {
    assert.match(source, new RegExp(family + ' persistence failed[^]*?\\n        break\\n'))
  }
  assert.match(source, /back office clear-attempt persistence failed[^]*?\n        break\n/)
})
test('bootstrap checks physical session before publishing online', () => {
  assert.match(source, /if \(disconnected \|\| !client\.isConnected\(\) \|\| globalThis\.__jplTcpShuttingDown\) \{\n    onConnectionLost\('bootstrap_session_invalid'\)\n    return\n  \}\n  clearReconnectTimer\(\)/)
})

test('gate cancels a job dequeued but not yet dispatched', async () => {
  const gate = createJplSolicitedRequestGate({ client: {} })
  let ran = false
  const request = gate.run(async () => { ran = true })
  gate.cancel(new Error('session ended'))
  await assert.rejects(request, /session ended/)
  assert.equal(ran, false)
})
