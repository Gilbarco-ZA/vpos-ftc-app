-- One audited handoff into the existing country-specific fiscal workflow.
-- A held transaction is never released by migration or by a bulk worker.
CREATE TABLE IF NOT EXISTS forecourt_jpl_bor_fiscal_releases (
  station_id UUID NOT NULL REFERENCES fuel_stations(id),
  transaction_id UUID PRIMARY KEY REFERENCES transactions(id) ON DELETE RESTRICT,
  released_by UUID NOT NULL,
  fiscal_evidence_reference TEXT NOT NULL CHECK (length(btrim(fiscal_evidence_reference)) BETWEEN 1 AND 500),
  review_reason TEXT NOT NULL CHECK (length(btrim(review_reason)) BETWEEN 1 AND 1000),
  transaction_identity TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  volume NUMERIC(10,3) NOT NULL,
  error_text TEXT,
  released_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_jpl_bor_fiscal_release_station
  ON forecourt_jpl_bor_fiscal_releases(station_id, released_at);
