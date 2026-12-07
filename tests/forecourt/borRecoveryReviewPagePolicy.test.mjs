import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(path,'utf8').replace(/\r\n/g,'\n')
const page = read('app/(dashboard)/transaction/recovery/page.tsx')
const client = read('app/(dashboard)/transaction/recovery/client.tsx')
const nav = read('components/layout/sidebar-navigation.ts')
const api = read('app/api/transactions/recovery/route.ts')
const release = read('app/api/transactions/recovery/release/route.ts')
const manual = read('src/modules/forecourt/application/reviewStoredBor.ts')
const list = read('src/modules/forecourt/application/listBorRecoveryReview.ts')
const worker = read('src/modules/forecourt/infrastructure/jpl/borRecovery.ts')
const repo = read('src/modules/forecourt/infrastructure/repositories/borRecoveryReviewRepo.ts')
const approval = read('src/modules/transactions/infrastructure/persistence/bor-fiscal-release.repository.ts')
const migration = read('scripts/migrations/postgres/1454_jpl_bor_manual_review.sql')

test('management navigation, page, list, recovery and release share exact role policy', () => {
  assert.match(nav,/label: 'Transaction Review'[\s\S]*?label: 'Transaction Recovery', href: '\/transaction\/recovery', roles: MANAGEMENT/)
  assert.match(page,/requireAuth\(\['administrator', 'manager'\]\)/)
  assert.equal((api.match(/roles: \['administrator', 'manager'\]/g)||[]).length,2)
  assert.match(release,/roles: \['administrator', 'manager'\]/)
  assert.doesNotMatch(api,/\/infrastructure\//)
  for (const source of [api,release]) assert.doesNotMatch(source,/csrf:\s*false/)
  assert.match(manual,/stationId: user\.stationId, actorId: user\.id/)
  assert.match(list,/listStationBorRecoveryReview\(user\.stationId,options\)/)
})

test('manual action re-reads locked stored source and shares ordinary reconciliation; no direct fiscal or controller calls', () => {
  const body=worker.slice(worker.indexOf('export async function reviewStoredBorRecord'))
  assert.match(body,/WHERE station_id=\$1 AND bor_seq_no=\$2 AND source_hash=\$3[\s\S]*?FOR UPDATE/)
  assert.match(body,/parseBorFuelXml\(raw\.rows\[0\]\.bor_data/)
  assert.match(body,/importEnabled: action === 'recover'/)
  assert.match(body,/selectManualBorDetails\(sales,outcomes,input\)/)
  assert.match(body,/reconcileSale\(client, stationId, sale, mappings, station\.timezone, policy\)/)
  assert.match(body,/saveEvidence\(client, stationId, key, sale, result\)/)
  assert.match(body,/INSERT INTO forecourt_jpl_bor_manual_reviews/)
  assert.match(body,/resolveManualBorProcessingStatus/)
  assert.doesNotMatch(body,/submitInvoiceToProxy|runFiscalization\(|client\.request|DELETE FROM/)
  assert.match(migration,/FOREIGN KEY \(station_id, bor_seq_no, source_hash\)/)
})

test('register is bounded and station scoped; raw XML is not exposed', () => {
  assert.match(repo,/WHERE e\.station_id=\$1/)
  assert.match(repo,/t\.station_id=e\.station_id/)
  assert.match(repo,/m\.station_id=\$1/)
  assert.match(repo,/b\.station_id=\$1/)
  assert.match(repo,/const pageSize = 50/)
  assert.match(repo,/LIMIT 20/)
  assert.doesNotMatch(repo,/\bbor_data\b/)
})

test('UI separates inspection, held recovery and reviewed fiscal release and handles structured errors', () => {
  assert.match(client,/RECOVER_BOR_ON_HOLD/)
  assert.match(client,/INSPECT_STORED_BOR/)
  assert.match(client,/RELEASE_BOR_TO_COUNTRY_FISCALIZATION/)
  assert.match(client,/row\.state==='held' && row\.transaction_id/)
  assert.match(client,/error27Corroborated:checks\.error27/)
  assert.match(approval,/input\.error27Corroborated !== true/)
  assert.match(client,/['"]x-csrf-token['"]/)
  assert.match(client,/typeof error\?\.message === 'string'/)
  assert.doesNotMatch(client,/new Date\([^)]*\)\.toLocaleString/)
  assert.match(client,/actionInFlight\.current/)
})

test('manual review SQL preparation probe is read-only and uses contiguous parameters', () => {
  const probe=read('scripts/diagnostics/jpl-bor-manual-review-prepare.sql')
  assert.match(probe,/BEGIN READ ONLY;/)
  assert.doesNotMatch(probe,/^\s*EXECUTE\b/m)
  const statements=[...probe.matchAll(/^PREPARE \w+ AS\n([\s\S]*?);\nDEALLOCATE \w+;/gm)]
  assert.equal(statements.length,9)
  for (const statement of statements) {
    const indices=[...new Set([...statement[1].matchAll(/\$(\d+)/g)].map(match=>Number(match[1])))].sort((a,b)=>a-b)
    assert.deepEqual(indices,indices.map((_,i)=>i+1))
  }
})
