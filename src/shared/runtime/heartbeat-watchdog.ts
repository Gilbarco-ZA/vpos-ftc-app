type WatchdogHeartbeat = {
  pid?: number | null
  lastHeartbeatAt: string
  heartbeatSource?: 'local' | 'persisted'
}

export type HeartbeatAssessment = {
  stale: boolean
  reason: 'startup_grace' | 'fresh' | 'foreign_fresh' | 'missing' | 'invalid_timestamp' | 'previous_generation' | 'expired'
  ageMs: number | null
  thresholdMs: number
}

export function assessWorkerHeartbeat(input: {
  heartbeat: WatchdogHeartbeat | null
  now: number
  startedAt: number
  staleMs: number
  checkpointAllowanceMs: number
  ownerPid: number
}): HeartbeatAssessment {
  const { heartbeat, now, startedAt, staleMs, checkpointAllowanceMs, ownerPid } = input
  const thresholdMs = staleMs + (heartbeat?.heartbeatSource === 'persisted' ? checkpointAllowanceMs : 0)
  const last = heartbeat ? new Date(heartbeat.lastHeartbeatAt).getTime() : NaN
  const ageMs = Number.isFinite(last) ? now - last : null
  if (now - startedAt < Math.min(30_000, staleMs)) {
    return { stale: false, reason: 'startup_grace', ageMs, thresholdMs }
  }
  if (!heartbeat) return { stale: true, reason: 'missing', ageMs, thresholdMs }
  if (ageMs === null) return { stale: true, reason: 'invalid_timestamp', ageMs, thresholdMs }
  if (heartbeat.pid != null && Number(heartbeat.pid) !== ownerPid && ageMs <= thresholdMs) {
    return { stale: false, reason: 'foreign_fresh', ageMs, thresholdMs }
  }
  if (last < startedAt) return { stale: true, reason: 'previous_generation', ageMs, thresholdMs }
  if (ageMs > thresholdMs) return { stale: true, reason: 'expired', ageMs, thresholdMs }
  return { stale: false, reason: 'fresh', ageMs, thresholdMs }
}

export function isHeartbeatDatabasePressured(pool: {
  totalCount: number
  idleCount: number
  waitingCount: number
  max: number
}): boolean {
  return pool.waitingCount > 0 ||
    (pool.totalCount > 0 && pool.idleCount === 0 && pool.totalCount >= pool.max)
}

/** Two consecutive unpressured stale readings are required for a restart.
 * Database failures or pressure interrupt confirmation, not heartbeat freshness.
 */
export class HeartbeatRestartConfirmation {
  private readonly suspects = new Set<string>()
  private readonly pressureDeferred = new Set<string>()

  observe(name: string, stale: boolean, pressured: boolean): 'healthy' | 'suspect' | 'deferred' | 'still_deferred' | 'restart' {
    if (!stale) {
      this.clear(name)
      return 'healthy'
    }
    if (pressured) {
      this.suspects.delete(name)
      const alreadyDeferred = this.pressureDeferred.has(name)
      this.pressureDeferred.add(name)
      return alreadyDeferred ? 'still_deferred' : 'deferred'
    }
    this.pressureDeferred.delete(name)
    if (this.suspects.has(name)) return 'restart'
    this.suspects.add(name)
    return 'suspect'
  }

  clear(name: string) {
    this.suspects.delete(name)
    this.pressureDeferred.delete(name)
  }
}
