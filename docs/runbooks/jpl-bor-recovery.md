# Historical BOR fuel recovery (candidate)

The automatic worker reconciles format 05 structure 1/version 2 XML records
already stored in PostgreSQL, including controller-cleared records. It runs in
bounded batches after JPL logon, stops claiming work on session loss or native
suspension, and resumes on reconnect. No controller command is issued by the
historical worker. The separate automatic collector reads and durably stores the
head before clearing. Manual clear of service/BOR records through the active
adapter is blocked, since a rolling sequence alone is insufficient proof.

Default mode automatically parses, matches and stages missing sale evidence but
does not insert into the canonical transactions table. For confirmed station
configuration set these environment values in the deployment configuration:

- VPOS_JPL_BOR_RECOVERY_IMPORT=1
- VPOS_JPL_BOR_RECOVERY_SYSTEM_NUMBER=<exact system_number in trusted PSS XML>
- VPOS_JPL_BOR_RECOVERY_CONTROLLER_STATION_ID=<exact station_id in trusted PSS XML>
- VPOS_JPL_BOR_RECOVERY_SUPERVISED_SM_IDS=<verified comma-separated service modes>
- VPOS_JPL_BOR_RECOVERY_UNSUPERVISED_SM_IDS=<verified comma-separated service modes>

Do not infer the source mode from till_type alone. Verify service-mode and
controller identifiers for each site and verify the station timezone. Only one
mode may be assigned to a service mode. Missing mappings and unconfirmed
configuration retry after 15 minutes. Existing exact transactions are linked,
not changed. Deleted or ambiguous identities, inconsistent values, possible
matching legacy sales and records with fuelling errors require review. Mixed
or unsupported XML is preserved and marked failed, never partially interpreted.
Values in XML are decimal already; do not apply JPL scaling.

When enabled, valid absent sales with unambiguous mapping are inserted as
RECOVERY_REVIEW with bor_recovery_hold=true. No fiscal submission, receipt,
pump clear, historical tank deduction, or live buffer checkpoint is synthesized.
The database hold constraint prevents normal status/claim transitions while held.
Do not automatically release the hold. Cross-check independent fiscal evidence,
date/time, inventory and historical tax/product mappings before a reviewed
operator reconciliation. No automatic fiscal release is performed. The reviewed administrator handoff
below releases an individual held transaction into the normal country workflow.

