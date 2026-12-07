import { localDateTime } from '@/src/shared/time/localDateTime'

// PostgreSQL timestamp values can be Date objects despite the list DTO's
// string type. Only render deterministic station-local text in the table.
export function formatCustomerLastSeen(value: unknown, timezone: string): string {
  if (!(value instanceof Date) && typeof value !== 'string') return '-'
  if (typeof value === 'string' && !value.trim()) return '-'

  try {
    return localDateTime(value, timezone).displayDateTime
  } catch {
    return '-'
  }
}
