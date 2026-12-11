'use strict'

// A live response from the exact newly launched Node process is required for
// CPB579 native release acceptance. This is liveness, not runtime readiness.
// Reuse the existing per-process lifecycle token; never return it to callers.
function nativeStartupProof(req, state = {}) {
  const remote = req?.socket?.remoteAddress
  const loopback = remote === '127.0.0.1' || remote === '::1' ||
    remote === '::ffff:127.0.0.1'
  if (state.enabled !== true || req?.method !== 'GET' || !loopback ||
      typeof state.token !== 'string' || !/^[a-f0-9]{64}$/.test(state.token) ||
      req.headers?.['x-vpos-lifecycle-token'] !== state.token) {
    return { statusCode: 404, body: { ok: false } }
  }
  if (state.suspending !== false) {
    return { statusCode: 503, body: { ok: false, status: 'suspending' } }
  }
  return { statusCode: 200, body: { ok: true, status: 'listening', pid: process.pid } }
}

module.exports = { nativeStartupProof }
