import { randomUUID } from 'node:crypto'
import { conflictError } from '@/src/platform/web/api/api-error'
import type { ValidatedBorManualReview } from '@/src/modules/forecourt/domain/borRecoveryReview'
import { queryAll, queryOne, txQuery, withTransaction } from '@/src/platform/db/postgres'
import type { PoolClient } from 'pg'
import { logger } from '@/src/shared/utils/logger'
import { shortenUUID } from '@/src/shared/utils/shortenUUID'
import { isValidIanaTimezone } from '@/src/shared/time/timezoneCore'
import { getJplPumpMappings } from './pumpMappings'
import type { PumpMapping } from './types'
import { borFinishIdentity, parseBorFuelXml, type BorFuelSale } from './borXmlParser'
import { buildForecourtTransactionCorrelationLockKey } from '@/src/modules/transactions/infrastructure/forecourtTransactionCorrelation'

type Mode = 'supervised' | 'unsupervised'
type InboxKey = { bor_seq_no: string; source_hash: string }
type InboxRow = InboxKey & { bor_data: string | null }
type Outcome = {
  outcome: 'matched' | 'recovered' | 'review' | 'conflict' | 'mapping_required'
  transactionId?: string
  reason?: string
}
type Policy = {
  importEnabled: boolean
  error27HoldEnabled: boolean
  systemNumber: string
  controllerStationId: string
  supervised: Set<number>
  unsupervised: Set<number>
}

const parseModes = (value: string | undefined) => new Set(
  String(value ?? '').split(',').map((part) => part.trim())
    .filter((part) => /^\d{1,2}$/.test(part)).map(Number),
)
const readPolicy = (): Policy => ({
  importEnabled: process.env.VPOS_JPL_BOR_RECOVERY_IMPORT === '1',
  error27HoldEnabled: process.env.VPOS_JPL_BOR_RECOVERY_ERROR27_HOLD === '1',
  systemNumber: String(process.env.VPOS_JPL_BOR_RECOVERY_SYSTEM_NUMBER ?? '').trim(),
  controllerStationId: String(process.env.VPOS_JPL_BOR_RECOVERY_CONTROLLER_STATION_ID ?? '').trim(),
  supervised: parseModes(process.env.VPOS_JPL_BOR_RECOVERY_SUPERVISED_SM_IDS),
  unsupervised: parseModes(process.env.VPOS_JPL_BOR_RECOVERY_UNSUPERVISED_SM_IDS),
})

export function getBorRecoveryReviewConfiguration() {
  const policy = readPolicy()
  return {
    configurationReady: Boolean(policy.systemNumber && policy.controllerStationId &&
      (policy.supervised.size || policy.unsupervised.size) &&
      ![...policy.supervised].some(mode => policy.unsupervised.has(mode))),
    automaticImportEnabled: policy.importEnabled,
  }
}

function resolveMode(sale: BorFuelSale, policy: Policy): Mode | null {
  const sup = policy.supervised.has(sale.serviceMode)
  const unsup = policy.unsupervised.has(sale.serviceMode)
  return sup === unsup ? null : sup ? 'supervised' : 'unsupervised'
}

