-- Read-only parse/type-check of the exact worker finalization statement.
-- No EXECUTE is issued; no records are modified.
\set ON_ERROR_STOP on
\set VERBOSITY verbose
BEGIN READ ONLY;
PREPARE bor_recovery_probe AS
UPDATE forecourt_jpl_back_office_records
SET processing_status = $4::text,
    replay_required = $4::text <> 'processed',
    process_attempts = process_attempts + 1,
    processed_at = CASE WHEN $4::text = 'processed' THEN NOW() ELSE NULL END,
    next_process_at = CASE WHEN $4::text = 'buffered' THEN NOW() + INTERVAL '15 minutes' ELSE NULL END,
    processing_error = CASE WHEN $4::text = 'failed' THEN 'See BOR fuel recovery evidence' ELSE NULL END,
    last_replayed_at = NOW(),
    updated_at = NOW()
WHERE station_id = $1
  AND bor_seq_no = $2
  AND source_hash = $3;
SELECT name, parameter_types FROM pg_prepared_statements WHERE name = 'bor_recovery_probe';
DEALLOCATE bor_recovery_probe;
COMMIT;
