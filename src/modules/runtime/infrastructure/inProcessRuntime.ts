import { shouldRunInternalFiscalizationWorkers } from '@/src/platform/config/app-config'
import { getPostgresPoolDiagnostics } from '@/src/platform/db/postgres'
import { getAllProcessHeartbeats, getProcessHeartbeat, invalidateProcessHeartbeat } from '@/src/shared/runtime/heartbeats'
import { forecourtConfigSyncPollMs, heartbeatCheckpointMs, tanzaniaDailyTotalsPollMs, workerHeartbeatStaleMs } from '@/src/shared/runtime/heartbeat-timing'
import { assessWorkerHeartbeat, HeartbeatRestartConfirmation, isHeartbeatDatabasePressured } from '@/src/shared/runtime/heartbeat-watchdog'
import { kvSet } from '@/src/shared/storage/stationKv'
import { logger } from '@/src/shared/utils/logger'
import { safeAsync } from '@/src/shared/utils/safeAsync'
import { serializeError } from '@/src/shared/utils/serializeError'

import { getFuelPricePollingSettings } from '@/src/modules/forecourt/application/fuelPricePollingSettings'
import { startAtgPollingWorker } from '@/src/modules/forecourt/infrastructure/atgPollingWorker'
import { pollFuelPriceChangesOnce } from '@/src/modules/forecourt/infrastructure/fuelPriceChangeWorker'
import { startForecourtConfigSyncWorker } from '@/src/modules/forecourt/infrastructure/configSync/worker'
import { startPosCommandsWorker } from '@/src/modules/pos/infrastructure/posCommandsWorker'
import { startPrinterConnectivityWorker } from '@/src/modules/printing/infrastructure/printerConnectivityWorker'
import { startPrintJobsWorker } from '@/src/modules/printing/infrastructure/printJobsWorker'
import { startReportQueueWorker } from '@/src/modules/reports/infrastructure/reportQueueWorker'
import {
  startArchiveBusListener,
  startFiscalBusListener,
  startPosBusListener,
} from '@/src/modules/runtime/infrastructure/busListeners'
// import { startSupervisorMonitorWorker } from '@/src/modules/runtime/infrastructure/supervisorMonitorWorker'
import { startTanzaniaDailyTotalsWorker } from '@/src/modules/tanzania-fiscal/infrastructure/proxyDailyTotalsWorker'
import { publishLatestTanzaniaTankInventories } from '@/src/modules/tanzania-fiscal/infrastructure/proxyTankInventories'
import { startOfflineReceiptPrintWorker } from '@/src/modules/transactions/infrastructure/fiscalization/offlineReceiptPrintWorker'
import { startTransactionQueueWorker } from '@/src/modules/transactions/infrastructure/fiscalization/transactionQueueWorker'

type StopFn = () => void | Promise<void>
type StopHandle = { stop: StopFn } | StopFn | null | undefined

function toStopFn(h: StopHandle): StopFn {
  if (!h) return () => {}
  if (typeof h === 'function') return h
  if (typeof h.stop === 'function') return () => h.stop()
  return () => {}
}

type WorkerSpec = {
  name: string
  start: () => StopHandle
  staleMs: number
  backoffMs: number
}

