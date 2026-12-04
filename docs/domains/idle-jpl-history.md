# R5.4 t085 — bounded idle JPL history

CPB539 t084 laboratory evidence, 2026-12-03: 60 routine FpStatus_resp_00H
records in 15 minutes; 28.983 controller flash blocks/s with FTC t084 and
Proxy t015, auto-print disabled. The FTC-stopped capture was 5.991 blocks/s.
These are diagnostic baselines, not a claim of platform acceptance.

Reference: Doms POS Protocol application-level specification
806449/04, sections 2.2.2, 3.6, 4.2–4.4, 9.1.1 and 9.2.11.
Do not distribute the specification with the application.

- Only byte-equivalent JSON payloads (same serialized content) for healthy
  unlocked idle SUBC 00 pump snapshots may skip diagnostic history, after a
  successful insert, for at most 60 seconds. Unknown top-level fields are
  not eligible. The durable last-event timestamp can reflect a checkpoint
  rather than every identical poll; live state remains independently handled.
  All status changes and other
  status variants bypass the old coarse three-second history key. Connection
  listener disposal invalidates the checkpoint. No protocol request, live
  event handling, session ownership, transaction buffer or clearing change.
- Skip projection transactions with no applicable writes; durable event
  insertion and independent live handlers remain unchanged.
- No schema, PostgreSQL settings, package manager or tmpfs paths changed.
  Volatile shared-state migration is deferred until cross-process freshness,
  suspend and native uninstall ownership are qualified.

Qualification: full lint, typecheck, tests and build; signed t085 upgrade;
four-pump idle and active state transitions including errors and reconnect;
multi-message status, supervised/unsupervised replay, sequence reuse and
clear-after-durable-capture; native suspend/resume; compare t084 and t085
15-minute NGPAT, database and event counts with same Proxy/print configuration.
No improvement in physical writes is assumed before hardware evidence.


## t086 correction (2026-12-03)

T085 observed 210 basic pump history records in 30 minutes, only four distinct per-pump hashes. `forecourt_state` was empty. Identical in-flight writes share a promise and failures permit retry. The full canonical payload hash is used; a three-second burst window applies to valid basic SUBC 00 messages not eligible for the longer healthy idle checkpoint, preserving changed status and dedicated error events. Alternate variants and malformed/unknown fields are not suppressed. No claim that the 30-minute hashes establish healthy idle flags. Corrected simulator Idle code to 02H per 806449/04 p.127. Basic status projection now uses the actual uppercase FpId, matching state enum and one upsert against the durable event ID; no schema changes. This creates missing state rows, so projection writes may offset some history savings. Qualify current status, four-pump transitions, first projection creation, delayed event ordering and transaction replay, with 15-minute comparable idle NGPAT and table counts. Do not qualify compliance based on history reduction alone.


## t087 schema-contract correction (2026-12-04)

T086 direct replacement accepted. During the 900 s idle database capture all four pumps persisted 15 identical checkpoints each (60 total vs 105 on t085); `forecourt_state` remained empty and FTC rollbacks rose to approximately 60. Migration 1050 defines `forecourt_state` with composite primary key `(station_id, fp_id)` and no `id` column. Both basic and generic upserts erroneously included `id`; removed that column and its generated UUID parameter and aligned all six bind values with the schema. The actual event UUID remains in `last_event_id`. This is a verified source/schema mismatch; capture the controller SQLSTATE and schema for hardware confirmation. No migration, JPL timing, financial persistence or PostgreSQL configuration changes. Tests check both SQL column and binding contracts. Full PostgreSQL execution and CPB539 acceptance remain required.
