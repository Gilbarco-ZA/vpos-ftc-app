export function positiveMs(raw: string | number | undefined, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

// A compatibility setting of 5000 restores the old durable cadence.
export function heartbeatCheckpointMs(raw = process.env.VPOS_HEARTBEAT_CHECKPOINT_MS): number {
  return Math.max(5000, Math.min(30_000, positiveMs(raw, 30_000)))
}

export function forecourtConfigSyncPollMs(raw: number | string | undefined = process.env.FORECOURT_SYNC_POLL_MS): number {
  return Math.max(60_000, positiveMs(raw, 600_000))
}

export function tanzaniaDailyTotalsPollMs(raw: number | string | undefined = process.env.VPOS_TANZANIA_DAILY_TOTALS_POLL_MS): number {
  return Math.max(10_000, positiveMs(raw, 60_000))
}

export function workerHeartbeatStaleMs(name: string, baselineMs: number): number {
  switch (name) {
    case 'forecourtConfigSyncWorker':
      return Math.max(baselineMs, 3 * forecourtConfigSyncPollMs())
    case 'tanzaniaDailyTotalsWorker':
      return Math.max(baselineMs, 3 * tanzaniaDailyTotalsPollMs(), 180_000)
    case 'atgPollingWorker':
      return Math.max(baselineMs, 60_000)
    default:
      return baselineMs
  }
}

/** Cross-process readers see checkpoints, not the process-local observations. */
export function heartbeatReadMaxAgeMs(baselineMs: number, source?: 'local' | 'persisted'): number {
  return source === 'persisted' ? baselineMs + heartbeatCheckpointMs() - 5000 : baselineMs
}
