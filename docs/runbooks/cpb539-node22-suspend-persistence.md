# FTC CPB539 Node 22 suspend persistence acknowledgement

This change pairs with the opt-in generated `persist.sh` in the shared `mono-package-mgr` compliance branch. It is **not** active in the currently installed t060 package.

## What the app now acknowledges

When `stop.sh suspend` calls the package-generated hook during a runlevel 5 -> 3/4/6 transition:

1. The hook uses a 0600 token rotated at application startup under `/tmp/fccapps/vposftc/.vpos-lifecycle-token`.
2. The HTTP server permits authenticated `POST /_vpos/internal/persist` only from loopback.
3. The app rejects new HTTP work and new forecourt WebSocket commands.
4. It stops its runtime workers and configuration watcher, propagating worker-stop failures rather than silently suppressing them.
5. It waits for in-flight HTTP requests and known JPL persistence, event processing, and materialization queues to report zero pending/active work across three samples. Any reported failed jobs block acknowledgement.
6. It performs a live PostgreSQL `SELECT 1` health check before returning `{ "ok": true, "status": "persisted" }`.

This is **not** a blanket guarantee for every possible asynchronous task or hardware write completion. Queue gaps, database errors and deadlines must be evaluated in lab acceptance. The broader durability/forecourt shutdown requirements must still be validated with reproducible data and platform transitions.

This is a quiescing operation, not a passive probe. Do NOT invoke the endpoint or `persist.sh` manually on a running application.

## Scope and deployment

- `.config/config.js` opts into the generated lifecycle hook **only** for the CPB539 Node22 package target.
- The package builder must contain the corresponding `enableNodeWebPersistHook` and `persistHookPort` implementation.
- CPB579 Node22 behavior remains unchanged pending lab hardware.
- Sign/build using a new `tNNN` version. Azure Repos mirroring is performed manually.
- Preserve existing customer data; do not delete `/opt/fccapps/vpos-perm/vposftc`.

## Validation before hardware

```sh
node --test tests/runtime/cpb539Node22SuspendPersistence.test.mjs
npm run typecheck
npm run server:gen
npm test
```

Also run the package manager's generated-hook tests. Validate the final IPK carries the generated `persist.sh` and bundled server code. A successful build is not yet a proven platform lifecycle result.

## Hardware acceptance

First rerun the earlier read-only installation/runtime checks and the `--precheck` lifecycle gate. Only if they pass, schedule the vendor-supported runlevel 5->4 transition in an isolated lab window, verify `suspend.status` reports `hook=confirmed`, `quiesced=yes`, `status=complete`, then resume 4->5. Confirm that OPKG and DOMS package metadata are unchanged, exactly one Node instance returns, health recovers, and known customer database rows/configuration survive.

Do not manually call `rc.app` to mimic a platform transition, and do not use the runlevel test to imply that cross-version OPKG upgrade has been validated.

## t076 CPB539 corrective pass (2026-11-30)

Hardware showed PSS disconnect, PostgreSQL 57P01 and uncaught exit 1 during runlevel 5->4. The platform stops PSS before VPOS and PostgreSQL after VPOS dispatchers return. FTC now inhibits JPL reconnects at the start of shutdown, observes checked-out pg client errors, counts leased/waiting pg connections in the drain check, preserves original transaction errors on rollback failure, prevents read retry during suspend, initiates worker stops without serial delays, awaits asynchronous stop handles and prevents monitor-driven worker restarts after stop. The endpoint logs rejection reasons and maintains strict queue and final database verification; an unavailable PostgreSQL service is not treated as successful persistence. Existing worker handles that only signal stop are not proof that every possible task has drained. GVR confirmation of a guaranteed persistence window remains necessary if the bounded dispatcher head start is insufficient. Validate with both the package manager and FTC changes in a new signed release; no changes to platform services or global exception suppression.

## t077 worker-drain corrective pass (2026-11-30)

The t076 hardware run proved upgrade-after-reboot and graceful exit, but the persistence receipt failed because the PostgreSQL diagnostic counted idle administrative disconnects together with checked-out client errors (one active connection, seven errors). The actual forecourt queues were drained. The subsequent controller query found two session advisory locks and fsync, synchronous_commit and full_page_writes enabled. FTC now tracks checked-out connections using pool acquire/release/remove events, records failed queries/transactions during suspension even when callers catch them, verifies COMMIT completion, discards failed advisory-lock connections and waits for the principal in-process worker loops and their child work. Idle waits in long-running workers are interruptible; claimed work is never silently discarded. The final queue snapshot is revalidated after the database probe. The probe remains mandatory until all persistence producers and commit outcomes can be proven independently; no platform shutdown error is reclassified as successful persistence merely because queues are empty. Actual timing and busy workload acceptance remain required; do not extend the platform dispatcher delay or change the PostgreSQL server configuration.

The follow-up extends drain handling to the supervisor, storage retention, archive retention, configuration watcher and known POS/fiscal/archive bus listeners. Bus subscriptions remain available while stopped producers finish their messages; the final acknowledgement also checks tracked bus activity. Rejection diagnostics identify each queue by name. This does not certify unreviewed third-party or externally launched processes, or replace the need for busy acceptance and a vendor-defined persistence window.
