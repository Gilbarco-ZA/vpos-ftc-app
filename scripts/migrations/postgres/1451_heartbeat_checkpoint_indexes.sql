-- Heartbeat freshness timestamps change on every checkpoint. Indexing them
-- forces index maintenance and prevents ordinary HOT updates.
-- The existing (station_id, process_name) PK serves station-scoped reads.
-- Preserve the reverse lookup used by queue workers discovering stations.
CREATE INDEX IF NOT EXISTS idx_process_heartbeats_process_station
    ON public.process_heartbeats (process_name, station_id);

DROP INDEX IF EXISTS public.idx_process_heartbeats_station;
DROP INDEX IF EXISTS public.idx_process_heartbeats_process;