async function reconcileSale(
  client: PoolClient, stationId: string, sale: BorFuelSale,
  mappings: Map<number, PumpMapping>, timezone: string | null, policy: Policy,
): Promise<Outcome> {
  // Match both buffer modes, using the original controller-local finish token,
  // never received_at, transaction_date_time alone, or a reused sequence.
  const identities = [borFinishIdentity(sale, 'supervised'), borFinishIdentity(sale, 'unsupervised')]
  const candidates = await txQuery<{
    id: string; exact: boolean; same_values: boolean; deleted_at: unknown; bor_recovery_hold: boolean;
    doms_transaction_identity: string | null
  }>(client, "SELECT id, doms_transaction_identity, (doms_transaction_identity = ANY($4::text[])) AS exact, " +
    "(total_amount = $5::numeric AND volume = $6::numeric) AS same_values, deleted_at, bor_recovery_hold " +
    "FROM transactions WHERE station_id = $1 AND doms_source_system = 'jpl' " +
    "AND doms_fp_id = $2 AND doms_trans_seq_no = $3",
    [stationId, sale.fpId, sale.sequence, identities, sale.amount, sale.volume])
  const exact = candidates.rows.filter((row) => row.exact)
  if (exact.length) {
    if (exact.length !== 1 || exact[0].deleted_at || !exact[0].same_values) {
      return { outcome: 'conflict', reason: 'Exact finish identity is ambiguous, deleted or has different financial values' }
    }
    return { outcome: exact[0].bor_recovery_hold ? 'recovered' : 'matched', transactionId: exact[0].id }
  }
  if (candidates.rows.some((row) => !/^finish:(supervised|unsupervised):\d+:\d{4}:\d{14}$/.test(row.doms_transaction_identity ?? ''))) {
    return { outcome: 'conflict', reason: 'Same pump/sequence has a legacy identity without a verified finish token' }
  }

  // Always stage missing sales. Materializing the canonical transaction is
  // explicitly enabled only after station identity and service modes are
  // confirmed; till_type=PSS alone does not establish the supervision mode.
  const error = sale.errorText.trim().toLowerCase()
  if (error === 'fuelling data used error') {
    if (!policy.error27HoldEnabled) {
      return { outcome: 'review', reason: 'Error 27: final dispenser values require corroboration; held import requires explicit enablement' }
    }
    // Opt-in permits reconstruction on hold, not fiscal submission.
  } else if (error !== 'no error') {
    return { outcome: 'conflict', reason: 'BOR contains a fuelling error or missing error status; manual review required' }
  }
  if (!policy.importEnabled || !policy.systemNumber || !policy.controllerStationId) {
    return { outcome: 'review', reason: 'Missing sale; canonical import requires explicit controller identity and enablement' }
  }
  if (policy.systemNumber !== sale.systemNumber || policy.controllerStationId !== sale.controllerStationId) {
    return { outcome: 'conflict', reason: 'BOR controller identity differs from configured identity' }
  }
  const amount = Number(sale.amount)
  const volume = Number(sale.volume)
  const price = Number(sale.unitPrice)
  const volumeDecimals = sale.volume.split('.')[1]?.length ?? 0
  const roundingAllowance = price * 0.5 * Math.pow(10, -volumeDecimals) + 0.02
  if (Math.abs(amount - volume * price) > roundingAllowance + 1e-8) {
    return { outcome: 'conflict', reason: 'Amount is inconsistent with recorded unit price and volume precision' }
  }
  const mode = resolveMode(sale, policy)
  if (!mode || !timezone || !isValidIanaTimezone(timezone)) {
    return { outcome: 'review', reason: 'Service-mode mapping or site timezone requires confirmation' }
  }
  const mapping = mappings.get(sale.fpId)
  const nozzles = mapping?.nozzles?.filter((nozzle) =>
    Number(nozzle.domsGradeOptionId) === sale.gradeOption &&
    Number(nozzle.domsGradeId) === sale.gradeId &&
    nozzle.nozzleId && nozzle.fuelType && nozzle.productCode) ?? []
  if (!mapping || nozzles.length !== 1 || !Number.isFinite(nozzles[0].nozzleNumber)) {
    return { outcome: 'mapping_required', reason: 'No unique current grade/option/nozzle mapping' }
  }
  const nozzle = nozzles[0]
  // Same station/pump/nozzle advisory transaction lock as normal live capture.
  // Lock before rechecking so live insertion cannot race this import.
  const lockKey = buildForecourtTransactionCorrelationLockKey({
    stationId, pumpNumber: mapping.pumpNumber, nozzleNumber: nozzle.nozzleNumber,
  })
  await txQuery(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey])
  // Repeat the cross-mode exact check under the same lock.
  const raced = await txQuery<{ id: string; same_values: boolean; deleted_at: unknown; bor_recovery_hold: boolean }>(
    client, "SELECT id, (total_amount = $3::numeric AND volume = $4::numeric) AS same_values, deleted_at, bor_recovery_hold " +
      "FROM transactions WHERE station_id = $1 AND doms_source_system = 'jpl' AND doms_transaction_identity = ANY($2::text[]) FOR UPDATE",
    [stationId, identities, sale.amount, sale.volume],
  )
  if (raced.rows.length) {
    if (raced.rows.length !== 1 || !raced.rows[0].same_values || raced.rows[0].deleted_at) {
      return { outcome: 'conflict', reason: 'Concurrent capture disagrees with BOR evidence' }
    }
    return { outcome: raced.rows[0].bor_recovery_hold ? 'recovered' : 'matched', transactionId: raced.rows[0].id }
  }
  // Do not merge or duplicate a possibly already-captured legacy/POS sale.
  const other = await txQuery<{ id: string }>(
    client, "SELECT id FROM transactions WHERE station_id = $1 AND pump_number = $2 " +
      "AND (doms_source_system IS DISTINCT FROM 'jpl' OR doms_transaction_identity IS NULL) " +
      "AND total_amount = $3::numeric AND volume = $4::numeric " +
      "AND ABS(EXTRACT(EPOCH FROM (transaction_date_time - ($5::timestamp AT TIME ZONE $6::text)))) <= 14400 LIMIT 1",
    [stationId, mapping.pumpNumber, sale.amount, sale.volume, sale.finishLocal, timezone],
  )
  if (other.rows.length) return { outcome: 'conflict', reason: 'Possible matching non-JPL sale; review before import' }
  const id = randomUUID()
  const identity = borFinishIdentity(sale, mode)
  const payload = {
    sourceMode: mode, transactionIdentity: identity, source: 'bor',
    fpId: sale.fpId, transSeqNo: sale.sequence, finishToken: sale.finishToken,
    amount: Number(sale.amount), volume: Number(sale.volume), unitPrice: Number(sale.unitPrice),
    gradeId: sale.gradeId, gradeOption: sale.gradeOption,
    xmlSequence: sale.xmlSequence, systemNumber: sale.systemNumber,
  }
  const inserted = await txQuery<{ id: string }>(client,
    "INSERT INTO transactions (id, station_id, pump_number, transaction_date_time, total_amount, volume, fuel_type, " +
    "pos_reference, status, nozzle_id, nozzle_number, grade_id, doms_source_system, doms_source_mode, doms_fp_id, " +
    "doms_trans_seq_no, doms_transaction_identity, doms_payload_json, doms_first_seen_at, doms_last_seen_at, " +
    "doms_normalized_at, doms_reconciled_at, bor_recovery_hold) " +
    "VALUES ($1, $2, $3, $4::timestamp AT TIME ZONE $5::text, $6::numeric, $7::numeric, $8, $9, " +
    "'RECOVERY_REVIEW', $10, $11, $12, 'jpl', $13, $14, $15, $16, $17::jsonb, NOW(), NOW(), NOW(), NOW(), TRUE) " +
    "ON CONFLICT (station_id, doms_transaction_identity) WHERE doms_source_system = 'jpl' AND doms_transaction_identity IS NOT NULL " +
    "DO NOTHING RETURNING id",
    [id, stationId, mapping.pumpNumber, sale.finishLocal, timezone, sale.amount, sale.volume,
     nozzle.fuelType, shortenUUID(id), nozzle.nozzleId, nozzle.nozzleNumber, String(sale.gradeId),
     mode, sale.fpId, sale.sequence, identity, JSON.stringify(payload)],
  )
  if (!inserted.rows.length) throw new Error('BOR canonical identity concurrently inserted; retry reconciliation')
  // No fiscal queue, receipt, pump command, tank deduction or live checkpoint
  // is generated by this historical import. Hold requires explicit review.
  return { outcome: 'recovered', transactionId: inserted.rows[0].id }
}

