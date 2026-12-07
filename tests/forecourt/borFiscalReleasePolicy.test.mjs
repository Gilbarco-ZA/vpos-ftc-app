import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
const release = read('src/modules/transactions/infrastructure/persistence/bor-fiscal-release.repository.ts')
const command = read('src/modules/transactions/application/commands/release-reviewed-bor-transaction.ts')
const route = read('app/api/admin/forecourt/transactions/recovery/release/route.ts')
const recovery = read('src/modules/forecourt/infrastructure/jpl/borRecovery.ts')
const owner = read('src/modules/forecourt/infrastructure/repositories/forecourtPayloadLifecycleRepo.ts')
const lifecycle = read('src/modules/forecourt/infrastructure/jpl/lifecycle.ts')
const replay = read('src/modules/forecourt/infrastructure/jpl/replay.ts')
const buffer = read('src/modules/forecourt/infrastructure/jpl/transactionBufferStatus.ts')
const migration = read('scripts/migrations/postgres/1453_jpl_bor_fiscal_release.sql')

test('recovered sale release is administrator-scoped and explicitly reviewed', () => {
  assert.match(route, /roles: \['administrator'\]/)
  for (const field of ['noPriorFiscalizationVerified','financialEvidenceVerified','historicalMappingAndTaxVerified','customerAndInventoryReviewed']) {
    assert.match(command, new RegExp('input\\.' + field + ' !== true'))
  }
  assert.match(command, /stationId: user\.stationId, actorId: user\.id/)
  assert.match(release, /FOR UPDATE OF t/)
  assert.match(release, /if \(prior\) return \{ transactionId, alreadyReleased: true/)
  assert.match(migration, /transaction_id UUID PRIMARY KEY/)
})

test('held recovery uses existing country workers, not a separate fiscal submission', () => {
  assert.match(release, /return await withTransaction/)
  assert.match(release, /ensureTransactionFuelLineInTransaction/)
  for (const table of ['fiscalization_events','transaction_queue','receipts','print_jobs']) {
    assert.match(release, new RegExp('EXISTS \\(SELECT 1 FROM ' + table))
  }
  const audit = release.indexOf('INSERT INTO forecourt_jpl_bor_fiscal_releases')
  const promote = release.indexOf("SET bor_recovery_hold=FALSE, status='PENDING'")
  assert.ok(audit >= 0 && promote > audit)
  assert.match(release, /WHERE station_id=\$1 AND id=\$2 AND status='RECOVERY_REVIEW' AND bor_recovery_hold IS TRUE/)
  assert.doesNotMatch(release, /submitInvoiceToProxy|runFiscalization\(|INSERT INTO transaction_queue|syncDeductionForTransaction/)
  assert.match(read('src/modules/transactions/infrastructure/persistence/transaction.sql.ts'), /status IN \('OPEN','ALLOCATED','PENDING'\)/)
})

test('error 27 is eligible only for separately reviewed held reconstruction', () => {
  assert.match(recovery, /VPOS_JPL_BOR_RECOVERY_ERROR27_HOLD === '1'/)
  assert.match(recovery, /if \(error === 'fuelling data used error'\)[\s\S]*?if \(!policy\.error27HoldEnabled\)[\s\S]*?outcome: 'review'/)
  assert.match(recovery, /'RECOVERY_REVIEW'[\s\S]*?TRUE\)/)
  assert.match(recovery, /if \(!policy\.importEnabled/)
})

test('wire reset, reused raw ownership and malformed buffer fail closed', () => {
  assert.match(lifecycle, /if \(reqName === 'reset_Fp_req'\) \{[\s\S]*?throw new Error/)
  assert.ok(lifecycle.indexOf("if (reqName === 'reset_Fp_req')") < lifecycle.indexOf('originalRequest(requestEnvelope'))
  assert.match(owner, /doms_transaction_identity = \$6/)
  assert.match(owner, /AND \$6::text = 'finish:'/)
  assert.match(owner, /raw#>>'\{TransPars,FinishDate\}'/)
  assert.match(owner, /raw#>>'\{TransPars,FinishTime\}'/)
  assert.match(replay, /transactionId: capturedTransactionId/)
  assert.match(buffer, /if \(!Array\.isArray\(entries\)\) throw/)
  assert.match(buffer, /response\?\.name !== names\.response/)
})

test('late pump session cannot mutate a recovered historical owner', () => {
  const handler = read('src/modules/pumps/infrastructure/transactionHandler.ts')
  assert.match(handler, /existingJpl\.rows\.length > 1 \|\| existingJpl\.rows\.some\(row => row\.historical_bor\)/)
  assert.match(release, /Possible matching non-JPL transaction requires reconciliation before release/)
})
