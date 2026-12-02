import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'

import { getPostgresPoolConfig } from '@/src/platform/config/app-config'
import { isRecoverablePostgresTransportError } from '@/src/platform/db/postgres/errors'
import { logDbQuery } from '@/src/platform/db/observability/dbDebug'
import { recordQueryCounter } from '@/src/platform/db/observability/query-counters'
import { logSlowQuery } from '@/src/platform/db/observability/slow-query-logger'
import { logger } from '@/src/shared/utils/logger'
import { serializeError } from '@/src/shared/utils/serializeError'

type PostgresPoolGlobals = typeof globalThis & {
  __vposPostgresPool?: Pool
  __vposPostgresPoolCreatedAt?: number
  __vposPostgresSuspendErrors?: number
}

export type PostgresPoolDiagnostics = {
  pid: number
  totalCount: number
  idleCount: number
  waitingCount: number
  max: number
  idleTimeoutMillis: number
  connectionTimeoutMillis: number
  createdAt: string | null
}

const poolGlobals = () => globalThis as PostgresPoolGlobals

const getConfiguredPoolLimits = () => {
  const config = getPostgresPoolConfig()
  return {
    max: Number(config.max ?? 20),
    idleTimeoutMillis: Number(config.idleTimeoutMillis ?? 30_000),
    connectionTimeoutMillis: Number(config.connectionTimeoutMillis ?? 10_000),
  }
}

const isPoolPressureError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /timeout expired|connection terminated due to connection timeout|remaining connection slots|too many clients/i.test(
    message,
  )
}

const isReadOnlyQuery = (text: string) => /^\s*SELECT\b/i.test(text)

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

export type TransactionCallback<T> = (client: PoolClient) => Promise<T>

export interface PaginationParams {
  page?: number
  pageSize?: number
}

