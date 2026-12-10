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

## R4.7 — Checkpoint/read race and watchdog confirmation

t082 CPB539 evidence: 234 heartbeat updates in 704.27s (77.7% lower rate
than t080); 234/234 HOT updates. A transactionQueueWorker stale restart was
recorded at 10:19:03 SAST on 2026-12-02. Its exact cause was not observable.
The prior policy cleared the matching observation while a routine checkpoint
was pending, creating a stale-read window.

- An unchanged pending checkpoint retains only its previous successful
  observation; transition writes still invalidate it. Failure clears it.
  Calls queued before invalidation cannot publish into the new generation.
- The watchdog retains the original local timeout, uses the existing bounded
  checkpoint allowance for persisted-only rows, and requires consecutive stale
  readings on separate monitor ticks. Fresh readings, failed DB reads and
  database pressure interrupt confirmation. Persistent pressure defers restarts
  until the database can be assessed; it never advances liveness timestamps.
  Successful reads of missing rows are eligible for confirmation after startup
  grace. Foreign fresh ownership remains protected.
- Restart/defer diagnostics include worker, source, age, threshold and reason;
  the restart evidence is retained in the existing runtime error KV entry.
- No changes to worker polling, SQL migration 1451, print jobs, fiscal durability
  or package manager. Validate on hardware with the original 30s checkpoint
  setting, repeat the idle observation window, then suspension/resume and NGPAT.

## R4.8 — Hosted routine checkpoint batching

Reference A/B/C (900-second engineering windows): the all-services reference
recorded 300 heartbeat updates and 902 cluster WAL syncs, compared with no
heartbeat updates when FTC was stopped. Whole-device writes fell from 33.10
to 9.20 to 0.38 512-byte blocks/s. These differences include other application
and platform activity; they do not attribute individual sectors to heartbeats.

- Keep the existing 30s default checkpoint policy, per-key serialization,
  generation invalidation, database-backed observation contract and all stale
  thresholds. Do not extend cross-process freshness allowance.
- On package-managed FTC (`VPOS_MANAGED_BY_START_SH=1`), due unchanged
  healthy connected observations with canonical station UUIDs can share a
  parameterized multi-row upsert. Use a fixed 100ms collection window and
  at most 32 rows per statement. This is an additional collection delay
  before dispatch, not a real-time deadline. There is no new periodic poll.
  First writes, changed signatures, disconnected/error observations,
  and legacy 5000ms checkpoints retain the original single-row path.
  A transition itself does not enter the batch; it still waits for an
  already-pending write for that station/process key.
- One atomic statement uses the existing composite key and update columns.
  Match every returned checkpoint by station and process, never row order.
  Failed or incomplete results reject all callers; no synthetic freshness
  or immediate batch resend. Existing write policy clears failed observations
  and retries on the next actual worker observation. One invalid input or
  database failure can fail the entire batch, so verify failure recovery.
- Close admission and flush pending batches before runtime stop. Await
  dispatched work as part of runtime drain; expose queued and active work
  to the existing suspend readiness gate. Failures during suspension block
  acknowledgement; earlier delivered routine failures remain visible in
  cumulative diagnostics without permanently blocking an otherwise clean drain.
- Existing runtime health diagnostics include `heartbeatCheckpoints`
  (committedRows, committedBatches, avoidedStatements, largestBatch,
  failedBatches, active, queued and failed). Avoided statements count only
  successfully validated batches (rows minus statements). It is not an
  estimate of physical eMMC writes or a guarantee of WAL sync savings.
- Opt out of batching with `VPOS_HEARTBEAT_BATCH_ENABLED=0` through the
  approved application configuration/release path; no controller-side manual
  edits required. Non-hosted behavior and the 5000ms legacy mode are unchanged.
- JPL wire keep-alive, inbound silence detection, POS session lease,
  transaction capture/clear, pump-state handling, fiscal/print work,
  PostgreSQL settings, schema and package versions are not changed.

Validate the focused policy and batch tests, the full authenticated build,
real PostgreSQL 16 multi-row upserts and rollback/failure handling using
isolated restored data, worker freshness, no false restarts, and approved
runlevel stop/suspend/resume. Repeat BASE12 for 900 seconds with all services
running, after the same stabilization and comparable idle workload as
Reference A. Compare delta of heartbeatCheckpoints.avoidedStatements,
failedBatches, FTC commits, WAL syncs/bytes, checkpoint buffers, process CPU
and eMMC blocks/s. The number of heartbeat row updates should stay roughly
comparable; a singleton batch avoids zero statements. Retain this
optimization only if the measured saving justifies its bounded delay.
