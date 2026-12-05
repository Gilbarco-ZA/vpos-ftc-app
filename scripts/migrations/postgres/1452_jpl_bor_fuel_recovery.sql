-- Keep historical BOR evidence separate from the live FP/sequence checkpoints.
CREATE TABLE IF NOT EXISTS forecourt_jpl_bor_fuel_recovery (
  station_id UUID NOT NULL,
  bor_seq_no VARCHAR(8) NOT NULL,
  source_hash VARCHAR(64) NOT NULL,
  entry_no INTEGER NOT NULL,
  detail_no INTEGER NOT NULL,
  system_number TEXT NOT NULL,
  controller_station_id TEXT NOT NULL,
  xml_sequence TEXT NOT NULL,
  fp_id INTEGER NOT NULL,
  trans_seq_no INTEGER NOT NULL,
  finish_token VARCHAR(14) NOT NULL,
  finish_local TIMESTAMP WITHOUT TIME ZONE NOT NULL,
  service_mode INTEGER NOT NULL,
  grade_id INTEGER NOT NULL,
  grade_option INTEGER NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  volume NUMERIC(10,3) NOT NULL,
  unit_price NUMERIC(16,6) NOT NULL,
  till_type TEXT NOT NULL,
  error_text TEXT,
  outcome VARCHAR(24) NOT NULL CHECK (outcome IN ('matched','recovered','review','conflict','mapping_required')),
  transaction_id UUID REFERENCES transactions(id) ON DELETE SET NULL,
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_id, bor_seq_no, source_hash, entry_no, detail_no),
  FOREIGN KEY (station_id, bor_seq_no, source_hash)
    REFERENCES forecourt_jpl_back_office_records(station_id, bor_seq_no, source_hash)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_jpl_bor_recovery_outcome
  ON forecourt_jpl_bor_fuel_recovery(station_id, outcome, finish_local);
CREATE INDEX IF NOT EXISTS idx_jpl_bor_recovery_identity
  ON forecourt_jpl_bor_fuel_recovery(station_id, fp_id, trans_seq_no, finish_token);
CREATE INDEX IF NOT EXISTS idx_jpl_bor_recovery_pending
  ON forecourt_jpl_back_office_records(station_id, collected_at)
  WHERE processing_status IN ('pending','buffered')
    AND bor_format_id IN ('05','05H');

-- Preserve the existing status check (including any site-supported legacy
-- values) while adding a new, deliberately non-fiscalizable recovery state.
DO $$
DECLARE old_check TEXT;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO old_check
    FROM pg_constraint
   WHERE conrelid = 'transactions'::regclass
     AND conname = 'transactions_status_check'
     AND contype = 'c';
  IF old_check IS NULL THEN
    RAISE EXCEPTION 'Expected transactions_status_check; inspect schema before BOR migration';
  END IF;
  IF position('RECOVERY_REVIEW' in old_check) = 0 THEN
    ALTER TABLE transactions DROP CONSTRAINT transactions_status_check;
    EXECUTE format('ALTER TABLE transactions ADD CONSTRAINT transactions_status_check CHECK ((%s) OR status = %L)', old_check, 'RECOVERY_REVIEW');
  END IF;
END $$;

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bor_recovery_hold BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_bor_recovery_hold_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_bor_recovery_hold_check
  CHECK (NOT bor_recovery_hold OR (
    status = 'RECOVERY_REVIEW'
    AND fiscalized_at IS NULL
    AND fiscalization_reference IS NULL
    AND fiscal_queue_enqueued_at IS NULL
  ));