export function startInProcessRuntime(
  stationId: string,
  opts?: { monitorMs?: number },
) {
  const monitorMs = opts?.monitorMs ?? 10_000
  const dailyTotalsPollMs = tanzaniaDailyTotalsPollMs()
  const configSyncPollMs = forecourtConfigSyncPollMs()

  startPosBusListener()
  startFiscalBusListener()
  startArchiveBusListener()

  let stopped = false
  const stopFns = new Map<string, StopFn>()
  const restartCounts = new Map<string, number>()
  const nextAllowedRestartAt = new Map<string, number>()
  const workerStartedAt = new Map<string, number>()
  const restartConfirmation = new HeartbeatRestartConfirmation()

  const specs: WorkerSpec[] = [
    {
      name: 'posCommandsWorker',
      start: () => startPosCommandsWorker(),
      staleMs: 20_000,
      backoffMs: 2_000,
    },
    {
      name: 'printJobsWorker',
      start: () => startPrintJobsWorker(),
      staleMs: 25_000,
      backoffMs: 3_000,
    },
    {
      name: 'printerConnectivityWorker',
      start: () => startPrinterConnectivityWorker(),
      staleMs: 25_000,
      backoffMs: 3_000,
    },
    {
      name: 'reportQueueWorker',
      start: () => startReportQueueWorker(),
      staleMs: 25_000,
      backoffMs: 3_000,
    },
    {
      // Proxy fiscalization also depends on this worker when receipts are
      // configured to print before fiscalization. Do not hide it behind the
      // local/internal fiscalization-worker switch.
      name: 'offlineReceiptPrintWorker',
      start: () => startOfflineReceiptPrintWorker(),
      staleMs: 25_000,
      backoffMs: 3_000,
    },
    ...(shouldRunInternalFiscalizationWorkers()
      ? [
          {
            name: 'transactionQueueWorker',
            start: () => startTransactionQueueWorker(),
            staleMs: 25_000,
            backoffMs: 3_000,
          },
        ]
      : []),
    {
      name: 'tanzaniaDailyTotalsWorker',
      start: () =>
        startTanzaniaDailyTotalsWorker({
          stationId,
          pollMs: dailyTotalsPollMs,
        }),
      staleMs: Math.max(180_000, dailyTotalsPollMs * 3),
      backoffMs: 10_000,
    },
    {
      name: 'atgPollingWorker',
      start: () =>
        startAtgPollingWorker({
          stationId,
          publishSnapshot: publishLatestTanzaniaTankInventories,
          getFuelPricePollingSettings,
          pollFuelPriceChanges: pollFuelPriceChangesOnce,
        }),
      staleMs: 60_000,
      backoffMs: 5_000,
    },
    {
      name: 'forecourtConfigSyncWorker',
      start: () => startForecourtConfigSyncWorker({ pollMs: configSyncPollMs }),
      staleMs: workerHeartbeatStaleMs('forecourtConfigSyncWorker', 60_000),
      backoffMs: 5_000,
    },
  ]

  function startOne(spec: WorkerSpec) {
    try {
      restartConfirmation.clear(spec.name)
      invalidateProcessHeartbeat(stationId, spec.name)
      workerStartedAt.set(spec.name, Date.now())
      const h = spec.start()
      stopFns.set(spec.name, toStopFn(h))
    } catch (e: any) {
      logger.error('[inProcessRuntime]', {
        msg: 'worker start failed',
        worker: spec.name,
        error: serializeError(e),
      })
      kvSet(stationId, 'vpos.runtime.lastError', {
        worker: spec.name,
        error: String(e?.message || e),
        at: new Date().toISOString(),
      }).catch(() => {})
      stopFns.set(spec.name, () => {})
    }
  }

  async function stopOne(name: string) {
    const fn = stopFns.get(name)
    stopFns.delete(name)
    workerStartedAt.delete(name)
    restartConfirmation.clear(name)
    await fn?.()
    invalidateProcessHeartbeat(stationId, name)
  }

  for (const s of specs) startOne(s)

  async function monitorTick() {
    if (stopped) return
    // One station-scoped read in the healthy path. An empty result is not
    // a database failure; a failed batch must interrupt all confirmations.
    const rows = await safeAsync(
      getAllProcessHeartbeats(stationId), 'inProcessRuntime.heartbeats',
    )
    if (stopped) return
    if (!rows) {
      for (const spec of specs) restartConfirmation.clear(spec.name)
      return
    }
    const byName = new Map(rows.map(row => [row.processName, row]))
    for (const spec of specs) {
      let hb = byName.get(spec.name) ?? null
      let now = Date.now()
      const startedAt = workerStartedAt.get(spec.name)
      if (startedAt == null) continue
      let assessment = assessWorkerHeartbeat({
        heartbeat: hb,
        now,
        startedAt,
        staleMs: spec.staleMs,
        checkpointAllowanceMs: heartbeatCheckpointMs() - 5000,
        ownerPid: process.pid,
      })
      let pool = getPostgresPoolDiagnostics()
      const decision = restartConfirmation.observe(
        spec.name, assessment.stale, isHeartbeatDatabasePressured(pool),
      )
      const restartEvidence = () => ({
        worker: spec.name,
        heartbeatSource: hb?.heartbeatSource ?? 'unavailable',
        heartbeatAgeMs: assessment.ageMs,
        thresholdMs: assessment.thresholdMs,
        reason: assessment.reason,
      })
      if (decision === 'deferred') {
        logger.warn('[inProcessRuntime]', {
          msg: 'Heartbeat stale; restart deferred by database pressure',
          ...restartEvidence(),
          pool,
        })
      }
      if (decision !== 'restart') continue

      const allowAt = nextAllowedRestartAt.get(spec.name) ?? 0
      if (now < allowAt) continue

      // A batch can age while another worker is draining. Never restart
      // on its snapshot alone: re-read just the suspect immediately before stop.
      const latest = await safeAsync(
        getProcessHeartbeat(stationId, spec.name).then(row => ({ row })),
        `inProcessRuntime.confirmHeartbeat.${spec.name}`,
      )
      if (stopped) return
      if (!latest || workerStartedAt.get(spec.name) !== startedAt) {
        restartConfirmation.clear(spec.name)
        continue
      }
      hb = latest.row
      now = Date.now()
      assessment = assessWorkerHeartbeat({
        heartbeat: hb,
        now,
        startedAt,
        staleMs: spec.staleMs,
        checkpointAllowanceMs: heartbeatCheckpointMs() - 5000,
        ownerPid: process.pid,
      })
      pool = getPostgresPoolDiagnostics()
      if (!assessment.stale || isHeartbeatDatabasePressured(pool)) {
        restartConfirmation.observe(spec.name, assessment.stale, isHeartbeatDatabasePressured(pool))
        continue
      }
      const evidence = restartEvidence()

      logger.warn('[inProcessRuntime]', {
        msg: 'Heartbeat stale; restarting',
        ...evidence,
        pool,
      })
      await stopOne(spec.name)
      if (stopped) return

      const count = (restartCounts.get(spec.name) ?? 0) + 1
      restartCounts.set(spec.name, count)

      const backoff = Math.min(
        60_000,
        spec.backoffMs * Math.pow(2, Math.max(0, count - 1)),
      )
      nextAllowedRestartAt.set(spec.name, now + backoff)

      await safeAsync(
        kvSet(stationId, 'vpos.runtime.lastError', {
          ...evidence,
          restartCount: count,
          error: `Heartbeat stale; restarting (count=${count}, backoffMs=${backoff})`,
          at: new Date().toISOString(),
        }),
        `inProcessRuntime.staleRestart.${spec.name}`,
      )

      if (stopped) return
      startOne(spec)
    }
  }

  let monitorInFlight: Promise<void | null> | null = null
  const monitorTimer = setInterval(() => {
    if (stopped || monitorInFlight) return
    const pending = safeAsync(monitorTick(), 'inProcessRuntime.monitorTick')
    monitorInFlight = pending
    void pending.then(() => {
      if (monitorInFlight === pending) monitorInFlight = null
    })
  }, monitorMs)

  return {
    stop: async () => {
      stopped = true
      clearInterval(monitorTimer)
      const pendingMonitor = monitorInFlight
      const results = await Promise.allSettled(
        Array.from(stopFns.keys(), (name) => stopOne(name)),
      )
      const monitorResult = await pendingMonitor
      if (results.some((result) => result.status === 'rejected') ||
          (pendingMonitor && monitorResult === null)) {
        throw new Error('in-process runtime worker or monitor stop failed')
      }
    },
  }
}
