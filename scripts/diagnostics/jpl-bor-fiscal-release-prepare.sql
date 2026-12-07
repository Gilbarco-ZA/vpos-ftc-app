-- Run after migration 1453 on the lab CPB539. No EXECUTE; parse/type validation only.
\set ON_ERROR_STOP on
\set VERBOSITY verbose
BEGIN READ ONLY;

PREPARE bor_release_1 AS
SELECT t.id, t.pump_number, t.nozzle_number, t.nozzle_id, t.doms_fp_id,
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
        WHERE t.station_id = $1 AND t.id = $2 FOR UPDATE OF t;
DEALLOCATE bor_release_1;

PREPARE bor_release_2 AS
SELECT finish_token, error_text, fp_id, trans_seq_no,
                (amount = $3::numeric AND volume = $4::numeric AND outcome = 'recovered') AS same_values
               FROM forecourt_jpl_bor_fuel_recovery
               WHERE station_id=$1 AND transaction_id=$2;
DEALLOCATE bor_release_2;

PREPARE bor_release_3 AS
SELECT id FROM transactions
        WHERE station_id=$1 AND id<>$2 AND doms_source_system='jpl'
          AND (doms_transaction_identity=ANY($3::text[]) OR
            (doms_fp_id=$4 AND doms_trans_seq_no=$5 AND
             COALESCE(doms_transaction_identity,'') !~ '^finish:(supervised|unsupervised):[0-9]+:[0-9]{4}:[0-9]{14}$'))
        LIMIT 1;
DEALLOCATE bor_release_3;

PREPARE bor_release_4 AS
SELECT other.id FROM transactions other JOIN transactions held ON held.station_id=other.station_id
        WHERE held.station_id=$1 AND held.id=$2 AND other.id<>held.id
          AND other.pump_number=held.pump_number
          AND (other.doms_source_system IS DISTINCT FROM 'jpl' OR other.doms_transaction_identity IS NULL)
          AND other.total_amount=held.total_amount AND other.volume=held.volume
          AND ABS(EXTRACT(EPOCH FROM (other.transaction_date_time-held.transaction_date_time))) <= 14400
        LIMIT 1;
DEALLOCATE bor_release_4;

PREPARE bor_release_5 AS
SELECT pr.id FROM nozzles n
        JOIN pumps p ON p.id=n.pump_id AND p.station_id=n.station_id
        JOIN tanks t ON t.id=n.tank_id AND t.station_id=n.station_id
        JOIN products pr ON pr.id=t.product_id AND pr.station_id=n.station_id
        WHERE n.station_id=$1 AND n.id=$2 AND n.is_active IS TRUE
          AND p.pump_number=$3 AND n.nozzle_number=$4;
DEALLOCATE bor_release_5;

PREPARE bor_release_6 AS
SELECT (product_id=$2::uuid AND quantity=$3::numeric AND
               ABS(quantity*unit_price-$4::numeric)<=0.01) AS valid
          FROM transaction_lines WHERE transaction_id=$1;
DEALLOCATE bor_release_6;

PREPARE bor_release_7 AS
INSERT INTO forecourt_jpl_bor_fiscal_releases
          (station_id, transaction_id, released_by, fiscal_evidence_reference, review_reason,
           transaction_identity, amount, volume, error_text)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);
DEALLOCATE bor_release_7;

PREPARE bor_release_8 AS
UPDATE transactions SET bor_recovery_hold=FALSE, status='PENDING',
          linking_window_expires_at=NOW(), updated_at=NOW()
        WHERE station_id=$1 AND id=$2 AND status='RECOVERY_REVIEW' AND bor_recovery_hold IS TRUE;
DEALLOCATE bor_release_8;

PREPARE bor_owner_1 AS
UPDATE transactions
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
          AND deleted_at IS NULL;
DEALLOCATE bor_owner_1;

PREPARE bor_owner_2 AS
UPDATE forecourt_transactions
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
                raw#>>'{transPars,FinishTime}', raw#>>'{transPars,finishTime}', ''), '[^0-9]', '', 'g');
DEALLOCATE bor_owner_2;

PREPARE bor_owner_3 AS
UPDATE forecourt_jpl_transaction_checkpoints
          SET normalized_transaction_id = $5,
              reconciled_at = COALESCE(reconciled_at, NOW()),
              updated_at = NOW()
        WHERE station_id = $1
          AND source_mode = $2
          AND fp_id = $3
          AND trans_seq_no = $4;
DEALLOCATE bor_owner_3;

PREPARE bor_owner_4 AS
UPDATE forecourt_jpl_supervised_replay
            SET normalized_transaction_id = $4,
                updated_at = NOW()
          WHERE station_id = $1
            AND fp_id = $2
            AND trans_seq_no = $3;
DEALLOCATE bor_owner_4;

PREPARE bor_metadata_1 AS
WITH owner AS (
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
        SELECT id FROM updated UNION ALL SELECT id FROM owner WHERE preserve;
DEALLOCATE bor_metadata_1;

COMMIT;