Read-only review (as the site's PostgreSQL account):

    SELECT outcome, COUNT(*), SUM(amount), SUM(volume)
      FROM forecourt_jpl_bor_fuel_recovery
     GROUP BY outcome;

    SELECT finish_local, fp_id, trans_seq_no, amount, volume, outcome, reason, transaction_id
      FROM forecourt_jpl_bor_fuel_recovery
     WHERE outcome <> 'matched'
     ORDER BY finish_local;

    SELECT id, transaction_date_time, total_amount, volume, status
      FROM transactions WHERE bor_recovery_hold IS TRUE ORDER BY transaction_date_time;

Qualification: restore a sanitized site backup in isolation, enable reconciliation
without canonical import first, verify all exact matches and unmatched totals;
verify station mode mapping, investigate error-bearing records, then enable held
import on the isolated database. Re-run, including late live capture, reused
sequence, duplicate XML, bad XML, DB outage, native suspend and conflicting
financial values. Verify no invoice/print request and no changes to existing
fiscalized transactions. No raw site backup, customer data or credentials belong
in Git. Full database migration, application CI and busy CPB539 acceptance
remain release gates. Do not deploy an older application onto recovered rows
without checking rollback compatibility with the new status.

## Recovery evidence and scope

Read-only replay of the exact committed XML parser against the site backup
(with xmldom 0.9.8 available in the isolated test environment) parsed 8,848
records and reproduced 8,765 matches, 83 missing sales, zero discrepancies
among exact matches. Missing values total 215,630.10 in currency units and
948.07 L. Four unmatched sales report a fuelling-data error and require review;
79 error-free candidates pass price/volume rounding checks. The application
lockfile pins xmldom 0.8.11; run full CI with the pinned dependencies before use.
The parser checks controller structure, required fields, strict decimals and
calendar dates and forbids DTD/entity declarations. This replay was read-only,
not a database migration or end-to-end ingestion test.

Existing transaction recovery sweeps now defer any still-present FP/sequence
pointer to a fresh live transaction read, rather than issuing a destructive
clear from an old checkpoint. Old session event jobs are invalidated before
they can initiate work on the replacement connection. The source for the
deployed JPL 1.1.16 package was not available in the older GitHub 1.1.6 tree;
no library downgrade or dependency change is included.

## Integration qualification pass

The repository uses Azure Pipelines (`azure-pipelines.yml`), not GitHub Actions.
Run `npm ci` with the authorized private feed, then `npm run typecheck`,
`npm run test:jpl-integrity`, `npm run test:ci` and `npm run build`.
The parser now targets the pinned xmldom 0.8 error-handler interface; repeat
backup replay with that exact version. Pending records take precedence over
previously deferred records; a session invalidation before commit rolls back
the current recovery record. Reapplying migration 1452 recreates the hold check.
No production package is authorized by these changes alone.

## Lab fix: PostgreSQL 42P08 (7 December 2026)

The lab reproduced `inconsistent types deduced for parameter $4` (text versus
character varying) by PREPARE of the original finalization SQL. A rollback
also undoes evidence inserts and the attempt increment. The fix casts every
use of the shared status parameter to text; PostgreSQL assignment coercion
then handles the VARCHAR column. No schema change, controller clear, or
manual reset of inbox statuses is required. Existing pending records retry
normally after the fixed application starts. Keep canonical import disabled
until evidence outcomes have been reviewed.

Run `psql -X -w -U postgres -d vpos_ftc -f scripts/diagnostics/jpl-bor-finalize-prepare.sql`
against the lab database to verify the corrected statement prepares successfully.
The script never executes the update. Then rebuild with a distinguishable
package release, install using the supported update procedure, and check
pending counts, attempts, evidence outcomes and rollback deltas. The focused
source regression is part of `tests/forecourt/borXmlRecovery.test.ts`; it does
not substitute for PostgreSQL execution. The original SQL failure was confirmed
on the lab CPB539; the corrected statement and end-to-end worker still require
lab verification.

## Reviewed fiscal handoff and prevention

Migration 1453 records a single immutable-by-application release audit for each
held transaction. The administrator-only POST endpoint
`/api/admin/forecourt/transactions/recovery/release` accepts one transaction at a time:

```json
{
  "transactionId": "<held transaction UUID>",
  "confirmRelease": "RELEASE_BOR_TO_COUNTRY_FISCALIZATION",
  "fiscalEvidenceReference": "<external fiscal/receipt reconciliation reference>",
  "reviewReason": "<case-specific physical and financial evidence>",
  "noPriorFiscalizationVerified": true,
  "financialEvidenceVerified": true,
  "historicalMappingAndTaxVerified": true,
  "customerAndInventoryReviewed": true
}
```

The operator must actually check the country fiscal service, including uncertain
prior submissions, original customer/tax/product mapping and inventory before
making these attestations. A local absence of fiscal records does not prove no
external invoice exists. Error 27 requires independent dispenser/totalizer and
financial corroboration. The transaction, approval audit and prepared normal
fuel line are committed atomically; PENDING is picked up by the existing
station-specific local Tanzania or proxy workers, including configured receipt
ordering. No direct fiscal API, queue insert, controller command or historical
tank deduction is issued by the release endpoint. No automatic backdating of
fiscal documents is attempted; country-specific historic-sale handling must be
qualified with the applicable fiscal service. Repeated approvals are idempotent.

Error-27 records without a match are staged as review by default. Setting
`VPOS_JPL_BOR_RECOVERY_ERROR27_HOLD=1` along with the explicit import configuration
allows creation on HOLD only, not fiscal release. Unknown errors remain conflicts.
Previously failed error records are not automatically reset. Never bulk reset
failed rows or alter already fiscalized transactions to manufacture recovery.

FTC pump reset is blocked at command and active request dispatch boundaries;
use approved controller maintenance when dispensing is stopped. Emergency stop
and clear-error commands remain distinct. No claim is made about other POS or
controller reset sources. Live capture requires a valid finish timestamp, and
raw ownership links only matching finish identities, not reused DEC4 sequences.
Legacy controllers that omit finish tokens or explicit buffer lists must be
qualified before release. Existing incorrect historical raw links are preserved
for a separate reviewed repair, not silently reassigned.

Before any fiscal release, apply migration 1453 and run the read-only PostgreSQL
parse/type probe `scripts/diagnostics/jpl-bor-fiscal-release-prepare.sql` on the
lab database. It PREPAREs the release, ownership and metadata statements without
EXECUTE. It does not test transaction commit, fiscal service acceptance or
end-to-end idempotency. The pump-session heuristic also rejects ambiguous or
historical BOR ownership rather than mutating a recovered sale.

## Transaction Recovery page (administrator and manager)

Open **Transaction Review → Transaction Recovery** (`/transaction/recovery`).
Both management roles can inspect and recover a stored format-05 detail, and
explicitly release a reviewed held sale. Tenant and field engineer roles are
not permitted. The older administrator-only live-buffer recovery endpoint and
administrator release alias remain unchanged.

1. Filter or search the evidence register by BOR XML sequence, transport
   sequence, finish timestamp, transaction UUID or controller error.
2. For raw records without indexed evidence, choose **Inspect stored record**.
   Inspection parses stored XML and stages/matches evidence; it does not import
   a canonical transaction or send a controller command.
3. Choose **Review / recover** on an unresolved detail. Confirm actual financial
   evidence and historical mapping, provide the reason, and confirm additional
   independent corroboration for error 27. The original record is re-read under
   a lock and reconciled through the same worker logic. This explicit operation
   can recover one sale even when automatic import is disabled, but it does not
   override configured system/station IDs, timezone, service mode, grade/nozzle
   mapping, amount/volume or identity-conflict safeguards. Conflicting or unknown
   records remain unresolved; the screen reports the reason.
4. Choose **Review / release** on a held sale after checking the external fiscal
   service, historical tax/customer/inventory evidence and prior submissions.
   Supply the reconciliation reference and review reason. The normal station
   fiscal workers pick up the approved sale. Release is not proof of fiscal
   acceptance; review the canonical status and fiscal reference on the page.

Migration 1454 adds a station-scoped append-only application audit table for
manual inspect/recover operations, including source key, actor, reason and
result. The prior 1453 release audit remains the fiscal authorization record.
The page counts evidence details, not unique physical sales. It paginates
indexed evidence (50/page) and lists at most 20 matching unindexed raw records.
No free-form sale creation, bulk recovery/release, historical ownership rewrite,
pump reset, live buffer clear, or direct fiscal API is exposed by this page.

Manual recovery and release require separate actions. The configured station
country/transport and normal receipt/queue policy remain authoritative.

Error-27 corroboration is also mandatory at the fiscal release endpoint
(`error27Corroborated: true`) if any linked BOR detail reports that error.
The page checks linked evidence, including a different detail of the same sale.
Both administrator and manager release endpoints enforce this check server-side.

After migration 1454, execute `scripts/diagnostics/jpl-bor-manual-review-prepare.sql`
on the lab PostgreSQL database. It prepares nine exact list and manual review
statements without EXECUTE. Also run the 1453 fiscal release preparation probe.
The page and source tests do not substitute for hardware database, browser
role/CSRF, concurrent-worker and sandbox fiscal-service qualification.
