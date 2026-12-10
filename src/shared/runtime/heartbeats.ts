import { query, queryAll, queryOne } from '@/src/platform/db/postgres'

import { heartbeatCheckpointMs } from './heartbeat-timing'
import { HeartbeatWritePolicy } from './heartbeat-write-policy'
import {
  HeartbeatCheckpointBatcher,
  buildHeartbeatCheckpointBatch,
  canBatchHeartbeatCheckpoint,
  type HeartbeatCheckpointRow,
} from './heartbeat-checkpoint-batch'

export type ProcessHeartbeat = {
  stationId: string
  processName: string
  pid?: number | null
  status: string
  connected: boolean
  metrics: unknown
  lastError?: string | null
  restartCount: number
  lastHeartbeatAt: string
  // Same-process readers may see a newer observation than the durable checkpoint.
  lastPersistedHeartbeatAt?: string
  heartbeatSource?: 'local' | 'persisted'
}

type PersistedHeartbeat = ProcessHeartbeat & { checkpoint: string }

declare global {
  var __vposHeartbeatWritePolicy: HeartbeatWritePolicy<ProcessHeartbeat> | undefined
  var __vposHeartbeatCheckpointBatcher: HeartbeatCheckpointBatcher | undefined
  var __vposHeartbeatCheckpointStopping: boolean | undefined
}

const heartbeatWrites = (globalThis.__vposHeartbeatWritePolicy ??=
  new HeartbeatWritePolicy<ProcessHeartbeat>(heartbeatCheckpointMs()))

function getHeartbeatCheckpointBatcher() {
  return (globalThis.__vposHeartbeatCheckpointBatcher ??= new HeartbeatCheckpointBatcher(
    async rows => {
      const { sql, params } = buildHeartbeatCheckpointBatch(rows)
      return await queryAll<HeartbeatCheckpointRow>(sql, params)
    },
    () => globalThis.__vposLifecycleSuspending === true,
  ))
}

// Include pending collection work in lifecycle readiness as well as the
// existing PostgreSQL pool diagnostics, which see only dispatched queries.
export function getHeartbeatCheckpointBatchDiagnostics() {
  return getHeartbeatCheckpointBatcher().diagnostics()
}

export function beginHeartbeatCheckpointDrain() {
  globalThis.__vposHeartbeatCheckpointStopping = true
  globalThis.__vposHeartbeatCheckpointBatcher?.flush()
}

export async function drainHeartbeatCheckpoints() {
  await globalThis.__vposHeartbeatCheckpointBatcher?.drain()
}

function heartbeatKey(stationId: string, processName: string) {
  return JSON.stringify([stationId, processName])
}

function heartbeatSignature(row: ProcessHeartbeat) {
  return JSON.stringify([
    row.pid ?? null, row.status, row.connected, row.lastError ?? null, row.restartCount,
  ])
}

function observedHeartbeat(row: PersistedHeartbeat): ProcessHeartbeat {
  const { checkpoint, ...persisted } = row
  const observed = heartbeatWrites.observation(
    heartbeatKey(row.stationId, row.processName), checkpoint, heartbeatSignature(row),
  )
  return {
    ...persisted,
    ...(observed ?? {}),
    lastPersistedHeartbeatAt: persisted.lastHeartbeatAt,
    heartbeatSource: observed ? 'local' : 'persisted',
  }
}

export function invalidateProcessHeartbeat(stationId: string, processName: string) {
  heartbeatWrites.invalidate(heartbeatKey(stationId, processName))
}

export async function upsertProcessHeartbeat(input: {
  stationId: string
  processName: string
  pid?: number | null
  status?: string
  connected?: boolean
  metrics?: unknown
  lastError?: string | null
  restartCount?: number
}) {
  const {
    stationId,
    processName,
    pid = null,
    status = 'unknown',
    connected = false,
    metrics = {},
    lastError = null,
    restartCount = 0,
  } = input

  const observation: ProcessHeartbeat = {
    stationId, processName, pid, status, connected, metrics, lastError, restartCount,
    lastHeartbeatAt: new Date().toISOString(),
  }
  // Metrics may include timestamps or counters; sample them periodically on disk.
  // Significant state transitions still persist immediately.
  await heartbeatWrites.write(
    heartbeatKey(stationId, processName),
    heartbeatSignature(observation),
    async routine => {
      const checkpoint = { stationId, processName, pid, status, connected, metrics, lastError, restartCount }
      if (canBatchHeartbeatCheckpoint(checkpoint, {
        routine,
        hosted: process.env.VPOS_MANAGED_BY_START_SH === '1',
        enabled: process.env.VPOS_HEARTBEAT_BATCH_ENABLED !== '0',
        checkpointMs: heartbeatCheckpointMs(),
        suspending: globalThis.__vposLifecycleSuspending === true ||
          globalThis.__vposHeartbeatCheckpointStopping === true,
      })) {
        return await getHeartbeatCheckpointBatcher().enqueue(checkpoint)
      }
      const row = await queryOne<{ checkpoint: string }>(
        `INSERT INTO process_heartbeats
           (station_id, process_name, pid, status, connected, metrics, last_error, restart_count, last_heartbeat_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW())
         ON CONFLICT (station_id, process_name)
         DO UPDATE SET
           pid = EXCLUDED.pid,
           status = EXCLUDED.status,
           connected = EXCLUDED.connected,
           metrics = EXCLUDED.metrics,
           last_error = EXCLUDED.last_error,
           restart_count = EXCLUDED.restart_count,
           last_heartbeat_at = NOW(),
           updated_at = NOW()
         RETURNING last_heartbeat_at::text AS checkpoint`,
        [stationId, processName, pid, status, connected, metrics, lastError, restartCount],
      )
      if (!row?.checkpoint) throw new Error('Heartbeat checkpoint was not returned')
      return row.checkpoint
    },
    observation,
  )
}

const HEARTBEAT_COLUMNS = `station_id as "stationId",
            process_name as "processName",
            pid,
            status,
            connected,
            metrics,
            last_error as "lastError",
            restart_count as "restartCount",
            last_heartbeat_at as "lastHeartbeatAt",
            last_heartbeat_at::text AS checkpoint`

export async function getProcessHeartbeat(
  stationId: string,
  processName: string,
) {
  const row = await queryOne<PersistedHeartbeat>(
    `SELECT ${HEARTBEAT_COLUMNS}
       FROM process_heartbeats
      WHERE station_id = $1 AND process_name = $2`,
    [stationId, processName],
  )
  return row ? observedHeartbeat(row) : null
}

export async function getAllProcessHeartbeats(
  stationId: string,
): Promise<ProcessHeartbeat[]> {
  const rows = await queryAll<PersistedHeartbeat>(
    `SELECT ${HEARTBEAT_COLUMNS}
       FROM process_heartbeats
      WHERE station_id = $1`,
    [stationId],
  )
  return rows.map(observedHeartbeat)
}

export async function clearProcessErrors(stationId: string) {
  await query(
    `UPDATE process_heartbeats
        SET last_error = NULL,
            updated_at = NOW()
      WHERE station_id = $1`,
    [stationId],
  )
  heartbeatWrites.invalidateStation(stationId)
}
