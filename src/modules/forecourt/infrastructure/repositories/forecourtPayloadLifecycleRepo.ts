import { txQuery, withTransaction } from '@/src/platform/db/postgres'

export const forecourtPayloadLifecycleRepo = {
  async markNormalizedOwner(args: {
    stationId: string
    sourceMode: 'supervised' | 'unsupervised'
    fpId: number
    transSeqNo: number
    transactionId: string
    transactionIdentity: string
  }) {
    const ownerValues = [
      args.stationId,
      args.sourceMode,
      args.fpId,
      args.transSeqNo,
      args.transactionId,
      args.transactionIdentity,
    ]

    await withTransaction(async (client) => {
    const owner = await txQuery(client,
      `UPDATE transactions
          SET doms_normalized_at = COALESCE(doms_normalized_at, NOW()),
              doms_reconciled_at = COALESCE(doms_reconciled_at, NOW()),
              updated_at = NOW()
        WHERE station_id = $1
          AND id = $5
          AND doms_source_system = 'jpl'
          AND doms_source_mode = $2
          AND doms_fp_id = $3
          AND doms_trans_seq_no = $4
          AND doms_transaction_identity = $6
          AND deleted_at IS NULL`,
      ownerValues,
    )
    if (owner.rowCount !== 1) throw new Error('DOMS normalized owner identity mismatch')

    await txQuery(client,
      `UPDATE forecourt_transactions
          SET source_mode = COALESCE(source_mode, $2::text),
              normalized_transaction_id = $5,
              normalized_at = COALESCE(normalized_at, NOW()),
              reconciled_at = COALESCE(reconciled_at, NOW())
        WHERE station_id = $1
          AND fp_id = $3
          AND trans_seq_no = $4
          AND COALESCE(source_mode, CASE WHEN is_supported THEN 'supervised' ELSE 'unsupervised' END) = $2::text
          AND (normalized_transaction_id IS NULL OR normalized_transaction_id = $5)
          AND $6::text = 'finish:' || $2::text || ':' || $3::int::text || ':' ||
              LPAD($4::int::text, 4, '0') || ':' ||
              regexp_replace(COALESCE(raw->>'FinishDate', raw->>'finishDate',
                raw#>>'{TransPars,FinishDate}', raw#>>'{TransPars,finishDate}',
                raw#>>'{transPars,FinishDate}', raw#>>'{transPars,finishDate}', ''), '[^0-9]', '', 'g') ||
              regexp_replace(COALESCE(raw->>'FinishTime', raw->>'finishTime',
                raw#>>'{TransPars,FinishTime}', raw#>>'{TransPars,finishTime}',
                raw#>>'{transPars,FinishTime}', raw#>>'{transPars,finishTime}', ''), '[^0-9]', '', 'g')`,
      ownerValues,
    )

    await txQuery(client,
      `UPDATE forecourt_jpl_transaction_checkpoints
          SET normalized_transaction_id = $5,
              reconciled_at = COALESCE(reconciled_at, NOW()),
              updated_at = NOW()
        WHERE station_id = $1
          AND source_mode = $2
          AND fp_id = $3
          AND trans_seq_no = $4`,
      ownerValues.slice(0, 5),
    )

    if (args.sourceMode === 'supervised') {
      // Keep placeholders contiguous. PostgreSQL requires a determinable type
      // for every positional parameter up to the highest referenced index; a
      // skipped $2 with a referenced $5 fails at parse time even if the value
      // is present in the parameter array.
      await txQuery(client,
        `UPDATE forecourt_jpl_supervised_replay
            SET normalized_transaction_id = $4,
                updated_at = NOW()
          WHERE station_id = $1
            AND fp_id = $2
            AND trans_seq_no = $3`,
        [args.stationId, args.fpId, args.transSeqNo, args.transactionId],
      )
    }
    })
  },
}