async function saveEvidence(client: PoolClient, stationId: string, key: InboxKey, sale: BorFuelSale, result: Outcome) {
  await txQuery(client,
    "INSERT INTO forecourt_jpl_bor_fuel_recovery (station_id, bor_seq_no, source_hash, entry_no, detail_no, " +
    "system_number, controller_station_id, xml_sequence, fp_id, trans_seq_no, finish_token, finish_local, " +
    "service_mode, grade_id, grade_option, amount, volume, unit_price, till_type, error_text, outcome, transaction_id, reason) " +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamp,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) " +
    "ON CONFLICT (station_id,bor_seq_no,source_hash,entry_no,detail_no) DO UPDATE SET " +
    "outcome = EXCLUDED.outcome, transaction_id = EXCLUDED.transaction_id, reason = EXCLUDED.reason, updated_at = NOW()",
    [stationId, key.bor_seq_no, key.source_hash, sale.entryNo, sale.detailNo,
     sale.systemNumber, sale.controllerStationId, sale.xmlSequence, sale.fpId, sale.sequence,
     sale.finishToken, sale.finishLocal, sale.serviceMode, sale.gradeId, sale.gradeOption,
     sale.amount, sale.volume, sale.unitPrice, sale.tillType, sale.errorText,
     result.outcome, result.transactionId ?? null, result.reason ?? null],
  )
}

