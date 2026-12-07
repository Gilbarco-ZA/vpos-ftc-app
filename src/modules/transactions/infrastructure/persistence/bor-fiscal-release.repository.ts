import { txQuery, withTransaction } from '@/src/platform/db/postgres'
import { conflictError } from '@/src/platform/web/api/api-error'
import { buildForecourtTransactionCorrelationLockKey } from '@/src/modules/transactions/infrastructure/forecourtTransactionCorrelation'
import { ensureTransactionFuelLineInTransaction } from './transaction-write.repository'

type ReleaseInput = {
  stationId: string
  transactionId: string
  actorId: string
  fiscalEvidenceReference: string
  reviewReason: string
  error27Corroborated: boolean
}

type HeldRow = {
  id: string
  pump_number: number
  nozzle_number: number | null
  nozzle_id: string | null
  doms_fp_id: number
  doms_trans_seq_no: number
  doms_transaction_identity: string
  doms_source_mode: string
  total_amount: string
  volume: string
  status: string
  bor_recovery_hold: boolean
  blocked: boolean
}

export async function releaseReviewedBorTransactionRepo(input: ReleaseInput) {
  const { stationId, transactionId, actorId, fiscalEvidenceReference, reviewReason } = input
  return await withTransaction(async (client) => {
    // Lock in the same order as live capture and historical import.
    const initial = await txQuery<{ pump_number: number; nozzle_number: number | null }>(
      client, 'SELECT pump_number, nozzle_number FROM transactions WHERE station_id = $1 AND id = $2',
      [stationId, transactionId],
    )
    if (!initial.rows[0]) throw conflictError('Transaction not found')
    await txQuery(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
      buildForecourtTransactionCorrelationLockKey({
        stationId, pumpNumber: initial.rows[0].pump_number, nozzleNumber: initial.rows[0].nozzle_number,
      }),
    ])
    const row = (await txQuery<HeldRow>(client,
      `SELECT t.id, t.pump_number, t.nozzle_number, t.nozzle_id, t.doms_fp_id,
          t.doms_trans_seq_no, t.doms_transaction_identity, t.doms_source_mode,
          t.total_amount, t.volume, t.status, t.bor_recovery_hold,
          (t.deleted_at IS NOT NULL OR t.doms_source_system IS DISTINCT FROM 'jpl'
           OR t.fiscalized_at IS NOT NULL OR t.fiscalization_reference IS NOT NULL
           OR t.fiscal_document_id IS NOT NULL OR t.cloud_transaction_id IS NOT NULL
           OR t.latest_fiscal_event_id IS NOT NULL OR t.fiscal_queue_enqueued_at IS NOT NULL
           OR t.source_queue_id IS NOT NULL
           OR EXISTS (SELECT 1 FROM fiscalization_events f WHERE f.station_id=t.station_id AND f.transaction_id=t.id)
           OR EXISTS (SELECT 1 FROM transaction_queue q WHERE q.station_id=t.station_id AND q.transaction_id=t.id)
           OR EXISTS (SELECT 1 FROM receipts r WHERE r.station_id=t.station_id AND r.transaction_id=t.id)
           OR EXISTS (SELECT 1 FROM print_jobs p WHERE p.station_id=t.station_id AND p.source_transaction_id=t.id)
          ) AS blocked
        FROM transactions t
        WHERE t.station_id = $1 AND t.id = $2 FOR UPDATE OF t`,
      [stationId, transactionId],
    )).rows[0]
    if (!row) throw conflictError('Transaction not found')
    const prior = (await txQuery<{ released_at: string }>(client,
      'SELECT released_at FROM forecourt_jpl_bor_fiscal_releases WHERE station_id=$1 AND transaction_id=$2',
      [stationId, transactionId],
    )).rows[0]
    if (prior) return { transactionId, alreadyReleased: true, status: row.status, releasedAt: prior.released_at }
    if (row.status !== 'RECOVERY_REVIEW' || row.bor_recovery_hold !== true || row.blocked ||
        !row.nozzle_id || row.nozzle_number == null ||
        row.pump_number !== initial.rows[0].pump_number || row.nozzle_number !== initial.rows[0].nozzle_number ||
        !Number.isFinite(Number(row.total_amount)) || Number(row.total_amount) <= 0 ||
        !Number.isFinite(Number(row.volume)) || Number(row.volume) <= 0) {
      throw conflictError('Transaction is not an eligible held BOR sale or has prior fiscal evidence')
    }

    // Verify the raw BOR evidence, exact finish identity and financial values,
    // including every source row linked to this transaction.
    const evidence = await txQuery<{ finish_token: string; error_text: string | null; same_values: boolean; fp_id: number; trans_seq_no: number }>(
      client, `SELECT finish_token, error_text, fp_id, trans_seq_no,
                (amount = $3::numeric AND volume = $4::numeric AND outcome = 'recovered') AS same_values
               FROM forecourt_jpl_bor_fuel_recovery
               WHERE station_id=$1 AND transaction_id=$2`,
      [stationId, transactionId, row.total_amount, row.volume],
    )
    if (!evidence.rows.length) throw conflictError('Durable BOR recovery evidence is missing')
    if (evidence.rows.some(e => String(e.error_text ?? '').trim().toLowerCase() === 'fuelling data used error') &&
        input.error27Corroborated !== true) {
      throw conflictError('Error 27 requires independent dispenser/totalizer and financial corroboration before fiscal release')
    }
    const first = evidence.rows[0]
    const token = first.finish_token
    const fp = row.doms_fp_id
    const seq = String(row.doms_trans_seq_no).padStart(4, '0')
    const identities = ['supervised','unsupervised'].map(mode => 'finish:' + mode + ':' + fp + ':' + seq + ':' + token)
    if (!/^\d{14}$/.test(token) || !identities.includes(row.doms_transaction_identity) ||
        row.doms_transaction_identity !== 'finish:' + row.doms_source_mode + ':' + fp + ':' + seq + ':' + token ||
        evidence.rows.some(e => !e.same_values || e.finish_token !== token || e.fp_id !== fp ||
          e.trans_seq_no !== row.doms_trans_seq_no ||
          !['no error','fuelling data used error'].includes(String(e.error_text ?? '').trim().toLowerCase()))) {
      throw conflictError('BOR evidence disagrees with canonical sale or contains an unsupported error')
    }
    const duplicate = await txQuery(client,
      `SELECT id FROM transactions
        WHERE station_id=$1 AND id<>$2 AND doms_source_system='jpl'
          AND (doms_transaction_identity=ANY($3::text[]) OR
            (doms_fp_id=$4 AND doms_trans_seq_no=$5 AND
             COALESCE(doms_transaction_identity,'') !~ '^finish:(supervised|unsupervised):[0-9]+:[0-9]{4}:[0-9]{14}$'))
        LIMIT 1`,
      [stationId, transactionId, identities, fp, row.doms_trans_seq_no],
    )
    if (duplicate.rows.length) throw conflictError('Another transaction may own the same physical sale')
    const legacy = await txQuery(client,
      `SELECT other.id FROM transactions other JOIN transactions held ON held.station_id=other.station_id
        WHERE held.station_id=$1 AND held.id=$2 AND other.id<>held.id
          AND other.pump_number=held.pump_number
          AND (other.doms_source_system IS DISTINCT FROM 'jpl' OR other.doms_transaction_identity IS NULL)
          AND other.total_amount=held.total_amount AND other.volume=held.volume
          AND ABS(EXTRACT(EPOCH FROM (other.transaction_date_time-held.transaction_date_time))) <= 14400
        LIMIT 1`,
      [stationId, transactionId],
    )
    if (legacy.rows.length) throw conflictError('Possible matching non-JPL transaction requires reconciliation before release')

    // Use the ordinary fuel-line builder, but only after verifying that the
    // captured nozzle still belongs to this pump and has a mapped product.
    const mapping = await txQuery(client,
      `SELECT pr.id FROM nozzles n
        JOIN pumps p ON p.id=n.pump_id AND p.station_id=n.station_id
        JOIN tanks t ON t.id=n.tank_id AND t.station_id=n.station_id
        JOIN products pr ON pr.id=t.product_id AND pr.station_id=n.station_id
        WHERE n.station_id=$1 AND n.id=$2 AND n.is_active IS TRUE
          AND p.pump_number=$3 AND n.nozzle_number=$4`,
      [stationId, row.nozzle_id, row.pump_number, row.nozzle_number],
    )
    if (mapping.rows.length !== 1) throw conflictError('Recovered fuel mapping is no longer unique')
    const lineResult = await ensureTransactionFuelLineInTransaction(client, stationId, transactionId)
    if (lineResult.reason === 'no-fuel-mapping') throw conflictError('Normal fiscal fuel line could not be prepared')
    const lines = await txQuery<{ valid: boolean }>(client,
      `SELECT (product_id=$2::uuid AND quantity=$3::numeric AND
               ABS(quantity*unit_price-$4::numeric)<=0.01) AS valid
          FROM transaction_lines WHERE transaction_id=$1`,
      [transactionId, mapping.rows[0].id, row.volume, row.total_amount],
    )
    if (lines.rows.length !== 1 || lines.rows[0].valid !== true) {
      throw conflictError('Recovered fuel line does not match reviewed product, volume and amount')
    }

    // No direct fiscal request, receipt, queue job or inventory movement.
    // The existing local-TZ/proxy scheduler and configured preprint rules
    // pick up PENDING exactly as they do for ordinary transactions.
    await txQuery(client,
      `INSERT INTO forecourt_jpl_bor_fiscal_releases
          (station_id, transaction_id, released_by, fiscal_evidence_reference, review_reason,
           transaction_identity, amount, volume, error_text)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [stationId, transactionId, actorId, fiscalEvidenceReference, reviewReason,
        row.doms_transaction_identity, row.total_amount, row.volume,
        evidence.rows.map(e => e.error_text).find(e => String(e ?? '').trim().toLowerCase() === 'fuelling data used error') ?? first.error_text],
    )
    const updated = await txQuery(client,
      `UPDATE transactions SET bor_recovery_hold=FALSE, status='PENDING',
          linking_window_expires_at=NOW(), updated_at=NOW()
        WHERE station_id=$1 AND id=$2 AND status='RECOVERY_REVIEW' AND bor_recovery_hold IS TRUE`,
      [stationId, transactionId],
    )
    if (updated.rowCount !== 1) throw conflictError('Recovery hold changed during approval')
    return { transactionId, alreadyReleased: false, status: 'PENDING' }
  })
}
