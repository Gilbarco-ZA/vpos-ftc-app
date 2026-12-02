# R4 — FTC heartbeat checkpoints and live monitoring

Baseline: CPB539 Node 22 t080, 2026-12-02, 08:49:28–09:00:17 SAST:
968 heartbeat updates / 649 seconds (78.7% of all tuple updates), 41,235,779
historical heartbeat updates with only 21 HOT updates. The two secondary
timestamp indexes are incompatible with HOT eligibility for ordinary checkpoints.

## Contract

- Existing worker tick and financial processing cadence is unchanged.
- VPOS_HEARTBEAT_CHECKPOINT_MS defaults to 30000 (bounded 5000–30000);
  set 5000 for legacy checkpoint cadence. Significant changes to PID, status,
  connectivity, last_error or restart_count still persist immediately.
- Observations are process-local, bounded and only overlaid on a successfully
  committed matching checkpoint and signature. A failed checkpoint clears the
  observation and retries on the next call. No local observation is substituted
  when the database row cannot be read. Consumers see lastHeartbeatAt (effective),
  lastPersistedHeartbeatAt (database) and heartbeatSource (local or persisted).
- Cross-process status/readiness/printer readers see durable checkpoints and
  receive the additional checkpoint allowance. The in-process watchdog retains
  its fast-worker timeout; it invalidates the prior observation on stop/start.
  Slow forecourt config sync (default 600s) and Tanzania daily totals use cadence-
  appropriate timeouts. Actual worker scheduling is not shortened or lengthened.
- Migration 1451 retains the PK and a (process_name, station_id) lookup index.
  Existing migrations are not edited. No rows, financial data, or retention
  policies are changed. Old executable releases can use the replacement indexes;
  executable rollback does not reverse an applied schema migration.

## Qualification

Run the full Azure test, lint, typecheck and build pipeline. Verify worker status,
readiness, printer status, no false watchdog restarts, failed-write retries,
runlevel suspension and country-specific worker routes. Capture comparable
idle table statistics and NGPAT measurements; physical I/O improvement is not
assumed from logical write reductions. Confirm external direct SQL consumers
accept the checkpoint cadence; use the legacy 5000 setting where required.
