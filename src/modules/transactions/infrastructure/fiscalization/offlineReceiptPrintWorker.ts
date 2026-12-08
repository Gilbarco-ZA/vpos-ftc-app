import { createWorkerDrain } from '@/src/platform/runtime/worker-drain.cjs'
import { queryAll, queryOne } from '@/src/platform/db/postgres'
import { IdlePollPolicy } from '@/src/shared/runtime/idle-poll-policy'
import { upsertProcessHeartbeat } from '@/src/shared/runtime/heartbeats'
import { getStationId } from '@/src/shared/utils/getStationId'
import { logger } from '@/src/shared/utils/logger'

import { RegisteredTanzaniaReceiptCodeUnavailableError } from '@/src/modules/tanzania-fiscal/domain/receiptVerificationPrefix'

import { enqueueAutoPrintFiscalReceipt } from './autoPrintFiscalReceipt'
import { isOfflineProxySubmission } from './proxyOfflineSubmission'

const WORKER_NAME = 'offlineReceiptPrintWorker'
const DEFAULT_POLL_MS = 2_000
const REGISTERED_CODE_RETRY_MAX_MS = 60_000

async function loadConfiguredBeforeFiscalizationCandidates(
  stationId: string,
  limit: number,
) {
  return await queryAll<{ transaction_id: string }>(
    `SELECT t.id::text AS transaction_id
       FROM transactions t
       JOIN station_settings ss ON ss.station_id = t.station_id
      WHERE t.station_id = $1::uuid
        AND t.deleted_at IS NULL
        AND t.fiscalization_reference IS NULL
        AND t.status IN ('OPEN', 'ALLOCATED', 'PENDING', 'FAILED')
        AND ss.auto_print_receipts = TRUE
        AND ss.print_receipt_order = 'before_fiscalization'
        AND NOT EXISTS (
          SELECT 1
            FROM print_jobs pj
           WHERE pj.station_id = t.station_id
             AND pj.idempotency_key = 'receipt:' || t.id::text || ':offline'
        )
      ORDER BY t.transaction_date_time ASC
      LIMIT $2`,
    [stationId, limit],
  )
}

async function loadOfflineRecoveryCandidates(stationId: string, limit: number) {
  return await queryAll<{
    transaction_id: string
    response_payload: unknown
  }>(
    `SELECT t.id::text AS transaction_id,
            fe.response_payload
       FROM transactions t
       JOIN fuel_stations fs ON fs.id = t.station_id
       JOIN station_settings ss ON ss.station_id = t.station_id
       JOIN LATERAL (
         SELECT event.response_payload
           FROM fiscalization_events event
          WHERE event.station_id = t.station_id
            AND event.transaction_id = t.id
            AND event.transport = 'proxy'
            AND event.status = 'PENDING'
          ORDER BY event.occurred_at DESC, event.created_at DESC
          LIMIT 1
       ) fe ON TRUE
      WHERE t.station_id = $1
        AND t.deleted_at IS NULL
        AND t.status = 'FISCALIZING'
        AND ss.auto_print_receipts = TRUE
        AND UPPER(BTRIM(COALESCE(fs.country, ''))) IN (
          'TZ',
          'TZA',
          'TANZANIA',
          'UNITED REPUBLIC OF TANZANIA'
        )
        AND NOT EXISTS (
          SELECT 1
            FROM print_jobs pj
           WHERE pj.station_id = t.station_id
             AND pj.idempotency_key = 'receipt:' || t.id::text || ':offline'
        )
      ORDER BY t.updated_at ASC
      LIMIT $2`,
    [stationId, limit],
  )
}

