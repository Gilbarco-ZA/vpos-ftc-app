import { drainRuntimeBusListeners, getRuntimeBusSuspendDiagnostics } from '@/src/modules/runtime/infrastructure/busListeners'
/*
 * Single-process runtime entrypoint.
 *
 * Startup order:
 *  1. Run the minimum database/bootstrap migrations.
 *  2. Bind HTTP and expose /api/livez immediately.
 *  3. Prepare Next.js and make the UI available.
 *  4. Import legacy data with visible progress.
 *  5. Start forecourt configuration and background workers.
 */

import fs from 'fs'
import { randomBytes } from 'crypto'
import http from 'http'
import https from 'https'
import next from 'next'

import { createDomsProcessGuard } from '@/src/platform/bootstrap/doms-process-guard'
import { importLegacyIfPresent } from '@/src/platform/bootstrap/legacy-importer'
import { ensureBootstrapReady } from '@/src/platform/bootstrap/runtime'
import {
  getStartupStatus,
  updateStartupStatus,
} from '@/src/platform/bootstrap/startup-status'
import {
  getLegacyArchiveDir,
  getLegacyPermDir,
} from '@/src/platform/config/app-config'
import { getPostgresPoolDiagnostics } from '@/src/platform/db/postgres'
import { readQueryCountersIfDue } from '@/src/platform/db/observability/query-counters'
import { checkHealth as checkPostgresHealth } from '@/src/platform/db/postgres/core'
import {
  installConsoleCapture,
  updateConsoleCaptureStation,
} from '@/src/platform/logs/consoleCapture'
import {
  bootstrapRuntimeEnvironment,
  startLocalServerRuntime,
} from '@/src/platform/runtime'
import { getStationId } from '@/src/shared/utils/getStationId'
import { logger } from '@/src/shared/utils/logger'
import { serializeError } from '@/src/shared/utils/serializeError'

import { getJplTcpAdapterStateSummary } from '@/src/modules/forecourt/application/forecourtAdapters'
import {
  loadForecourtRuntimeConfigFromDb,
  startForecourtRuntimeConfigWatcher,
} from '@/src/modules/forecourt/application/forecourtRuntime'
import { getJplEventProcessingQueueDiagnostics } from '@/src/modules/forecourt/infrastructure/jpl/events'
import { beginJplSuspension, shutdownJplTcpAdapter } from '@/src/modules/forecourt/infrastructure/jpl/lifecycle'
import { getPostgresSuspendDiagnostics } from '@/src/platform/db/postgres/core'
import { getJplPersistenceQueueDiagnostics } from '@/src/modules/forecourt/infrastructure/jpl/persistence'
import { initializeHostedAdapterState } from '@/src/shared/forecourt/volatileAdapterState.cjs'
import { getForecourtMaterializationQueueDiagnostics } from '@/src/modules/forecourt/infrastructure/persistence'
import {
  beginHeartbeatCheckpointDrain,
  drainHeartbeatCheckpoints,
  getHeartbeatCheckpointBatchDiagnostics,
} from '@/src/shared/runtime/heartbeats'

import { attachForecourtWs } from './server/forecourtWs'

// The server bundle includes this small CommonJS module. It can also be
// exercised directly with Node's built-in test runner.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { awaitQueuesDrained } = require('./src/platform/runtime/persist-readiness.cjs') as {
  awaitQueuesDrained: (
    readQueues: () => Array<{ active: number; queued: number; failed: number }>,
    checkDatabase: () => Promise<boolean>,
    opts: { timeoutMs: number; pollMs?: number },
  ) => Promise<{ ok: boolean; status: string; reason?: string }>
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { nativeStartupProof } = require('./src/platform/runtime/native-startup-proof.cjs') as {
  nativeStartupProof: (
    req: http.IncomingMessage,
    state: { enabled: boolean; token: string | null; suspending: boolean },
  ) => { statusCode: number; body: { ok: boolean; status?: string; pid?: number } }
}

bootstrapRuntimeEnvironment()

let releaseProcessLock: (() => void) | null = null

