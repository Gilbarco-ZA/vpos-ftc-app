import { createHash } from 'node:crypto'

const CHECKPOINT_MS = 60_000
const MAX_ENTRIES = 256

type Entry = { fingerprint: string; committedAt: number | null }

// Only duplicate, healthy idle SUBC 00 snapshots are eligible. Every other
// pump status invalidates its checkpoint; live JPL processing is independent.
export class IdleFpStatusHistory {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly now = () => performance.now()) {}

  reset() {
    this.entries.clear()
  }

  // null means suppress history; a callback records a successful insert.
  prepare(stationId: string, eventType: string, payload: unknown): (() => void) | null {
    const p = payload as Record<string, unknown> | null
    const id = p?.FpId
    if (typeof id !== 'string' || !/^\d{1,2}$/.test(id) || Number(id) < 1) {
      this.reset()
      return () => {}
    }
    const key = JSON.stringify([stationId, Number(id)])
    const state = p?.FpMainState as { value?: unknown } | undefined
    const flags = p?.FpSubStates as { value?: unknown } | undefined
    const lock = p?.FpLockId
    const bits = flags?.value
    const knownFields = new Set(['FpId', 'SmId', 'FpMainState', 'FpSubStates', 'FpLockId'])
    if (
      eventType !== 'FpStatus_resp_00H' ||
      !p || Object.keys(p).some((field) => !knownFields.has(field)) ||
      typeof p.SmId !== 'string' || !/^\d{1,2}$/.test(p.SmId) ||
      state?.value !== '02H' ||
      typeof bits !== 'number' || !Number.isInteger(bits) || bits < 0 || bits > 255 ||
      (bits & 4) === 0 || (bits & 16) === 0 || (bits & (1 | 8 | 32 | 128)) !== 0 ||
      (lock !== '0' && lock !== '00')
    ) {
      this.entries.delete(key)
      return () => {}
    }

    // Hash the entire payload, not just FpId or the main state. Unknown
    // fields, flags and changes to other status data remain observable.
    const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const previous = this.entries.get(key)
    const now = this.now()
    if (previous?.fingerprint === fingerprint && previous.committedAt !== null &&
        now >= previous.committedAt && now - previous.committedAt < CHECKPOINT_MS) {
      return null
    }

    const entry: Entry = { fingerprint, committedAt: null }
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return () => {
      if (this.entries.get(key) === entry) entry.committedAt = this.now()
    }
  }
}