export function startOfflineReceiptPrintWorker(opts?: {
  pollMs?: number
  batchSize?: number
}) {
  const stationId = getStationId()
  const pollMs = opts?.pollMs ?? DEFAULT_POLL_MS
  const batchSize = Math.max(1, opts?.batchSize ?? 20)
  let stopped = false
  const drain = createWorkerDrain()
  let tickInFlight = false
  const beforeRetry = new IdlePollPolicy(pollMs, REGISTERED_CODE_RETRY_MAX_MS)
  let beforeBlockedError: string | null = null

  async function tick() {
    if (stopped || tickInFlight) return
    tickInFlight = true
    let beforeMatched = 0
    let recoveryMatched = 0
    let enqueued = 0

    try {
      // Read the current setting once per tick, without caching it. Both
      // candidate queries still enforce auto_print_receipts in SQL, so a
      // setting changed after this read cannot bypass their eligibility guards.
      const settings = await queryOne<{ auto_print_receipts: boolean }>(
        'SELECT auto_print_receipts FROM station_settings WHERE station_id = $1',
        [stationId],
      )
      const autoPrintEnabled = settings?.auto_print_receipts === true
      if (!autoPrintEnabled) {
        beforeRetry.reset()
        beforeBlockedError = null
      }

      // A missing registered code is a station-level prerequisite, not a
      // successful receipt. Retry the before-fiscalization phase with a bounded
      // delay while continuing independent offline recovery and heartbeats.
      if (autoPrintEnabled && beforeRetry.ready()) {
        try {
          const beforeCandidates =
            await loadConfiguredBeforeFiscalizationCandidates(stationId, batchSize)
          for (const candidate of beforeCandidates) {
            beforeMatched += 1
            const result = await enqueueAutoPrintFiscalReceipt({
              stationId,
              transactionId: candidate.transaction_id,
              offlinePrint: true,
              phase: 'before_fiscalization',
            })
            if (result.enqueued) enqueued += 1
          }
          if (beforeBlockedError !== null) {
            logger.info(`[${WORKER_NAME}]`, {
              msg: 'before-fiscalization receipt retry cleared',
            })
          }
          beforeBlockedError = null
          beforeRetry.reset()
        } catch (error: unknown) {
          if (!(error instanceof RegisteredTanzaniaReceiptCodeUnavailableError)) {
            throw error
          }
          beforeBlockedError = error.message
          beforeRetry.completed(false)
          logger.error(`[${WORKER_NAME}]`, {
            msg: 'before-fiscalization receipt deferred',
            error: beforeBlockedError,
            retryDelayMs: beforeRetry.delayMs,
          })
        }
      }

      const recoveryCandidates = autoPrintEnabled
        ? await loadOfflineRecoveryCandidates(stationId, batchSize)
        : []
      for (const candidate of recoveryCandidates) {
        if (!isOfflineProxySubmission(candidate.response_payload)) continue
        recoveryMatched += 1
        const result = await enqueueAutoPrintFiscalReceipt({
          stationId,
          transactionId: candidate.transaction_id,
          offlinePrint: true,
          phase: 'offline_recovery',
        })
        if (result.enqueued) enqueued += 1
      }

      await upsertProcessHeartbeat({
        stationId,
        processName: WORKER_NAME,
        pid: process.pid,
        status: 'running',
        connected: beforeBlockedError === null,
        metrics: {
          pollMs,
          batchSize,
          beforeMatched,
          recoveryMatched,
          enqueued,
          beforeReceiptRetryDelayMs: beforeBlockedError === null ? 0 : beforeRetry.delayMs,
        },
        lastError: beforeBlockedError,
      })
    } catch (error: any) {
      logger.error(`[${WORKER_NAME}]`, {
        msg: 'tick failed',
        error: String(error?.stack || error?.message || error),
      })
      await upsertProcessHeartbeat({
        stationId,
        processName: WORKER_NAME,
        pid: process.pid,
        status: 'running',
        connected: false,
        metrics: {
          pollMs,
          batchSize,
          beforeMatched,
          recoveryMatched,
          enqueued,
        },
        lastError: String(error?.message || error),
      }).catch(() => {})
    } finally {
      tickInFlight = false
    }
  }

  const timer = setInterval(() => drain.track(tick()).catch(() => {}), pollMs)
  timer.unref?.()
  void drain.track(tick()).catch(() => {})

  return async () => {
    stopped = true
    clearInterval(timer)
    await drain.stop()
  }
}
