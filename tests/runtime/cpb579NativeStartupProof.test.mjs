import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { nativeStartupProof } = require('../../src/platform/runtime/native-startup-proof.cjs')
const token = 'a'.repeat(64)
const oldToken = 'b'.repeat(64)
const state = { enabled: true, token, suspending: false }

function request(overrides = {}) {
  return {
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-vpos-lifecycle-token': token },
    ...overrides,
  }
}

const hidden = { statusCode: 404, body: { ok: false } }
const live = { statusCode: 200, body: { ok: true, status: 'listening', pid: process.pid } }

test('native startup proof is opt-in and accepts only the current token', () => {
  assert.deepEqual(nativeStartupProof(request(), state), live)
  assert.deepEqual(nativeStartupProof(request(), { ...state, enabled: false }), hidden)
  assert.deepEqual(nativeStartupProof(request(), { ...state, enabled: '1' }), hidden)
  assert.deepEqual(nativeStartupProof(request()), hidden)
  assert.deepEqual(nativeStartupProof(request({ headers: {} }), state), hidden)
  assert.deepEqual(nativeStartupProof(request({ headers: { 'x-vpos-lifecycle-token': oldToken } }), state), hidden)
  assert.deepEqual(nativeStartupProof(request({ headers: { 'x-vpos-lifecycle-token': [token, token] } }), state), hidden)
  for (const invalid of [null, '', 'a'.repeat(63), 'A'.repeat(64), token + '\n']) {
    assert.deepEqual(nativeStartupProof(request({ headers: { 'x-vpos-lifecycle-token': invalid } }), { ...state, token: invalid }), hidden)
  }
})

test('native startup proof trusts the actual socket, not forwarding headers', () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.deepEqual(nativeStartupProof(request({ socket: { remoteAddress } }), state), live)
  }
  for (const remoteAddress of [undefined, '192.168.1.5', '::ffff:192.168.1.5']) {
    assert.deepEqual(nativeStartupProof(request({
      socket: { remoteAddress },
      headers: { 'x-vpos-lifecycle-token': token, 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1' },
    }), state), hidden)
  }
  assert.deepEqual(nativeStartupProof(request({ socket: undefined }), state), hidden)
})

test('native startup proof rejects non-GET and cannot acknowledge during suspension', () => {
  for (const method of ['POST', 'HEAD', 'OPTIONS', undefined]) {
    assert.deepEqual(nativeStartupProof(request({ method }), state), hidden)
  }
  for (const suspending of [true, undefined]) {
    assert.deepEqual(nativeStartupProof(request(), { ...state, suspending }), {
      statusCode: 503, body: { ok: false, status: 'suspending' },
    })
  }
  assert.deepEqual(nativeStartupProof(request({ headers: {} }), { ...state, suspending: true }), hidden)
})

test('loopback HTTP proof returns the actual responding Node PID and never the token', async () => {
  const server = createServer((req, res) => {
    const proof = nativeStartupProof(req, state)
    res.writeHead(proof.statusCode, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(proof.body))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/_vpos/internal/native-startup-proof'
    const response = await fetch(url, { headers: { 'x-vpos-lifecycle-token': token } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.json()
    assert.deepEqual(body, live.body)
    assert.ok(!JSON.stringify(body).includes(token))
    const stale = await fetch(url, { headers: { 'x-vpos-lifecycle-token': oldToken } })
    assert.equal(stale.status, 404)
    assert.deepEqual(await stale.json(), hidden.body)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('server wires proof only to an explicit managed CPB579 startup and preserves public liveness', () => {
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')
  assert.match(server, /require\('\.\/src\/platform\/runtime\/native-startup-proof\.cjs'\)/)
  assert.match(server, /const nativeStartupProofEnabled =\s*process\.env\.VPOS_MANAGED_BY_START_SH === '1' &&\s*process\.env\.VPOS_CPB579_NATIVE_STARTUP === '1'/)
  assert.match(server, /pathname === '\/_vpos\/internal\/native-startup-proof'/)
  assert.match(server, /nativeStartupProof\(req, \{\s*enabled: nativeStartupProofEnabled,\s*token: lifecycleToken,\s*suspending,?\s*\}\)/)
  assert.match(server, /return sendJson\(res, proof\.statusCode, proof\.body\)/)
  assert.match(server, /res\.setHeader\('cache-control', 'no-store'\)/)
  assert.match(server, /pathname === '\/api\/livez'\)\s*return sendJson\(res, 200, \{ ok: true, success: true, status: 'running' \}\)/)
})