async function runStartupImport(stationId: string) {
  const legacyPermDir = getLegacyPermDir()
  const moveAsideRoot = getLegacyArchiveDir()

  updateStartupStatus({
    phase: 'importing',
    message: 'Checking for legacy station files',
    detail: null,
    progress: 50,
  })
  try {
    const res = await importLegacyIfPresent({
      stationId,
      legacyPermDir,
      moveAsideRoot: moveAsideRoot || undefined,
      sourceType: 'vpos-console',
      onProgress: ({ message, progress, detail }) =>
        updateStartupStatus({
          phase: 'importing',
          message,
          progress,
          detail: detail ?? null,
        }),
    })
    if (res) {
      logger.info(
        `[startup-import] done. inserted=${JSON.stringify(res.inserted)} moved=${JSON.stringify(res.moved)} warnings=${res.warnings.length}`,
      )
      if (res.warnings.length) {
        logger.info('[startup-import] import warnings recorded', {
          count: res.warnings.length,
          warnings: res.warnings.slice(0, 20),
          truncated: res.warnings.length > 20,
        })
      }
      updateStartupStatus({
        phase: 'forecourt-starting',
        message: 'Legacy import completed',
        detail: res.warnings.length
          ? `${res.warnings.length} import warning(s) recorded`
          : null,
        progress: 88,
        importResult: {
          inserted: res.inserted,
          skipped: res.skipped,
          moved: res.moved,
          warnings: res.warnings.length,
        },
      })
    } else {
      logger.info('[startup-import] nothing to import')
      updateStartupStatus({
        phase: 'forecourt-starting',
        message: 'No legacy files require importing',
        detail: null,
        progress: 88,
      })
    }
  } catch (e: any) {
    logger.error('[startup-import] failed:', { error: serializeError(e) })
    updateStartupStatus({
      phase: 'forecourt-starting',
      message: 'Legacy import completed with errors',
      detail: e?.message || String(e),
      progress: 88,
    })
  }
}

function maybeHttpsServer(handler: http.RequestListener) {
  const useHttps =
    String(process.env.VPOS_USE_HTTPS || '0').toLowerCase() === '1'
  if (!useHttps) return http.createServer(handler)

  const keyPath = process.env.VPOS_HTTPS_KEY_PATH?.trim()
  const certPath = process.env.VPOS_HTTPS_CERT_PATH?.trim()

  if (!keyPath || !certPath) {
    throw new Error(
      'VPOS_USE_HTTPS=1 requires VPOS_HTTPS_KEY_PATH and VPOS_HTTPS_CERT_PATH',
    )
  }

  return https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    handler,
  )
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown) {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function prepareLifecycleToken(): string | null {
  // Only controller-managed production launches expose a suspend endpoint.
  if (process.env.VPOS_MANAGED_BY_START_SH !== '1') return null

  const dir = '/tmp/fccapps/vposftc'
  const state = fs.lstatSync(dir)
  if (!state.isDirectory() || state.isSymbolicLink()) {
    throw new Error('Unsafe lifecycle token directory')
  }

  const token = randomBytes(32).toString('hex')
  const tmp = `${dir}/.vpos-lifecycle-token.next.${process.pid}`
  const live = `${dir}/.vpos-lifecycle-token`
  // Never follow a symlink when replacing the token. Each restart rotates it
  // and only the platform fccuser can read it (0600, tmpfs).
  fs.writeFileSync(tmp, token + '\n', { mode: 0o600, flag: 'wx' })
  try {
    fs.renameSync(tmp, live)
  } catch (error) {
    fs.unlinkSync(tmp)
    throw error
  }
  return token
}

function isLoopback(remote: string | undefined): boolean {
  return remote === '127.0.0.1' || remote === '::1' ||
    remote === '::ffff:127.0.0.1'
}

async function withinDeadline(work: Promise<void>, timeoutMs: number): Promise<void> {
  let handle: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        handle = setTimeout(() => reject(new Error('runtime shutdown timeout')), timeoutMs)
      }),
    ])
  } finally {
    if (handle) clearTimeout(handle)
  }
}

