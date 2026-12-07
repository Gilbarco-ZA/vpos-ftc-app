-- Append-only application audit of explicit, station-scoped BOR review actions.
-- No existing transaction or inbox row is changed by this migration.
CREATE TABLE IF NOT EXISTS forecourt_jpl_bor_manual_reviews (
  id UUID PRIMARY KEY,
  station_id UUID NOT NULL,
  bor_seq_no VARCHAR(8) NOT NULL,
  source_hash VARCHAR(64) NOT NULL,
  entry_no INTEGER,
  detail_no INTEGER,
  actor_id UUID NOT NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('inspect','recover')),
  review_reason TEXT NOT NULL CHECK (length(btrim(review_reason)) BETWEEN 1 AND 1000),
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (station_id, bor_seq_no, source_hash)
    REFERENCES forecourt_jpl_back_office_records(station_id, bor_seq_no, source_hash)
    ON DELETE RESTRICT,
  CHECK ((action = 'inspect' AND entry_no IS NULL AND detail_no IS NULL)
      OR (action = 'recover' AND entry_no > 0 AND detail_no > 0
          AND entry_no IS NOT NULL AND detail_no IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_jpl_bor_manual_review_source
  ON forecourt_jpl_bor_manual_reviews(station_id, bor_seq_no, source_hash, created_at DESC);

-- Both fiscal-release evidence checks and the review page use this lookup.
CREATE INDEX IF NOT EXISTS idx_jpl_bor_recovery_transaction
  ON forecourt_jpl_bor_fuel_recovery(station_id, transaction_id)
  WHERE transaction_id IS NOT NULL;
