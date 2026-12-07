-- Read-only PostgreSQL preparation of the exact manual review/list statements.
-- Apply migration 1454 first. No EXECUTE; no row mutation or fiscal/controller operation.
\set ON_ERROR_STOP on
\set VERBOSITY verbose
BEGIN READ ONLY;

PREPARE review_station AS
SELECT timezone FROM fuel_stations WHERE id=$1;
DEALLOCATE review_station;

PREPARE review_action_1 AS
SELECT bor_seq_no, source_hash, bor_data FROM forecourt_jpl_back_office_records
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3
          AND bor_format_id IN ('05','05H') FOR UPDATE;
DEALLOCATE review_action_1;

PREPARE review_action_2 AS
SELECT entry_no, detail_no, outcome FROM forecourt_jpl_bor_fuel_recovery
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3;
DEALLOCATE review_action_2;

PREPARE review_action_3 AS
UPDATE forecourt_jpl_back_office_records SET processing_status=$4::text,
        replay_required=$4::text <> 'processed',
        process_attempts=process_attempts+1,
        processed_at=CASE WHEN $4::text='processed' THEN NOW() ELSE NULL END,
        next_process_at=CASE WHEN $4::text='buffered' THEN NOW()+INTERVAL '15 minutes' ELSE NULL END,
        processing_error=CASE WHEN $4::text='failed' THEN 'See BOR fuel recovery evidence' ELSE NULL END,
        last_replayed_at=NOW(), updated_at=NOW()
        WHERE station_id=$1 AND bor_seq_no=$2 AND source_hash=$3;
DEALLOCATE review_action_3;

PREPARE review_action_4 AS
INSERT INTO forecourt_jpl_bor_manual_reviews
        (id,station_id,bor_seq_no,source_hash,entry_no,detail_no,actor_id,action,review_reason,result)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb);
DEALLOCATE review_action_4;

PREPARE review_list AS
WITH evidence AS (
  SELECT e.bor_seq_no,e.source_hash,e.entry_no,e.detail_no,e.xml_sequence,e.fp_id,e.trans_seq_no,
    e.finish_token,TO_CHAR(e.finish_local,'YYYY-MM-DD HH24:MI:SS') AS finish_local,
    e.system_number,e.controller_station_id,e.service_mode,e.grade_id,e.grade_option,
    e.amount::text,e.volume::text,e.unit_price::text,e.till_type,e.error_text,e.outcome,e.reason,
    (COALESCE(LOWER(BTRIM(e.error_text)) = 'fuelling data used error',FALSE) OR EXISTS (
      SELECT 1 FROM forecourt_jpl_bor_fuel_recovery linked WHERE linked.station_id=e.station_id
        AND linked.transaction_id=e.transaction_id AND LOWER(BTRIM(linked.error_text))='fuelling data used error'
    )) AS has_error27,
    e.transaction_id,t.status AS transaction_status,t.fiscalization_reference,
    CASE WHEN t.deleted_at IS NOT NULL THEN 'attention'
         WHEN r.transaction_id IS NOT NULL AND t.id IS NOT NULL THEN 'released'
         WHEN t.bor_recovery_hold IS TRUE AND t.status='RECOVERY_REVIEW' THEN 'held'
         WHEN e.outcome='matched' AND t.id IS NOT NULL THEN 'matched'
         ELSE 'attention' END AS state,
    r.released_at::text,r.released_by::text,r.fiscal_evidence_reference,r.review_reason AS release_reason
  FROM forecourt_jpl_bor_fuel_recovery e
  LEFT JOIN transactions t ON t.station_id=e.station_id AND t.id=e.transaction_id
  LEFT JOIN forecourt_jpl_bor_fiscal_releases r ON r.station_id=e.station_id AND r.transaction_id=t.id
  WHERE e.station_id=$1
), selected AS (
      SELECT * FROM evidence WHERE ($2::text='all' OR state=$2::text)
        AND ($3::text='' OR strpos(lower(concat_ws(' ',xml_sequence,bor_seq_no,fp_id,trans_seq_no,
          finish_local,finish_token,transaction_id,error_text,reason,source_hash,fiscalization_reference,transaction_status)),lower($3::text))>0)
      ORDER BY finish_local DESC,bor_seq_no,source_hash,entry_no,detail_no
      LIMIT $4 OFFSET $5
    )
    SELECT selected.*,a.created_at::text AS last_review_at,a.actor_id::text AS last_review_by,
      a.review_reason AS last_review_reason
    FROM selected LEFT JOIN LATERAL (
      SELECT created_at,actor_id,review_reason FROM forecourt_jpl_bor_manual_reviews m
      WHERE m.station_id=$1 AND m.bor_seq_no=selected.bor_seq_no AND m.source_hash=selected.source_hash
        AND (m.action='inspect' OR (m.entry_no=selected.entry_no AND m.detail_no=selected.detail_no))
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) a ON TRUE
    ORDER BY selected.finish_local DESC,selected.bor_seq_no,selected.source_hash,selected.entry_no,selected.detail_no;