export interface PaginatedResult<T> {
  data: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export const getPool = (): Pool => {
  const globals = poolGlobals()
  if (!globals.__vposPostgresPool) {
    const config = getPostgresPoolConfig()
    const pool = new Pool(config)
    globals.__vposPostgresPool = pool
    globals.__vposPostgresPoolCreatedAt = Date.now()

    // pg emits errors on checked-out clients as well as on the idle pool.
    // Pool acquire/release events distinguish an idle connection being closed
    // by the platform from a connection whose owner may have unfinished work.
    const checkedOut = new WeakSet<PoolClient>()
    pool.on('acquire', (client) => { checkedOut.add(client) })
    pool.on('release', (_error, client) => { checkedOut.delete(client) })
    pool.on('remove', (client) => { checkedOut.delete(client) })
    // Observe client errors without converting failed queries into success.
    pool.on('connect', (client) => {
      client.on('error', (err: Error) => {
        if (globalThis.__vposLifecycleSuspending && checkedOut.has(client)) {
          globals.__vposPostgresSuspendErrors =
            (globals.__vposPostgresSuspendErrors ?? 0) + 1
        }
        logger.warn('[postgres] client connection error', {
          error: serializeError(err),
        })
      })
    })

    pool.on('error', (err: any) => {
      if (globalThis.__vposLifecycleSuspending && err?.code === '57P01') {
        // The pool's error event is for an idle client. Do not label normal
        // platform shutdown of an idle session as a failed persistence write.
        logger.info('[postgres] idle connection closed by platform during suspend')
        return
      }
      logger.error('[postgres]', {
        msg: 'Unexpected error on idle client',
        error: serializeError(err),
        pool: getPostgresPoolDiagnostics(),
      })
    })

    logger.info('[postgres] pool created', {
      pid: process.pid,
      max: config.max ?? null,
      idleTimeoutMillis: config.idleTimeoutMillis ?? null,
      connectionTimeoutMillis: config.connectionTimeoutMillis ?? null,
    })
  }
  return globals.__vposPostgresPool!
}

/**
 * The pool is process-global rather than module-global. Next.js may load
 * server modules through more than one compiled graph in a single Node.js
 * process; a module-local singleton can therefore create duplicate pg pools.
 */
export const getPostgresPoolDiagnostics = (): PostgresPoolDiagnostics => {
  const globals = poolGlobals()
  const activePool = globals.__vposPostgresPool
  const limits = getConfiguredPoolLimits()

  return {
    pid: process.pid,
    totalCount: activePool?.totalCount ?? 0,
    idleCount: activePool?.idleCount ?? 0,
    waitingCount: activePool?.waitingCount ?? 0,
    max: limits.max,
    idleTimeoutMillis: limits.idleTimeoutMillis,
    connectionTimeoutMillis: limits.connectionTimeoutMillis,
    createdAt: globals.__vposPostgresPoolCreatedAt
      ? new Date(globals.__vposPostgresPoolCreatedAt).toISOString()
      : null,
  }
}

// Outstanding leases and connection waiters are additional persistence work.
// A connection error during suspension blocks acknowledgement even if a
// later diagnostic query can reconnect.
export const getPostgresSuspendDiagnostics = () => {
  const pool = getPostgresPoolDiagnostics()
  return {
    active: Math.max(0, pool.totalCount - pool.idleCount),
    queued: pool.waitingCount,
    failed: poolGlobals().__vposPostgresSuspendErrors ?? 0,
  }
}

// A query/transaction rejection during suspension must remain visible even
// if a worker catches it for retry, or if the client never emitted an error.
export function recordPostgresSuspendFailure() {
  if (!globalThis.__vposLifecycleSuspending) return
  const globals = poolGlobals()
  globals.__vposPostgresSuspendErrors =
    (globals.__vposPostgresSuspendErrors ?? 0) + 1
}

export const query = async <T extends QueryResultRow = Record<string, unknown>>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> => {
  return executeQuery<T>(
    (activePool, sql, values) => activePool.query<T>(sql, values),
    text,
    params,
  )
}

export const queryUnobserved = async <
  T extends QueryResultRow = Record<string, unknown>,
>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> => {
  return executeQuery<T>(
    (activePool, sql, values) => activePool.query<T>(sql, values),
    text,
    params,
    { observe: false },
  )
}

async function executeQuery<T extends QueryResultRow>(
  runner: (
    pool: Pool,
    text: string,
    params?: unknown[],
  ) => Promise<QueryResult<T>>,
  text: string,
  params?: unknown[],
  options?: { observe?: boolean },
): Promise<QueryResult<T>> {
  const activePool = getPool()
  const start = Date.now()
  const observe = options?.observe !== false

  try {
    let result: QueryResult<T>
    try {
      result = await runner(activePool, text, params)
    } catch (err) {
      if (
        !globalThis.__vposLifecycleSuspending &&
        isReadOnlyQuery(text) &&
        isRecoverablePostgresTransportError(err)
      ) {
        logger.warn('[postgres] retrying read after transient transport failure', {
          error: serializeError(err),
          pool: getPostgresPoolDiagnostics(),
        })
        await sleep(150)
        result = await runner(getPool(), text, params)
      } else {
        throw err
      }
    }
    const duration = Date.now() - start
    recordQueryCounter(text, duration, result.rowCount)

    if (observe) {
      logDbQuery({
        adapter: 'postgres',
        text,
        durationMs: duration,
        rowCount: result.rowCount,
        values: params,
        rowsPreview: result.rows as unknown as unknown[],
      })
      logSlowQuery({
        adapter: 'postgres',
        text,
        params,
        durationMs: duration,
        rowCount: result.rowCount,
      })
    }

    return result
  } catch (err) {
    recordPostgresSuspendFailure()
    const duration = Date.now() - start
    recordQueryCounter(text, duration, null, true)
    if (observe) {
      logDbQuery({
        adapter: 'postgres',
        text,
        durationMs: duration,
        rowCount: null,
        queryError: err,
        values: params,
      })
      logSlowQuery({
        adapter: 'postgres',
        text,
        params,
        durationMs: duration,
        rowCount: null,
        queryError: err,
      })
    }
    if (isPoolPressureError(err)) {
      logger.error('[postgres] pool pressure query failure', {
        durationMs: duration,
        error: serializeError(err),
        pool: getPostgresPoolDiagnostics(),
      })
    }
    throw err
  }
}

export const queryOne = async <
  T extends QueryResultRow = Record<string, unknown>,
>(
  text: string,
  params?: unknown[],
): Promise<T | null> => {
  const result = await query<T>(text, params)
  return result.rows[0] || null
}

export const queryAll = async <
  T extends QueryResultRow = Record<string, unknown>,
>(
  text: string,
  params?: unknown[],
): Promise<T[]> => {
  const result = await query<T>(text, params)
  return result.rows
}

export const withTransaction = async <T>(
  callback: TransactionCallback<T>,
): Promise<T> => {
  const activePool = getPool()
  const client = await activePool.connect().catch((error) => {
    recordPostgresSuspendFailure()
    throw error
  })

  let discardClient = false
  try {
    await client.query('BEGIN')
    const result = await callback(client)
    const commit = await client.query('COMMIT')
    if (commit.command !== 'COMMIT') throw new Error('PostgreSQL transaction did not commit')
    return result
  } catch (error) {
    recordPostgresSuspendFailure()
    try {
      await client.query('ROLLBACK')
    } catch (rollbackError) {
      discardClient = true
      logger.warn('[postgres] transaction rollback failed', {
        error: serializeError(rollbackError),
      })
    }
    throw error
  } finally {
    client.release(discardClient)
  }
}

export const txQuery = async <
  T extends QueryResultRow = Record<string, unknown>,
>(
  client: PoolClient,
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> => {
  const start = Date.now()
  try {
    const result = await client.query<T>(text, params)
    const duration = Date.now() - start
    recordQueryCounter(text, duration, result.rowCount)

    logDbQuery({
      adapter: 'postgres',
      text,
      durationMs: duration,
      rowCount: result.rowCount,
      values: params,
      rowsPreview: result.rows as unknown as unknown[],
    })
    logSlowQuery({
      adapter: 'postgres',
      text,
      params,
      durationMs: duration,
      rowCount: result.rowCount,
      inTransaction: true,
    })

    return result
  } catch (err) {
    recordPostgresSuspendFailure()
    const duration = Date.now() - start
    recordQueryCounter(text, duration, null, true)
    logDbQuery({
      adapter: 'postgres',
      text,
      durationMs: duration,
      rowCount: null,
      queryError: err,
      values: params,
    })
    logSlowQuery({
      adapter: 'postgres',
      text,
      params,
      durationMs: duration,
      rowCount: null,
      inTransaction: true,
      queryError: err,
    })
    throw err
  }
}

export const toCamelCase = <T>(row: Record<string, unknown>): T => {
  const result: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(row)) {
    const camelKey = key.replace(/_([a-z])/g, (_, letter) =>
      letter.toUpperCase(),
    )
    result[camelKey] = value
  }

  return result as T
}

export const toSnakeCase = (
  obj: Record<string, unknown>,
): Record<string, unknown> => {
  const result: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(obj)) {
    const snakeKey = key.replace(
      /[A-Z]/g,
      (letter) => `_${letter.toLowerCase()}`,
    )
    result[snakeKey] = value
  }

