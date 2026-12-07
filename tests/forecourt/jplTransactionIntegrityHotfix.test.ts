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

// Source-policy assertions must behave identically in Windows and Linux checkouts.
const source = readFileSync('src/modules/forecourt/infrastructure/jpl/lifecycle.ts', 'utf8').replace(/\r\n/g, '\n')

test('special record drains stop after persistence or clear-attempt failure', () => {
  for (const [name, persistMethod, attemptMethod, persistenceWarning, attemptWarning] of [
    ['drainFcServiceMessages', 'upsertServiceMessage', 'markServiceMessageClearAttempt',
      'service log persistence failed', 'service log clear-attempt persistence failed'],
    ['drainBackOfficeRecords', 'upsertBackOfficeRecord', 'markBackOfficeRecordClearAttempt',
      'back office record persistence failed', 'back office clear-attempt persistence failed'],
  ]) {
    const start = source.indexOf('const ' + name + ' =')
    assert.ok(start >= 0, name + ' must exist')
    const clear = source.indexOf('await clearCollectedSpecialRecord(client,', start)
    assert.ok(clear > start)
    const beforeClear = source.slice(start, clear)
    // Each durable write must have its own terminating catch, not a break in
    // an unrelated later branch. Scope the assertion to the collector.
    for (const [method, warning] of [[persistMethod, persistenceWarning], [attemptMethod, attemptWarning]]) {
      const write = beforeClear.indexOf('await forecourtJplSpecialRecordsRepo.' + method + '(')
      assert.ok(write >= 0, method + ' must run before clear')
      const catchStart = beforeClear.indexOf('} catch (error) {', write)
      assert.ok(catchStart > write)
      const catchBody = beforeClear.slice(catchStart)
      const pattern = new RegExp(
        "^\\} catch \\(error\\) \\{\\s*logger\\.warn\\('\\[jplTcp\\] " +
        warning + "', \\{[^}]*\\}\\)\\s*break\\s*\\}",
      )
      assert.match(catchBody, pattern, method + ' must fail closed')
    }
    assert.ok(beforeClear.indexOf('await forecourtJplSpecialRecordsRepo.' + persistMethod + '(') <
      beforeClear.indexOf('await forecourtJplSpecialRecordsRepo.' + attemptMethod + '('))
    assert.match(beforeClear, /if \(!isCurrentSession\(client\)\) break\s*try \{\s*(?:const clearResponse =\s*)?$/)
  }
})

test('bootstrap checks physical session before publishing online', () => {
  const start = source.indexOf('const startJplTcpAdapterInternal = async () =>')
  assert.ok(start >= 0)
  const bootstrap = source.slice(start)
  const guard = /if \(disconnected \|\| !client\.isConnected\(\) \|\| globalThis\.__jplTcpShuttingDown\) \{\s*onConnectionLost\('bootstrap_session_invalid'\)\s*return\s*\}\s*clearReconnectTimer\(\)/.exec(bootstrap)
  assert.ok(guard, 'Invalid bootstrap session must return before clearing reconnect timer')
  const online = bootstrap.indexOf('st.connected = true')
  const publish = bootstrap.indexOf('globalThis.__jplTcpClient = client', online)
  assert.ok(online > guard.index)
  assert.ok(publish > online)
})

test('gate cancels a job dequeued but not yet dispatched', async () => {
  const gate = createJplSolicitedRequestGate({ client: {} })
  let ran = false
  const request = gate.run(async () => { ran = true })
  gate.cancel(new Error('session ended'))
  await assert.rejects(request, /session ended/)
  assert.equal(ran, false)
})