DEALLOCATE review_list;

PREPARE review_counts AS
WITH evidence AS (
  SELECT e.bor_seq_no,e.source_hash,e.entry_no,e.detail_no,e.xml_sequence,e.fp_id,e.trans_seq_no,
    e.finish_token,TO_CHAR(e.finish_local,'YYYY-MM-DD HH24:MI:SS') AS finish_local,
    e.system_number,e.controller_station_id,e.service_mode,e.grade_id,e.grade_option,
    e.amount::text,e.volume::text,e.unit_price::text,e.till_type,e.error_text,e.outcome,e.reason,
    (COALESCE(LOWER(BTRIM(e.error_text)) = 'fuelling data used error',FALSE) OR EXISTS (
      SELECT 1 FROM forecourt_jpl_bor_fuel_recovery linked WHERE linked.station_id=e.station_id
        AND linked.transaction_id=e.transaction_id AND LOWER(BTRIM(linked.error_text))='fuelling data used error'
    )) AS has_error27,
    e.transaction_id,t.status AS transaction_status,t.fiscalization_reference,
    CASE WHEN t.deleted_at IS NOT NULL THEN 'attention'
         WHEN r.transaction_id IS NOT NULL AND t.id IS NOT NULL THEN 'released'
         WHEN t.bor_recovery_hold IS TRUE AND t.status='RECOVERY_REVIEW' THEN 'held'
         WHEN e.outcome='matched' AND t.id IS NOT NULL THEN 'matched'
         ELSE 'attention' END AS state,
    r.released_at::text,r.released_by::text,r.fiscal_evidence_reference,r.review_reason AS release_reason
  FROM forecourt_jpl_bor_fuel_recovery e
  LEFT JOIN transactions t ON t.station_id=e.station_id AND t.id=e.transaction_id
  LEFT JOIN forecourt_jpl_bor_fiscal_releases r ON r.station_id=e.station_id AND r.transaction_id=t.id
  WHERE e.station_id=$1
) SELECT state,COUNT(*)::text AS count FROM evidence GROUP BY state;
DEALLOCATE review_counts;

PREPARE review_unindexed_count AS
SELECT COUNT(*)::text AS count FROM forecourt_jpl_back_office_records b
  WHERE b.station_id=$1 AND b.bor_format_id IN ('05','05H')
    AND NOT EXISTS (SELECT 1 FROM forecourt_jpl_bor_fuel_recovery e
      WHERE e.station_id=b.station_id AND e.bor_seq_no=b.bor_seq_no AND e.source_hash=b.source_hash);
DEALLOCATE review_unindexed_count;

PREPARE review_unindexed_list AS
SELECT b.bor_seq_no,b.source_hash,b.collected_at::text,b.processing_status,b.processing_error,b.process_attempts
      FROM forecourt_jpl_back_office_records b
  WHERE b.station_id=$1 AND b.bor_format_id IN ('05','05H')
    AND NOT EXISTS (SELECT 1 FROM forecourt_jpl_bor_fuel_recovery e
      WHERE e.station_id=b.station_id AND e.bor_seq_no=b.bor_seq_no AND e.source_hash=b.source_hash) AND ($2::text='' OR strpos(lower(concat_ws(' ',b.bor_seq_no,b.source_hash,b.processing_error)),lower($2::text))>0)
      ORDER BY b.collected_at DESC,b.bor_seq_no,b.source_hash LIMIT 20;
DEALLOCATE review_unindexed_list;

COMMIT;