  return result
}

export const mapRows = <T>(rows: Record<string, unknown>[]): T[] => {
  return rows.map((row) => toCamelCase<T>(row))
}

export const queryPaginated = async <
  T extends QueryResultRow = Record<string, unknown>,
>(
  baseQuery: string,
  countQuery: string,
  params: unknown[],
  pagination: PaginationParams,
): Promise<PaginatedResult<T>> => {
  const page = Math.max(1, pagination.page || 1)
  const pageSize = Math.min(100, Math.max(1, pagination.pageSize || 20))
  const offset = (page - 1) * pageSize

  const countResult = await query<{ count: string }>(countQuery, params)
  const total = parseInt(countResult.rows[0]?.count || '0', 10)

  const dataQuery = `${baseQuery} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`
  const dataResult = await query<T>(dataQuery, [...params, pageSize, offset])

  return {
    data: mapRows<T>(dataResult.rows as unknown as Record<string, unknown>[]),
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  }
}

export const closePool = async (): Promise<void> => {
  const globals = poolGlobals()
  const activePool = globals.__vposPostgresPool
  if (!activePool) return

  globals.__vposPostgresPool = undefined
  globals.__vposPostgresPoolCreatedAt = undefined
  await activePool.end()
}

export const checkHealth = async (): Promise<boolean> => {
  try {
    const result = await query('SELECT 1 as ok')
    return result.rows[0]?.ok === 1
  } catch {
    return false
  }
}

export const db = {
  query: queryAll,
  queryOne,
  queryRaw: query,
  withTransaction,
}