// Bounded per-session worker, with a database row claim and a single transaction
// per raw record. Crashes before COMMIT leave the input eligible for replay.
export async function runBorRecoveryBatch(input: { stationId: string; canContinue: () => boolean; limit?: number }) {
  const { stationId, canContinue } = input
  const requestedLimit = Number(input.limit ?? 25)
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(50, Math.trunc(requestedLimit))) : 25
  const policy = readPolicy()
  if (!canContinue()) return 0
  const station = await queryOne<{ timezone: string | null }>('SELECT timezone FROM fuel_stations WHERE id = $1', [stationId])
  if (!station) return 0
  const mappings = policy.importEnabled ? await getJplPumpMappings(stationId) : new Map<number, PumpMapping>()
  const keys = await queryAll<InboxKey>(
    "SELECT bor_seq_no, source_hash FROM forecourt_jpl_back_office_records " +
    "WHERE station_id = $1 AND bor_format_id IN ('05','05H') AND processing_status IN ('pending','buffered') " +
    "AND (next_process_at IS NULL OR next_process_at <= NOW()) ORDER BY CASE WHEN processing_status = 'pending' THEN 0 ELSE 1 END, collected_at, bor_seq_no, source_hash LIMIT $2",
    [stationId, limit],
  )
  let processed = 0
  for (const key of keys) {
    if (!canContinue()) break
    try {
      const handled = await withTransaction(async (client) => {
        const claimed = await txQuery<InboxRow>(client,
          "SELECT bor_seq_no, source_hash, bor_data FROM forecourt_jpl_back_office_records " +
          "WHERE station_id = $1 AND bor_seq_no = $2 AND source_hash = $3 " +
          "AND processing_status IN ('pending','buffered') AND (next_process_at IS NULL OR next_process_at <= NOW()) " +
          "FOR UPDATE SKIP LOCKED",
          [stationId, key.bor_seq_no, key.source_hash],
        )
        const row = claimed.rows[0]
        if (!row || !canContinue()) return false
        let sales: BorFuelSale[]
        try {
          sales = parseBorFuelXml(row.bor_data ?? '')
        } catch (error) {
          await txQuery(client,
            "UPDATE forecourt_jpl_back_office_records SET processing_status = 'failed', processing_error = $4, " +
            "process_attempts = process_attempts + 1, next_process_at = NULL, updated_at = NOW() " +
            "WHERE station_id = $1 AND bor_seq_no = $2 AND source_hash = $3",
            [stationId, key.bor_seq_no, key.source_hash, error instanceof Error ? error.message : 'Invalid BOR XML'],
          )
          return true
        }
        let deferred = false
        let conflict = false
        for (const sale of sales) {
          if (!canContinue()) throw new Error('BOR reconciliation suspended before commit')
          const result = await reconcileSale(client, stationId, sale, mappings, station.timezone, policy)
          await saveEvidence(client, stationId, key, sale, result)
          deferred ||= result.outcome === 'review' || result.outcome === 'mapping_required'
          conflict ||= result.outcome === 'conflict'
        }
        if (!canContinue()) throw new Error('BOR reconciliation suspended before commit')
        const status = conflict ? 'failed' : deferred ? 'buffered' : 'processed'
        await txQuery(client,
          "UPDATE forecourt_jpl_back_office_records SET processing_status = $4::text, replay_required = $4::text <> 'processed', " +
          "process_attempts = process_attempts + 1, processed_at = CASE WHEN $4::text = 'processed' THEN NOW() ELSE NULL END, " +
          "next_process_at = CASE WHEN $4::text = 'buffered' THEN NOW() + INTERVAL '15 minutes' ELSE NULL END, " +
          "processing_error = CASE WHEN $4::text = 'failed' THEN 'See BOR fuel recovery evidence' ELSE NULL END, " +
          "last_replayed_at = NOW(), updated_at = NOW() WHERE station_id = $1 AND bor_seq_no = $2 AND source_hash = $3",
          [stationId, key.bor_seq_no, key.source_hash, status],
        )
        return true
      })
      if (handled) processed += 1
    } catch (error) {
      // Stop on transient DB failure. Never mark an uncommitted record processed.
      logger.warn('[jplTcp] BOR historical reconciliation batch interrupted', {
        stationId, borSeqNo: key.bor_seq_no,
        error: error instanceof Error ? error.message : 'Unknown failure',
        // PostgreSQL SQLSTATE survives even when the per-record transaction
        // rolls back, so a persistent query error can be diagnosed from logs.
        code: typeof (error as { code?: unknown } | null)?.code === 'string'
          ? (error as { code: string }).code : undefined,
      })
      break
    }
  }
  return processed
}

/**
 * Manual recovery is scoped to one stored inbox key and (for recover) one
 * staged fuel detail. It shares the same parser, identity, mapping, advisory
 * lock and canonical HOLD insertion as the background worker.
 */
