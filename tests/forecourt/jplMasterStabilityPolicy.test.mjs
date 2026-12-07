import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const lifecycle = readFileSync(
  'src/modules/forecourt/infrastructure/jpl/lifecycle.ts',
  'utf8',
)
const globals = readFileSync(
  'src/modules/forecourt/infrastructure/jpl/globals.ts',
  'utf8',
)
const packageJson = JSON.parse(readFileSync('package.json', 'utf8'))
const packageLock = JSON.parse(readFileSync('package-lock.json', 'utf8'))

const functionBody = (name) => {
  const start = lifecycle.indexOf(`const ${name} =`)
  assert.notEqual(start, -1, `${name} must exist`)
  const next = lifecycle.indexOf('\nconst ', start + 1)
  return lifecycle.slice(start, next === -1 ? lifecycle.length : next)
}

test('master keeps controller-wide FpStatus polling and conservative fallback cadence', () => {
  const poll = functionBody('pollJplLiveState')
  const fallback = functionBody('startJplFallbackPolling')

  assert.match(poll, /name: 'FpStatus_req'[\s\S]*?data: \{ FpId: '00' \}/)
  assert.match(poll, /lastStatusAt[\s\S]*?staleAfterMs[\s\S]*?continue/)
  assert.match(fallback, /VPOS_JPL_FALLBACK_POLL_MS/)
  assert.match(fallback, /60_000/)
  assert.match(poll, /VPOS_JPL_FALLBACK_BUFFER_BATCH/)
  assert.match(poll, /VPOS_JPL_BUFFER_STALE_MS/)
  assert.doesNotMatch(fallback, /initial fallback poll failed/)
  assert.doesNotMatch(lifecycle, /routePolledEnvelope/)
  assert.match(
    poll,
    /vendor client emits every matched response through `message` before[\s\S]*?must not route the returned response a second time/,
  )
})

test('reconnect closes physical JPL client before lease release and replacement', () => {
  const detach = functionBody('detachClient')
  const disconnected = functionBody('markDisconnected')

  assert.match(detach, /const detachClient = async/)
  assert.match(detach, /await \(activeClient as any\)\?\.disconnect\?\.\(\)/)
  assert.match(
    disconnected,
    /await detachClient\(client\)[\s\S]*?await releaseLease\(\)[\s\S]*?scheduleReconnect/,
  )
  assert.match(globals, /__jplTcpTeardownPromise/)
  assert.match(lifecycle, /if \(teardown\) await teardown/)
})

test('POS heartbeat is independent and shutdown closes current socket before lease release', () => {
  const monitors = functionBody('clearConnectionMonitors')
  const fallback = functionBody('startJplFallbackPolling')
  const handlers = functionBody('attachProcessHandlers')
  const shutdown = functionBody('shutdownJplTcpAdapter')

  assert.doesNotMatch(monitors, /__jplPosSessionHeartbeatTimer/)
  assert.doesNotMatch(fallback, /__jplPosSessionHeartbeatTimer/)
  assert.match(lifecycle, /const clearPosSessionHeartbeat =/)
  assert.match(handlers, /shutdownJplTcpAdapter\(\)\.catch/)
  assert.match(
    shutdown,
    /await detachClient\(globalThis\.__jplTcpClient\)[\s\S]*?await releaseJplPosSessionLease\(lease\)/,
  )
  assert.match(globals, /__jplTcpShutdownPromise/)
  assert.match(globals, /__jplPosSessionLease/)
})

const vendorPackage = '@gilbarcoafs/doms-pos-jpl'
const parseStableV1 = (value) => {
  const match = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(value ?? ''))
  assert.ok(match, 'Expected a stable JPL 1.x version, got ' + value)
  const minor = Number(match[1])
  const patch = Number(match[2])
  assert.ok(Number.isSafeInteger(minor) && Number.isSafeInteger(patch))
  return [minor, patch]
}
const atLeast = (actual, minimum) =>
  actual[0] > minimum[0] || (actual[0] === minimum[0] && actual[1] >= minimum[1])

const assertCompatibleVendorVersion = (declared, lockedRange, lockedVersion) => {
  assert.ok(typeof declared === 'string' && declared.startsWith('^'), 'Expected a compatible JPL caret range')
  const minimum = parseStableV1(declared.slice(1))
  assert.ok(atLeast(minimum, [1, 16]), 'JPL dependency must not permit releases below 1.1.16')
  assert.equal(lockedRange, declared, 'JPL package.json and package-lock.json ranges must agree')
  assert.ok(atLeast(parseStableV1(lockedVersion), minimum), 'Locked JPL version must satisfy the declared range')
}

test('vendor JPL version includes the uncorrelated-response compatibility fix', () => {
  assertCompatibleVendorVersion(
    packageJson.dependencies[vendorPackage],
    packageLock.packages?.['']?.dependencies?.[vendorPackage],
    packageLock.packages?.['node_modules/' + vendorPackage]?.version,
  )
})

test('vendor JPL version policy permits compatible patch upgrades but rejects stale locks or downgrades', () => {
  assertCompatibleVendorVersion('^1.1.16', '^1.1.16', '1.1.16')
  assertCompatibleVendorVersion('^1.1.17', '^1.1.17', '1.1.17')
  assertCompatibleVendorVersion('^1.1.16', '^1.1.16', '1.1.17')
  assert.throws(() => assertCompatibleVendorVersion('^1.1.15', '^1.1.15', '1.1.17'))
  assert.throws(() => assertCompatibleVendorVersion('^1.1.17', '^1.1.16', '1.1.17'))
  assert.throws(() => assertCompatibleVendorVersion('^1.1.17', '^1.1.17', '1.1.16'))
  assert.throws(() => assertCompatibleVendorVersion('^1.1.17', '^1.1.17', '2.0.0'))
  assert.throws(() => assertCompatibleVendorVersion('^1.1.17', '^1.1.17', '1.1.17-beta.1'))
})
