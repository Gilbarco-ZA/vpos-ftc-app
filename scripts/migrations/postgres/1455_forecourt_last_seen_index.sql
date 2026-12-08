-- Support connection status without scanning historical event payloads.
-- The application migration runner executes this in a transaction; a normal
-- index build is intentional. Existing rows and retention policy are unchanged.
-- Limit lock acquisition and build duration; failure rolls back the migration.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX idx_forecourt_events_station_received_status
  ON forecourt_events (station_id, received_at DESC NULLS LAST)
  WHERE source IN ('jpl_tcp', 'ftc') AND received_at IS NOT NULL;
