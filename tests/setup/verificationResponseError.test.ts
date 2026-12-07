import assert from 'node:assert/strict'
import test from 'node:test'

import { verificationResponseError } from '../../components/setup/verification-response-error'

test('verification errors preserve context, HTTP status and structured API message', () => {
  const context = 'Failed to verify FTC mappings'
  assert.equal(
    verificationResponseError({ ok: false, status: 403 }, {
      error: { code: 'FORBIDDEN', message: 'Forbidden', details: { secret: 'hidden' } },
    }, context),
    'Failed to verify FTC mappings (HTTP 403): Forbidden',
  )
  assert.equal(
    verificationResponseError({ ok: false, status: 503 }, { error: 'Unavailable' }, context),
    'Failed to verify FTC mappings (HTTP 503): Unavailable',
  )
  assert.equal(
    verificationResponseError({ ok: false, status: 500 }, { error: {} }, context),
    'Failed to verify FTC mappings (HTTP 500)',
  )
  assert.equal(
    verificationResponseError({ ok: false, status: 502 }, null, context),
    'Failed to verify FTC mappings (HTTP 502)',
  )
  assert.equal(
    verificationResponseError({ ok: true, status: 200 }, { ok: false, error: { message: 'Failed' } }, context),
    'Failed to verify FTC mappings: Failed',
  )
  assert.equal(
    verificationResponseError({ ok: true, status: 200 }, { ok: true, data: {} }, context),
    null,
  )
})