export async function reviewStoredBorRecord(input: ValidatedBorManualReview & {
  stationId: string
  actorId: string
}) {
  const { stationId, actorId, action, borSeqNo, sourceHash, entryNo, detailNo, reviewReason } = input
  const configured = readPolicy()
  // An operator may explicitly reconstruct one reviewed detail even while
  // automatic import is disabled. Controller identity/mode checks remain.
  const policy: Policy = {
    ...configured,
    importEnabled: action === 'recover',
    error27HoldEnabled: action === 'recover' && input.error27Corroborated,
  }
  const station = await queryOne<{ timezone: string | null }>(
    'SELECT timezone FROM fuel_stations WHERE id=$1', [stationId],
  )
  if (!station) throw conflictError('Station configuration is missing')
  const mappings = action === 'recover' ? await getJplPumpMappings(stationId) : new Map<number, PumpMapping>()
  return await withTransaction(async client => {
    const key = { bor_seq_no: borSeqNo, source_hash: sourceHash }
    const raw = await txQuery<InboxRow>(client,
      `SELECT bor_seq_no, source_hash, bor_data FROM forecourt_jpl_back_office_records
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3
          AND bor_format_id IN ('05','05H') FOR UPDATE`,
      [stationId, borSeqNo, sourceHash],
    )
    if (!raw.rows[0]) throw conflictError('Stored format-05 BOR record was not found at this station')
    let sales: BorFuelSale[]
    try {
      sales = parseBorFuelXml(raw.rows[0].bor_data ?? '')
    } catch (error) {
      throw conflictError(error instanceof Error ? error.message : 'Invalid stored BOR XML')
    }
    const existing = await txQuery<{ entry_no: number; detail_no: number; outcome: Outcome['outcome'] }>(
      client, `SELECT entry_no, detail_no, outcome FROM forecourt_jpl_bor_fuel_recovery
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3`,
      [stationId, borSeqNo, sourceHash],
    )
    const detailKey = (entry: number, detail: number) => entry + ':' + detail
    const outcomes = new Map(existing.rows.map(r => [detailKey(r.entry_no,r.detail_no), r.outcome]))
    const selected = action === 'inspect' ? sales.filter(s => !outcomes.has(detailKey(s.entryNo,s.detailNo))) :
      sales.filter(s => s.entryNo === entryNo && s.detailNo === detailNo)
    if (action === 'recover') {
      if (selected.length !== 1 || !outcomes.has(detailKey(entryNo!,detailNo!))) {
        throw conflictError('Selected BOR detail is not staged for review; inspect the stored record first')
      }
      if (selected[0].errorText.trim().toLowerCase() === 'fuelling data used error' && !input.error27Corroborated) {
        throw conflictError('Error 27 requires independent dispenser/totalizer and financial corroboration')
      }
    }
    const results: Array<Outcome & { entryNo: number; detailNo: number }> = []
    for (const sale of selected) {
      const result = await reconcileSale(client, stationId, sale, mappings, station.timezone, policy)
      await saveEvidence(client, stationId, key, sale, result)
      outcomes.set(detailKey(sale.entryNo,sale.detailNo), result.outcome)
      results.push({ ...result, entryNo: sale.entryNo, detailNo: sale.detailNo })
    }
    // Do not reset or claim any other record. Preserve unresolved siblings in
    // the raw record, and never interpret a partial inspection as completion.
    const states = sales.map(sale => outcomes.get(detailKey(sale.entryNo,sale.detailNo)))
    const status = states.includes('conflict') ? 'failed' :
      states.some(state => state == null) ? 'pending' :
      states.some(state => state === 'review' || state === 'mapping_required') ? 'buffered' : 'processed'
    await txQuery(client,
      `UPDATE forecourt_jpl_back_office_records SET processing_status=$4::text,
        replay_required=$4::text <> 'processed',
        process_attempts=process_attempts+1,
        processed_at=CASE WHEN $4::text='processed' THEN NOW() ELSE NULL END,
        next_process_at=CASE WHEN $4::text='buffered' THEN NOW()+INTERVAL '15 minutes' ELSE NULL END,
        processing_error=CASE WHEN $4::text='failed' THEN 'See BOR fuel recovery evidence' ELSE NULL END,
        last_replayed_at=NOW(), updated_at=NOW()
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3`,
      [stationId, borSeqNo, sourceHash, status],
    )
    // Audit and any reconstructed transaction commit atomically.
    await txQuery(client,
      `INSERT INTO forecourt_jpl_bor_manual_reviews
        (id,station_id,bor_seq_no,source_hash,entry_no,detail_no,actor_id,action,review_reason,result)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [randomUUID(),stationId,borSeqNo,sourceHash,entryNo,detailNo,actorId,action,reviewReason,
        JSON.stringify({ results, status, error27Corroborated: input.error27Corroborated })],
    )
    return { results, processingStatus: status }
  })
}
