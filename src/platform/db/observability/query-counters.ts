// Fixed families only: never retain SQL text, bound values, results or errors.
const FAMILY_PATTERN = /\b(?:from|join|update|into)\s+(?:public\.)?(process_heartbeats|station_kv|station_config|station_settings|fuel_stations|transaction_queue|transactions|report_queue|print_jobs|pos_commands|forecourt_events|forecourt_jpl_pos_sessions|fiscal_inbox|device_configs|tanks|sessions|archive_events)\b/i
const LOCK_PATTERN = /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)\s*\(/i

export function queryFamily(sql: string): string {
  // Bound scanning overhead; these labels are intentionally coarse.
  const prefix = sql.slice(0, 2048)
  if (LOCK_PATTERN.test(prefix)) return 'advisory_lock'
  return FAMILY_PATTERN.exec(prefix)?.[1]?.toLowerCase() ?? 'other'
}

type Counters = { calls: number; empty: number; failed: number; elapsedMs: number }

export class QueryCounters {
  private readonly families = new Map<string, Counters>()
  private since: number

  constructor(
    private readonly now = () => performance.now(),
    private readonly intervalMs = 300_000,
  ) {
    this.since = now()
  }

  record(sql: string, elapsedMs: number, rowCount: number | null, failed = false) {
    const family = queryFamily(sql)
    let entry = this.families.get(family)
    if (!entry) {
      entry = { calls: 0, empty: 0, failed: 0, elapsedMs: 0 }
      this.families.set(family, entry)
    }
    entry.calls++
    if (!failed && rowCount === 0) entry.empty++
    if (failed) entry.failed++
    entry.elapsedMs += Math.max(0, elapsedMs)
  }

  snapshotIfDue() {
    const now = this.now()
    if (now - this.since < this.intervalMs) return undefined
    const families = Object.fromEntries(this.families)
    const windowMs = Math.round(now - this.since)
    const calls = Object.values(families).reduce((sum, entry) => sum + entry.calls, 0)
    this.families.clear()
    this.since = now
    return { windowMs, calls, families }
  }
}

type Globals = typeof globalThis & { __vposDbQueryCounters?: QueryCounters }

function enabled() {
  const setting = process.env.VPOS_DB_QUERY_COUNTERS
  return setting !== '0' && setting !== 'false'
}

function counters() {
  const globals = globalThis as Globals
  return (globals.__vposDbQueryCounters ??= new QueryCounters())
}

export function recordQueryCounter(sql: string, elapsedMs: number, rowCount: number | null, failed = false) {
  if (enabled()) counters().record(sql, elapsedMs, rowCount, failed)
}

export function readQueryCountersIfDue() {
  return enabled() ? counters().snapshotIfDue() : undefined
}
