import { createWorkerDrain } from '@/src/platform/runtime/worker-drain.cjs'
import type {
  PosCommand,
  PosCommandResult,
} from '@/src/platform/integrations/jpl/types'

import {
  getPostgresPoolDiagnostics,
  query,
  queryAll,
} from '@/src/platform/db/postgres'
import { sendPosCommand } from '@/src/platform/integrations/posGateway'
import { advisoryUnlock, tryAdvisoryLock } from '@/src/shared/db/locks'
import { IdlePollPolicy } from '@/src/shared/runtime/idle-poll-policy'
import { upsertProcessHeartbeat } from '@/src/shared/runtime/heartbeats'
import { getStationId } from '@/src/shared/utils/getStationId'
import { logger } from '@/src/shared/utils/logger'
import { serializeError } from '@/src/shared/utils/serializeError'

const WORKER_NAME = 'posCommandsWorker'
const DEFAULT_POLL_MS = 500
const HEARTBEAT_MS = 5_000

let started = false
let stopRequested = false
let loopTimer: NodeJS.Timeout | null = null
let heartbeatTimer: NodeJS.Timeout | null = null
let controller: { stop: () => Promise<void> } | null = null
let loopInFlight = false
let heartbeatInFlight = false

type PosCommandRow = {
  id: string
  station_id: string
  command: string
  payload: any
}

async function fetchNextBatch(limit = 10): Promise<PosCommandRow[]> {
  // Claim rows using SKIP LOCKED for safe concurrency if multiple worker processes exist.
  return await queryAll<PosCommandRow>(
    `WITH claimed AS (
			SELECT id
			  FROM pos_commands
			 WHERE status = 'PENDING'
			 ORDER BY requested_at ASC
			 FOR UPDATE SKIP LOCKED
			 LIMIT $1
		)
		UPDATE pos_commands pc
		   SET status = 'SENT', updated_at = NOW()
		  FROM claimed
		 WHERE pc.id = claimed.id
		RETURNING pc.id, pc.station_id, pc.command, pc.payload`,
    [limit],
  )
}

async function storeResult(commandId: string, result: PosCommandResult) {
  const status = result.ok ? 'COMPLETED' : 'FAILED'
  await query(
    `UPDATE pos_command_results
		   SET status = $2,
		       result_json = $3,
		       received_at = NOW(),
		       updated_at = NOW()
		 WHERE command_id = $1`,
    [commandId, status, result as any],
  )
  await query(
    `UPDATE pos_commands
		   SET status = $2,
		       updated_at = NOW()
		 WHERE id = $1`,
    [commandId, status],
  )
}

async function processOne(row: PosCommandRow) {
  let result: PosCommandResult
  try {
    const cmd: PosCommand = {
      type: row.command as any,
      payload: row.payload ?? {},
    }
    result = await sendPosCommand(row.station_id, cmd)
  } catch (e: any) {
    result = {
      ok: false,
      accepted: false,
      message: e?.message ?? 'DOMS command failed',
    }
  }
  await storeResult(row.id, result)

  // per-station heartbeat update (best effort)
  await upsertProcessHeartbeat({
    stationId: row.station_id,
    processName: WORKER_NAME,
    pid: process.pid,
    status: 'running',
    connected: true,
    metrics: { lastCommandId: row.id, lastCommandAt: new Date().toISOString() },
    lastError: result.ok ? null : (result.message ?? 'Command failed'),
  })
}

async function heartbeatAllStations() {
  // Light-weight heartbeat for stations that have ever had a worker heartbeat row.
  // We avoid scanning stations every time.
  const stations = await queryAll<{ station_id: string }>(
    `SELECT DISTINCT station_id FROM process_heartbeats WHERE process_name = $1`,
    [WORKER_NAME],
  )
  await Promise.all(
    Array.from(new Set([getStationId(), ...stations.map((s) => s.station_id)])).map((stationId) =>
      upsertProcessHeartbeat({
        stationId,
        processName: WORKER_NAME,
        pid: process.pid,
        status: 'running',
        connected: true,
        metrics: { heartbeat: true },
        lastError: null,
      }),
    ),
  )
}

const shouldYieldToForegroundDatabaseWork = () => {
  const pool = getPostgresPoolDiagnostics()
  if (pool.totalCount === 0) return false
  return (
    pool.waitingCount > 0 ||
    (pool.idleCount === 0 && pool.totalCount >= pool.max)
  )
}

async function workerLoop(): Promise<boolean> {
  // Ensure only one loop per DB cluster (best effort). If lock cannot be acquired, do nothing.
  if (!(await tryAdvisoryLock(`worker:${WORKER_NAME}`))) return false
  try {
    // Claim + process batch within a transaction scope in the DB via FOR UPDATE.
    const claimed = await fetchNextBatch(10)
    for (const row of claimed) {
      await processOne(row)
    }
    return claimed.length > 0
  } finally {
    await advisoryUnlock(`worker:${WORKER_NAME}`)
  }
}

async function runWorkerLoop(policy: IdlePollPolicy) {
  if (stopRequested || loopInFlight || shouldYieldToForegroundDatabaseWork())
    return
  if (!policy.ready()) return
  loopInFlight = true
  try {
    policy.completed(await workerLoop())
  } catch (error) {
    policy.completed(false)
    logger.error(`[${WORKER_NAME}]`, {
      msg: 'loop error',
      error: serializeError(error),
      pool: getPostgresPoolDiagnostics(),
    })
  } finally {
    loopInFlight = false
  }
}

async function runHeartbeat() {
  if (
    stopRequested ||
    heartbeatInFlight ||
    shouldYieldToForegroundDatabaseWork()
  ) {
    return
  }
  heartbeatInFlight = true
  try {
    await heartbeatAllStations()
  } catch (error) {
    logger.error(`[${WORKER_NAME}]`, {
      msg: 'heartbeat error',
      error: serializeError(error),
      pool: getPostgresPoolDiagnostics(),
    })
  } finally {
    heartbeatInFlight = false
  }
}

/**
 * Start the background pos_commands worker in-process.
 *
 * This is intended for the current deployment model where Next runs as a long-lived
 * Node process (not serverless). For multi-process/clustered deploys, keep the DB
 * advisory lock enabled above.
 */
export function startPosCommandsWorker(opts?: { pollMs?: number }) {
  // Idempotent: return existing controller if already started
  if (controller) return controller
  started = true
  stopRequested = false

  const pollMs = Math.max(200, opts?.pollMs ?? DEFAULT_POLL_MS)

  // kick immediately. Both loops are process-local single-flight so a slow
  // database acquisition cannot accumulate one Promise per interval tick.
  const idlePoll = new IdlePollPolicy(pollMs)
  const drain = createWorkerDrain()
  void drain.track(runWorkerLoop(idlePoll))
  void drain.track(runHeartbeat())

  loopTimer = setInterval(() => {
    void drain.track(runWorkerLoop(idlePoll))
  }, pollMs)

  heartbeatTimer = setInterval(() => {
    void drain.track(runHeartbeat())
  }, HEARTBEAT_MS)

  controller = {
    stop: async () => {
      stopRequested = true
      started = false
      if (loopTimer) clearInterval(loopTimer)
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      loopTimer = null
      heartbeatTimer = null
      // Wait for the claimed batch and heartbeat, including advisory unlock.
      try {
        await drain.stop()
      } finally {
        controller = null
      }
    },
  }
  return controller
}
