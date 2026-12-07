import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { formatCustomerLastSeen } from '../../components/customers/customer-display'

test('customer last seen is stable station-local text for Date and ISO timestamp values', () => {
  const timestamp = '2026-12-06T22:30:00.000Z'
  for (const value of [new Date(timestamp), timestamp]) {
    assert.equal(formatCustomerLastSeen(value, 'Africa/Johannesburg'), '07-12-2026 00:30:00')
    assert.equal(formatCustomerLastSeen(value, 'Africa/Nairobi'), '07-12-2026 01:30:00')
    assert.equal(formatCustomerLastSeen(value, 'UTC'), '06-12-2026 22:30:00')
  }
})

test('customer last seen handles null and malformed timestamps without rendering objects', () => {
  for (const value of [null, undefined, '', '   ', 'invalid', new Date(NaN), {}]) {
    assert.equal(formatCustomerLastSeen(value, 'UTC'), '-')
  }
})

test('manager customer table formats last seen using the authenticated station timezone', () => {
  const source = readFileSync('components/customers/CustomersRolePage.tsx', 'utf8')
  const manager = source.slice(source.indexOf('const ManagerCustomersView'), source.indexOf('const AdminCustomersView'))
  assert.match(manager, /resolveStationTimezone\(user\.stationId\)/)
  assert.match(manager, /formatCustomerLastSeen\(row\.last_seen_at \?\? row\.lastSeenAt, timezone\)/)
  assert.match(manager, /requireAuth\(\['manager'\]\)/)
})
