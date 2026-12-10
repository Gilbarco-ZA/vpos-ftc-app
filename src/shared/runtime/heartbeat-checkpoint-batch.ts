// Only routine, already-backed process heartbeat checkpoints use this queue.
// It never schedules a recurring heartbeat or manufactures observations.
export const HEARTBEAT_BATCH_WINDOW_MS = 100
export const HEARTBEAT_BATCH_MAX_ROWS = 32

export type HeartbeatCheckpointInput = {
  stationId: string
  processName: string
  pid: number | null
  status: string
  connected: boolean
  metrics: unknown
  lastError: string | null
  restartCount: number
}

export function heartbeatCheckpointKey(stationId: string, processName: string) {
  return JSON.stringify([stationId, processName])
}

export function canBatchHeartbeatCheckpoint(input: HeartbeatCheckpointInput, options: {
  routine: boolean
  hosted: boolean
  enabled: boolean
  checkpointMs: number
  suspending: boolean
}): boolean {
  // Noncanonical station IDs retain the original single-row SQL path;
  // PostgreSQL returns UUIDs in canonical lower-case form.
  const canonicalStation = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.stationId)
  const healthy = input.connected && input.lastError === null &&
    ['running', 'idle', 'ok'].includes(input.status.toLowerCase())
  const reportedError = input.metrics !== null && typeof input.metrics === 'object' &&
    'lastError' in input.metrics && Boolean(input.metrics.lastError)
  return options.routine && options.hosted && options.enabled &&
    options.checkpointMs > 5000 && !options.suspending &&
    canonicalStation && healthy && !reportedError
}

export type HeartbeatCheckpointRow = {
  stationId: string
  processName: string
  checkpoint: string
}

export function buildHeartbeatCheckpointBatch(rows: readonly HeartbeatCheckpointInput[]) {
  if (rows.length < 1 || rows.length > HEARTBEAT_BATCH_MAX_ROWS)
    throw new Error('Invalid heartbeat checkpoint batch size')
  const params: unknown[] = []
  const keys = new Set<string>()
  const values = rows.map(row => {
    const key = heartbeatCheckpointKey(row.stationId, row.processName)
    if (keys.has(key)) throw new Error('Duplicate heartbeat checkpoint key')
    keys.add(key)
    const i = params.length
    params.push(row.stationId, row.processName, row.pid, row.status,
      row.connected, row.metrics, row.lastError, row.restartCount)
    return `($${i + 1}::uuid,$${i + 2}::text,$${i + 3}::integer,$${i + 4}::text,$${i + 5}::boolean,$${i + 6}::jsonb,$${i + 7}::text,$${i + 8}::integer,NOW())`
  })
  // Same columns, conflict key, and database timestamps as the existing
  // single-row upsert. No statement is retried or acknowledged on failure.
  const sql = `INSERT INTO process_heartbeats
    (station_id, process_name, pid, status, connected, metrics, last_error, restart_count, last_heartbeat_at)
    VALUES ${values.join(', ')}
    ON CONFLICT (station_id, process_name) DO UPDATE SET
      pid = EXCLUDED.pid,
      status = EXCLUDED.status,
      connected = EXCLUDED.connected,
      metrics = EXCLUDED.metrics,
      last_error = EXCLUDED.last_error,
      restart_count = EXCLUDED.restart_count,
      last_heartbeat_at = NOW(),
      updated_at = NOW()
    RETURNING station_id::text AS "stationId", process_name AS "processName",
      last_heartbeat_at::text AS checkpoint`
  return { sql, params }
}

type Pending = {
  input: HeartbeatCheckpointInput
  resolve: (checkpoint: string) => void
  reject: (error: unknown) => void
}

export class HeartbeatCheckpointBatcher {
  private readonly pending = new Map<string, Pending>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly inFlight = new Set<Promise<void>>()
  private active = 0
  private batches = 0
  private committedBatches = 0
  private committedRows = 0
  private largestBatch = 0
  private failedBatches = 0
  private failedDuringSuspend = 0

  constructor(
    private readonly persist: (rows: readonly HeartbeatCheckpointInput[]) => Promise<readonly HeartbeatCheckpointRow[]>,
    private readonly isSuspending: () => boolean,
    private readonly windowMs = HEARTBEAT_BATCH_WINDOW_MS,
  ) {}

  enqueue(input: HeartbeatCheckpointInput): Promise<string> {
    const key = heartbeatCheckpointKey(input.stationId, input.processName)
    // HeartbeatWritePolicy already serializes each key. Reject rather than
    // silently replace a caller if that invariant is ever violated.
    if (this.pending.has(key)) return Promise.reject(new Error('Duplicate pending heartbeat checkpoint'))
    return new Promise((resolve, reject) => {
      this.pending.set(key, { input, resolve, reject })
      // Fixed collection window, not a sliding debounce. The queue is bounded
      // and does not wait for unrelated or slow workers to produce a sample.
      if (this.pending.size >= HEARTBEAT_BATCH_MAX_ROWS || this.isSuspending()) {
        this.flush()
      } else if (!this.timer) {
        this.timer = setTimeout(() => this.flush(), this.windowMs)
      }
    })
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.pending.size === 0) return
    const jobs = [...this.pending.entries()]
    this.pending.clear()
    this.active++
    this.batches++
    this.largestBatch = Math.max(this.largestBatch, jobs.length)
    const work = this.commit(jobs)
    this.inFlight.add(work)
    void work.then(() => this.inFlight.delete(work), () => this.inFlight.delete(work))
  }

  async drain(): Promise<void> {
    this.flush()
    await Promise.all([...this.inFlight])
  }

  private async commit(jobs: Array<[string, Pending]>): Promise<void> {
    try {
      const rows = await this.persist(jobs.map(([, job]) => job.input))
      const byKey = new Map(rows.map(row => [
        heartbeatCheckpointKey(row.stationId, row.processName), row.checkpoint,
      ]))
      if (rows.length !== jobs.length || byKey.size !== jobs.length ||
          jobs.some(([key]) => typeof byKey.get(key) !== 'string' || !byKey.get(key)))
        throw new Error('Incomplete heartbeat checkpoint batch result')
      // PostgreSQL does not promise RETURNING order. Resolve only after the
      // complete result has been validated, using the station/process key.
      this.committedBatches++
      this.committedRows += jobs.length
      for (const [key, job] of jobs) job.resolve(byKey.get(key)!)
    } catch (error) {
      this.failedBatches++
      if (this.isSuspending()) this.failedDuringSuspend++
      for (const [, job] of jobs) job.reject(error)
    } finally {
      this.active--
    }
  }

  diagnostics() {
    return {
      active: this.active,
      queued: this.pending.size,
      failed: this.failedDuringSuspend,
      batches: this.batches,
      committedBatches: this.committedBatches,
      committedRows: this.committedRows,
      avoidedStatements: this.committedRows - this.committedBatches,
      largestBatch: this.largestBatch,
      failedBatches: this.failedBatches,
    }
  }
}
