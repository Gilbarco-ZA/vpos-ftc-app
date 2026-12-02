import { shouldRunInternalFiscalizationWorkers } from '@/src/platform/config/app-config'
import { getProcessHeartbeat, invalidateProcessHeartbeat } from '@/src/shared/runtime/heartbeats'
import { forecourtConfigSyncPollMs, heartbeatReadMaxAgeMs, tanzaniaDailyTotalsPollMs, workerHeartbeatStaleMs } from '@/src/shared/runtime/heartbeat-timing'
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
    await fn?.()
    invalidateProcessHeartbeat(stationId, name)
  }

  for (const s of specs) startOne(s)

  async function monitorTick() {
    if (stopped) return
    const now = Date.now()

    for (const spec of specs) {
      const hb = await safeAsync(
        getProcessHeartbeat(stationId, spec.name),
        `inProcessRuntime.heartbeat.${spec.name}`,
      )
      if (stopped) return
      if (!hb) continue

      const startedAt = workerStartedAt.get(spec.name) ?? now
      const startupGraceMs = Math.min(30_000, spec.staleMs)
      if (now - startedAt < startupGraceMs) continue

      const last = hb.lastHeartbeatAt
        ? new Date(hb.lastHeartbeatAt).getTime()
        : 0
      // A foreign process has only a durable checkpoint. Keep its existing
      // ownership guard, with the extra checkpoint interval for remote readers.
      if (hb.pid != null && Number(hb.pid) !== process.pid &&
          last && now - last <= heartbeatReadMaxAgeMs(spec.staleMs, hb.heartbeatSource)) continue
      // Our workers must report within the original live timeout. A checkpoint
      // from an earlier start of this worker is not evidence of current liveness.
      const stale = !last || last < startedAt || now - last > spec.staleMs
      if (!stale) continue

      const allowAt = nextAllowedRestartAt.get(spec.name) ?? 0
      if (now < allowAt) continue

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
          worker: spec.name,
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
