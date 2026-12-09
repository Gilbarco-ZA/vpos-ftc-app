import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(
  new URL('../../src/modules/products/infrastructure/persistence/fuel-price.repository.ts', import.meta.url),
  'utf8',
)

function fixture(rowCount) {
  const calls = []
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const exports = {}
  runInNewContext(outputText, {
    exports,
    require(id) {
      if (id === '@/src/platform/db/postgres') {
        return {
          async query(sql, params) {
            calls.push({ sql, params: Array.from(params) })
            return { rowCount }
          },
        }
      }
      if (id === './product.mapper') return {}
      throw new Error('Unexpected dependency: ' + id)
    },
  })
  return { calls, finish: exports.finishFuelPriceSyncRepo }
}

const identity = {
  stationId: 'station-a',
  productRecordId: 'product-a',
  revision: '2026-12-09 11:43:11.123456+02',
}

test('fuel price sync status binds one explicit varchar type in both SQL contexts', async () => {
  for (const status of ['synced', 'failed']) {
    const f = fixture(1)
    assert.equal(await f.finish({ ...identity, status }), true)
    assert.equal(f.calls.length, 1)
    const [{ sql, params }] = f.calls
    // PostgreSQL 16 rejects the original untyped $4: text versus varchar.
    assert.match(sql, /last_sync_status = \$4::varchar\b/)
    assert.match(sql, /CASE WHEN \$4::varchar = 'synced' THEN NULL/)
    assert.match(sql, /WHERE station_id = \$1 AND id = \$2 AND updated_at = \$3::timestamptz/)
    assert.deepEqual(params, [
      identity.stationId, identity.productRecordId, identity.revision, status,
    ])
    assert.doesNotMatch(sql, /(?:unit_price|ext_unit_price)\s*=/)
  }
})

test('late sync completion still reports a stale or missing product revision', async () => {
  const f = fixture(0)
  assert.equal(await f.finish({ ...identity, status: 'synced' }), false)
  assert.equal(f.calls.length, 1)
})
