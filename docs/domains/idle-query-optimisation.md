# R5.1 — Bounded idle query reduction (t084 candidate)

Baseline t082: 18.889 FTC database commits/s, 0.332 heartbeat updates/s
and 234/234 HOT updates. t083 remains installed for the outstanding
stabilised comparison and uninterrupted watchdog observation.

Changes:
- Supervisor monitor refreshes only the API heartbeat instead of computing
  and discarding full status. Fiscal inbox draining, timeout sweep, retention
  and actual status requests retain their behavior.
- Watchdog batches normal heartbeat reads; the t083 confirmation policy stays
  intact. A candidate restart requires a fresh targeted read, matching worker
  generation, stale assessment and no current pool pressure.
- Report queue empty polls back off via IdlePollPolicy (default 1s base, 5s cap;
  explicit larger base intervals are retained). Active batch handling, locks,
  retry semantics and interruptible drain are unchanged. A new report may wait
  up to the idle delay before discovery, excluding query/execution time.
- The internal direct transaction queue loop has two unconditionally disabled
  claim paths (both use AND FALSE); skip its useless timer and advisory lock
  cycle but retain heartbeat and the separate proxy sender. All four existing
  direct claim SQL guards stay intact.
- Fixed query-family counters are process-local, bounded by an allowlist,
  record no raw SQL/parameters/results/errors and add no database operations.
  They appear in the existing runtime health log at intervals of at least
  five minutes. Set VPOS_DB_QUERY_COUNTERS=0 to disable. Counts cover completed
  executeQuery/txQuery wrapper calls, including unobserved calls, not direct
  client operations, raw transaction control or individual retry attempts.
  Families use the first matching allowlisted relation in a bounded SQL prefix;
  they are approximate attribution, not pg_stat_statements or commit counts.

Qualification: full CI lint/typecheck/build/tests; signed CPB539 t084 after
preserving t083 evidence; 15min idle stabilisation; compare database and
query counter rates, verify report submission/retry and proxy invoice/credit
note flow, active worker statuses and watchdog recovery, native suspend/resume,
and repeat native NGPAT. No platform PostgreSQL changes or new migrations.
Defer offline receipt, printer, proxy sender and JPL poll changes until measured
attribution; do not alter fiscal eligibility, deadlines or ownership.


## R5.8.1 — t088: avoid unused idle station and print-candidate reads

2026-12-04 t087 T018: six diagnostic windows (1830 s total) at about 17.7 wrapper calls/s; leading families station_settings (~4.40/s), fuel_stations (~4.05/s), transactions (~3.50/s). No JPL queue failures or pool waiters. T015: 14.154 FTC commits/s, 0 rollbacks, 60 pump checkpoints and 60 projection updates/900 s. The proxy invoice and credit-note workers each read full station metadata before the one-second claim, even for an empty batch. Move those reads after a nonempty claim. All claim SQL, route reads, linking-window reads, capacity gates, reconciliation timing and active dispatch/drain remain unchanged. The station lookup remains the same safeAsync call for real work; it now happens after claim rather than before. Offline receipt worker reads the current auto_print_receipts flag once per tick and skips both expensive candidate scans when not true, retaining the original SQL guards, heartbeat and error paths. When enabled the extra settings read costs one query/tick; configuration becoming enabled during a tick is observed on the next tick (default 2s). No cached fiscal settings or changes to deadlines, eligibility, print idempotency or retries. Expected idle savings at nominal cadences: 2 fuel_stations calls/s and net 0.5 calls/s with auto-print off; measured results required. Tests: full source suite, source order/guards, active invoice and credit note, auto-print off/on transitions and offline recovery, stop/drain; repeat T015/T018. Do not change heartbeat thresholds, JPL leases or platform PostgreSQL. Volatile adapter/pump storage remains deferred pending shared-process freshness and package cleanup design.


## R5.5 — t089 hosted volatile adapter snapshot

T088 measured 11.678 FTC commits/s, 75 station_kv updates and 301 heartbeat updates per 900 s; NGPAT writes 31.47 blocks/s. U3.11 explicitly opts CPB539 Node22 FTC into a single bounded 64 KiB adapter snapshot in `/tmp/fccapps/vposftc`. The supervised server initializes once after bootstrap, before HTTP/JPL; publication uses an exclusive 0600 staging file and atomic rename on verified tmpfs, with immediate changed fingerprints and at most 10 s refresh when observations continue. Snapshot readers verify station, live writer PID/start ticks/boot ID, age and runtime message freshness. Old PostgreSQL adapter state is neither read nor written in hosted mode, including failure; unmanaged environments retain the DB path. Initialization failure leaves local status authoritative and shared status unavailable. A disconnected or stale adapter cannot be promoted online by historical event timestamps. Existing adapter KV row remains untouched for older package fallback. The same-process runtime is authoritative; this relies on start.sh's single-server supervision and does not introduce another JPL owner. Exact lifecycle cleanup is in mono U3.11. Pump snapshots and all durable history, POS leases, heartbeats, transactions, configuration and queues remain unchanged; this isolates R5.5 before R5.6. Acceptance requires tmpfs and file mode verification, no new adapter KV updates, status freshness across a second process, disconnect/reconnect, startup with previous-generation/staging files, suspend/resume and native uninstall, active fiscal regression and repeated T019. No automatic configuration changes or migrations.
