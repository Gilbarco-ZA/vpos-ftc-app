import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
const source = read('src/modules/forecourt/application/getForecourtConnectionStatus.ts')
const migration = read('scripts/migrations/postgres/1455_forecourt_last_seen_index.sql')

test('last-seen lookup uses the matching partial index and retains scalar null semantics', () => {
  assert.match(source, /SELECT\s*\(\s*SELECT received_at\s+FROM forecourt_events\s+WHERE station_id = \$1\s+AND source IN \('jpl_tcp', 'ftc'\)\s+AND received_at IS NOT NULL\s+ORDER BY received_at DESC NULLS LAST\s+LIMIT 1\s*\)::text AS last_seen_at/)
  assert.match(migration, /ON forecourt_events \(station_id, received_at DESC NULLS LAST\)\s+WHERE source IN \('jpl_tcp', 'ftc'\) AND received_at IS NOT NULL/)
  assert.match(source, /if \(!row\?\.last_seen_at\) return null/)
  assert.match(source, /Math\.max\(runtimeLastSeenAt \?\? 0, persistedLastSeenAt \?\? 0\)/)
  assert.match(source, /isFreshAdapterConnection\(adapterState\)/)
})

test('migration is additive, transactional-runner compatible, and bounded', () => {
  assert.match(migration, /SET LOCAL lock_timeout = '5s'/)
  assert.match(migration, /SET LOCAL statement_timeout = '60s'/)
  const sql = migration.replace(/^--.*$/gm, '')
  assert.doesNotMatch(sql, /\b(?:CONCURRENTLY|DELETE|UPDATE|DROP|ALTER|TRUNCATE)\b/i)
})
