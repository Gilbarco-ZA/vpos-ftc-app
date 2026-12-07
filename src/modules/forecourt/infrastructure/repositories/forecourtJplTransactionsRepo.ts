import { queryOne } from '@/src/platform/db/postgres'

// Metadata supplements must name the durable physical-sale UUID. Never select
// a canonical owner using the current checkpoint's reusable DEC4 sequence.
export const forecourtJplTransactionsRepo = {
  async upsertNormalizedBufferTransaction(args: {
    transactionId: string
    stationId: string
    totalAmount: number | null
    volume: number | null
    sourceMode: 'supervised' | 'unsupervised'
    fpId: number
    transSeqNo: number
    payloadJson: Record<string, unknown>
    externalPaymentReference?: string | null
    eptId?: string | null
    eptSeqNo?: string | null
    eptReceiptFormatId?: string | null
    receiptNo?: string | null
    cardLabel?: string | null
    cardPanMasked?: string | null
  }) {
    return await queryOne<{ id: string }>(
      `WITH owner AS (
          SELECT id, (bor_recovery_hold OR
            COALESCE(doms_payload_json->>'source' = 'bor', FALSE) OR
            EXISTS (SELECT 1 FROM forecourt_jpl_bor_fiscal_releases r WHERE r.transaction_id=txn.id) OR
            status IN ('FISCALIZING','FISCALIZED','PRINTED','REPRINTED','CREDITED')) AS preserve
          FROM transactions txn
          WHERE station_id=$1 AND id=$2 AND doms_source_system='jpl'
            AND doms_source_mode=$3 AND doms_fp_id=$4 AND doms_trans_seq_no=$5
            AND total_amount=$6::numeric AND volume=$7::numeric AND deleted_at IS NULL
          FOR UPDATE
        ), updated AS (
          UPDATE transactions txn
             SET doms_payload_json = COALESCE(txn.doms_payload_json, '{}'::jsonb) || $8::jsonb,
                 doms_payload_cleared_at = NULL,
                 doms_payload_clear_reason = NULL,
                 doms_external_payment_reference = COALESCE($9, txn.doms_external_payment_reference),
                 doms_ept_id = COALESCE($10, txn.doms_ept_id),
                 doms_ept_sequence_no = COALESCE($11, txn.doms_ept_sequence_no),
                 doms_ept_receipt_format_id = COALESCE($12, txn.doms_ept_receipt_format_id),
                 doms_receipt_no = COALESCE($13, txn.doms_receipt_no),
                 doms_card_label = COALESCE($14, txn.doms_card_label),
                 doms_card_pan_masked = COALESCE($15, txn.doms_card_pan_masked),
                 doms_last_seen_at = NOW(),
                 doms_normalized_at = COALESCE(txn.doms_normalized_at, NOW()),
                 doms_reconciled_at = NOW(),
                 updated_at = NOW()
            FROM owner WHERE txn.id=owner.id AND NOT owner.preserve
          RETURNING txn.id
        )
        SELECT id FROM updated UNION ALL SELECT id FROM owner WHERE preserve`,
      [args.stationId, args.transactionId, args.sourceMode, args.fpId, args.transSeqNo,
        args.totalAmount, args.volume, JSON.stringify(args.payloadJson),
        args.externalPaymentReference ?? null, args.eptId ?? null, args.eptSeqNo ?? null,
        args.eptReceiptFormatId ?? null, args.receiptNo ?? null, args.cardLabel ?? null,
        args.cardPanMasked ?? null],
    )
  },
}