async function main() {
  const processGuard = createDomsProcessGuard('vpos-ftc-app')
  processGuard.acquireOrHandleCommand()
  releaseProcessLock = processGuard.release

  const dev = process.env.NODE_ENV !== 'production'
  let stationId = getStationId()
  installConsoleCapture(stationId)
  const port = Number(process.env.PORT ?? 3080)
  const hostname = process.env.HOST || '0.0.0.0'
  if (!Number.isFinite(port) || port <= 0)
    throw new Error(`Invalid PORT value: ${String(port)}`)

  const lifecycleToken = prepareLifecycleToken()
  const nativeStartupProofEnabled =
    process.env.VPOS_MANAGED_BY_START_SH === '1' &&
    process.env.VPOS_CPB579_NATIVE_STARTUP === '1'
  let runtime: ReturnType<typeof startLocalServerRuntime> | null = null
  let stopForecourtConfigWatcher: (() => Promise<void>) | null = null
  let runtimeStop: Promise<void> | null = null
  let activeHttpRequests = 0
  let suspending = false
  let suspendAck: Promise<{ ok: boolean; status: string; reason?: string }> | null = null

  const stopRuntimeOnce = () => {
    if (!runtimeStop) {
      beginJplSuspension()
      beginHeartbeatCheckpointDrain()
      runtimeStop = (async () => {
        const watcher = stopForecourtConfigWatcher
        stopForecourtConfigWatcher = null
        try {
          const results = await Promise.allSettled([
            runtime?.stop(),
            watcher?.(),
          ])
          if (results.some(result => result.status === 'rejected'))
            throw new Error('runtime or configuration watcher stop failed')
        } finally {
          // Keep JPL ownership until physical closure, then drain messages
          // emitted by the stopping workers and JPL teardown.
          try {
            await shutdownJplTcpAdapter()
          } finally {
            try {
              await drainRuntimeBusListeners()
            } finally {
              await drainHeartbeatCheckpoints()
            }
          }
        }
      })()
    }
    return runtimeStop
  }

  const acknowledgeSuspend = async () => {
    if (!runtime || getStartupStatus().phase !== 'ready') {
      logger.warn('[lifecycle] persistence requested before runtime ready')
      return { ok: false, status: 'unverified', reason: 'runtime not ready' }
    }
    // Reject new HTTP application work and WS commands before stopping workers.
    suspending = true
    ;(globalThis as typeof globalThis & { __vposLifecycleSuspending?: boolean })
      .__vposLifecycleSuspending = true
    try {
      await withinDeadline(stopRuntimeOnce(), 9000)
      const readQueues = () => [
        getJplPersistenceQueueDiagnostics(),
        getJplEventProcessingQueueDiagnostics(),
        getForecourtMaterializationQueueDiagnostics(),
        getPostgresSuspendDiagnostics(),
        getRuntimeBusSuspendDiagnostics(),
        getHeartbeatCheckpointBatchDiagnostics(),
        { active: activeHttpRequests, queued: 0, failed: 0 },
      ]
      const result = await awaitQueuesDrained(readQueues, checkPostgresHealth, {
        timeoutMs: 10000,
        pollMs: 100,
      })
      if (!result.ok) {
        logger.error('[lifecycle] persistence acknowledgement rejected', {
          reason: result.reason,
          queues: Object.fromEntries([
            'jplPersistence', 'jplEvents', 'forecourtMaterialization',
            'postgres', 'runtimeBus', 'heartbeatCheckpoints', 'http',
          ].map((name, index) => [name, readQueues()[index]])),
        })
      } else {
        logger.info('[lifecycle] persistence acknowledged')
      }
      return result
    } catch (error) {
      logger.error('[lifecycle] persistence acknowledgement failed', {
        error: serializeError(error),
      })
      return { ok: false, status: 'unverified', reason: 'runtime stop failed' }
    }
  }

  logger.info(
    `[server] booting. dev=${dev} pid=${process.pid} stationId=${stationId}`,
  )
  updateStartupStatus({
    phase: 'bootstrapping',
    message: 'Applying database migrations',
    progress: 10,
  })
  const boot = await ensureBootstrapReady(stationId)
  if (boot.stationId && boot.stationId !== stationId) {
    stationId = boot.stationId
    updateConsoleCaptureStation(stationId)
  }

  try {
    if (initializeHostedAdapterState(stationId)) {
      logger.info('[forecourt] volatile adapter snapshot enabled')
    }
  } catch (error) {
    // Local adapter remains authoritative; cross-process readers fail closed.
    // Never silently restore stale durable state or write flash on failure.
    logger.warn('[forecourt] volatile adapter snapshot initialization failed', {
      error: serializeError(error),
    })
  }

  updateStartupStatus({
    phase: 'http-starting',
    message: 'Starting web application',
    progress: 25,
  })
  let nextHandler: http.RequestListener | null = null
  const server = maybeHttpsServer((req, res) => {
    const pathname = (req.url || '').split('?', 1)[0]
    if (pathname === '/_vpos/internal/native-startup-proof') {
      const proof = nativeStartupProof(req, {
        enabled: nativeStartupProofEnabled,
        token: lifecycleToken,
        suspending,
      })
      return sendJson(res, proof.statusCode, proof.body)
    }
    if (pathname === '/_vpos/internal/persist') {
      if (req.method !== 'POST' || !lifecycleToken ||
          !isLoopback(req.socket.remoteAddress) ||
          req.headers['x-vpos-lifecycle-token'] !== lifecycleToken) {
        return sendJson(res, 404, { ok: false })
      }
      if (!suspendAck) suspendAck = acknowledgeSuspend()
      void suspendAck.then(
        (result) => sendJson(res, result.ok ? 200 : 503, result),
        () => sendJson(res, 503, { ok: false, status: 'unverified' }),
      )
      return
    }
    if (suspending && pathname !== '/api/livez') {
      return sendJson(res, 503, { ok: false, status: 'suspending' })
    }
    if (pathname === '/api/livez')
      return sendJson(res, 200, { ok: true, success: true, status: 'running' })
    if (pathname === '/api/startup/status')
      return sendJson(res, 200, { ok: true, data: getStartupStatus() })
    if (!nextHandler)
      return sendJson(res, 503, {
        ok: false,
        status: 'starting',
        data: getStartupStatus(),
      })
    // Existing writes must finish before a persistence receipt is issued.
    // Refuse new requests as soon as suspend begins; count in-flight work
    // until its response completes or the client disconnects.
    activeHttpRequests += 1
    let completed = false
    const finish = () => {
      if (!completed) {
        completed = true
        activeHttpRequests -= 1
      }
    }
    res.once('finish', finish)
    res.once('close', finish)
    try {
      return nextHandler(req, res)
    } catch (error) {
      finish()
      throw error
    }
  })

  server.on('error', (err: any) => {
    logger.error('[server] listen error:', { error: serializeError(err) })
    releaseProcessLock?.()
    process.exit(1)
  })

  await new Promise<void>((resolve) => server.listen(port, hostname, resolve))
  logger.info(`[server] listening on ${hostname}:${port}`)

  const app = next({ dev, hostname, port })
  await app.prepare()
  nextHandler = app.getRequestHandler()
  updateStartupStatus({
    phase: 'importing',
    message: 'Web application started; preparing station data',
    progress: 40,
  })

  const configuredRuntimeDiagnosticsMs = Number(
    process.env.VPOS_RUNTIME_DIAGNOSTICS_MS,
  )
  const runtimeDiagnosticsMs = Math.max(
    10_000,
    Math.min(
      5 * 60_000,
      Number.isFinite(configuredRuntimeDiagnosticsMs)
        ? configuredRuntimeDiagnosticsMs
        : 30_000,
    ),
  )
  const runtimeDiagnosticTimer = setInterval(() => {
    const memory = process.memoryUsage()
    logger.info('[diag] runtime health', {
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: {
        rss: Math.round(memory.rss / (1024 * 1024)),
        heapUsed: Math.round(memory.heapUsed / (1024 * 1024)),
        heapTotal: Math.round(memory.heapTotal / (1024 * 1024)),
      },
      postgres: getPostgresPoolDiagnostics(),
      queryCounters: readQueryCountersIfDue(),
      heartbeatCheckpoints: getHeartbeatCheckpointBatchDiagnostics(),
      jplPersistence: getJplPersistenceQueueDiagnostics(),
      jplEventProcessing: getJplEventProcessingQueueDiagnostics(),
      forecourtMaterialization: getForecourtMaterializationQueueDiagnostics(),
    })
  }, runtimeDiagnosticsMs)
  runtimeDiagnosticTimer.unref?.()

  void (async () => {
    // Legacy import is intentionally exclusive. Do not attach the forecourt
    // WebSocket layer or start any runtime service before this promise settles,
    // because those paths initialize the JPL adapter.
    await runStartupImport(stationId)

    updateStartupStatus({
      phase: 'forecourt-starting',
      message: 'Starting forecourt services',
      progress: 90,
    })
    attachForecourtWs(server)

    updateStartupStatus({
      phase: 'forecourt-starting',
      message: 'Loading forecourt configuration',
      progress: 92,
    })
    await loadForecourtRuntimeConfigFromDb(stationId).catch((e) =>
      logger.error('[forecourt] failed to load runtime config from DB', {
        error: serializeError(e),
      }),
    )
    stopForecourtConfigWatcher = startForecourtRuntimeConfigWatcher(stationId)
    runtime = startLocalServerRuntime(stationId)
    updateStartupStatus({
      phase: 'ready',
      message: 'Application is ready',
      detail: null,
      progress: 100,
      completedAt: new Date().toISOString(),
    })
    setTimeout(
      () =>
        logger.info('[FORECOURT] JPL TCP adapter state on startup:', {
          state: getJplTcpAdapterStateSummary(),
        }),
      2000,
    )
  })().catch((e: any) => {
    logger.error('[server] post-start initialization failed:', {
      error: serializeError(e),
    })
    updateStartupStatus({
      phase: 'degraded',
      message: 'Application started with initialization errors',
      detail: e?.message || String(e),
      progress: 100,
      completedAt: new Date().toISOString(),
    })
  })

  const shutdown = (signal: string) => {
    clearInterval(runtimeDiagnosticTimer)
    logger.info(`[server] received ${signal}. shutting down...`, {
      pid: process.pid,
      postgres: getPostgresPoolDiagnostics(),
      jplPersistence: getJplPersistenceQueueDiagnostics(),
      jplEventProcessing: getJplEventProcessingQueueDiagnostics(),
      forecourtMaterialization: getForecourtMaterializationQueueDiagnostics(),
    })
    void stopRuntimeOnce().catch((error) => {
      logger.error('[server] shutdown worker-stop failure', { error: serializeError(error) })
    }).finally(() => {
      try {
        releaseProcessLock?.()
      } catch {}
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 5000).unref()
    })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((e) => {
  releaseProcessLock?.()
  logger.error('[server] fatal:', { error: serializeError(e) })
  process.exit(1)
})
