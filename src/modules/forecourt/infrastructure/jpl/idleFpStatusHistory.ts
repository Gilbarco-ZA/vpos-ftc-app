import { hashForecourtEventPayload } from '../../domain/forecourtEventRetention'

const CHECKPOINT_MS = 60_000
const BURST_MS = 3_000
const MAX_ENTRIES = 256
const BASIC_FIELDS = ['FpId', 'SmId', 'FpMainState', 'FpSubStates', 'FpLockId']

type Entry = {
  fingerprint: string
  committedAt: number | null
  pending: Promise<void> | null
}

function basicId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,2}$/.test(value)) return null
  const id = Number(value)
  return id > 0 ? id : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

// The wire SUBC is not a pump ID. Require the actual ID from the payload.
export function basicFpStatusProjection(eventType: string, payload: unknown) {
  const p = asRecord(payload)
  if (eventType !== 'FpStatus_resp_00H' || !p) return null
  const fpId = basicId(p.FpId)
  if (fpId === null) return null
  const state = asRecord(p.FpMainState)
  const code = state?.value ?? p.FpMainState
  const labels = asRecord(state?.enum)
  const label = labels && Object.keys(labels).find((key) => labels[key] === code)
  const status = label || (typeof code === 'string' ? code : null)
  return { fpId, status }
}

function suppressionWindow(p: Record<string, unknown>, eventType: string) {
  if (
    eventType !== 'FpStatus_resp_00H' ||
    Object.keys(p).length !== BASIC_FIELDS.length ||
    BASIC_FIELDS.some((key) => !Object.prototype.hasOwnProperty.call(p, key)) ||
    typeof p.SmId !== 'string' || !/^\d{1,2}$/.test(p.SmId) ||
    typeof p.FpLockId !== 'string' || !/^\d{1,2}$/.test(p.FpLockId)
  ) return 0

  const state = asRecord(p.FpMainState)
  const flags = asRecord(p.FpSubStates)
  const bits = flags?.value
  if (
    typeof state?.value !== 'string' || !/^[0-9A-F]{2}H$/.test(state.value) ||
    typeof bits !== 'number' || !Number.isInteger(bits) || bits < 0 || bits > 255
  ) return 0

  // Only protocol Idle (02H), online, buffer available, unlocked and free
  // of error/estop/preset flags may use the longer checkpoint.
  const labels = asRecord(state.enum)
  const knownIdle = !labels || labels.Idle === '02H'
  if (
    knownIdle && state.value === '02H' &&
    (bits & 4) !== 0 && (bits & 16) !== 0 && (bits & (1 | 8 | 32 | 128)) === 0 &&
    (p.FpLockId === '0' || p.FpLockId === '00')
  ) return CHECKPOINT_MS

  // Restore the legacy burst window only for identical, well-formed basic
  // status messages. No transaction data or alternate SUBC can enter it.
  // Every changed or malformed status and every dedicated error event persists.
  return BURST_MS
}

export class IdleFpStatusHistory {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly now = () => performance.now()) {}

  reset() {
    this.entries.clear()
  }

  async persist(
    stationId: string,
    eventType: string,
    payload: unknown,
    write: () => Promise<void>,
  ): Promise<void> {
    const p = asRecord(payload)
    const id = basicId(p?.FpId)
    if (!p || id === null) {
      this.reset()
      return write()
    }
    const key = JSON.stringify([stationId, id])
    const window = suppressionWindow(p, eventType)
    if (!window) {
      this.entries.delete(key)
      return write()
    }

    const fingerprint = hashForecourtEventPayload(payload)
    const previous = this.entries.get(key)
    const now = this.now()
    if (previous?.fingerprint === fingerprint) {
      // A concurrent duplicate must share the pending write, not enqueue
      // another insert or report success before the first insert succeeds.
      if (previous.pending) return previous.pending
      if (previous.committedAt !== null && now >= previous.committedAt &&
          now - previous.committedAt < window) return
    }

    const entry: Entry = { fingerprint, committedAt: null, pending: null }
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    const pending = Promise.resolve().then(write).then(() => {
      entry.pending = null
      if (this.entries.get(key) === entry) entry.committedAt = this.now()
    }, (error: unknown) => {
      entry.pending = null
      if (this.entries.get(key) === entry) this.entries.delete(key)
      throw error
    })
    entry.pending = pending
    return pending
  }
}
