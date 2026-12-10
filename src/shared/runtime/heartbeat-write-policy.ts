type State<T> = {
  signature: string
  writtenAt: number
  checkpoint: string | void
  observation?: T
}
type Entry<T> = { state?: State<T>; pending?: Promise<void>; users: number; generation: number }

/** Coalesce checkpoints, but only expose observations backed by a successful write. */
export class HeartbeatWritePolicy<T = unknown> {
  private readonly entries = new Map<string, Entry<T>>()

  constructor(
    private readonly intervalMs = 5000,
    private readonly now = () => performance.now(),
  ) {}

  async write(key: string, signature: string, persist: (routine: boolean) => Promise<string | void>, observation?: T) {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { users: 0, generation: 0 }
      this.entries.set(key, entry)
    }
    const generation = entry.generation
    entry.users++
    try {
      while (entry.pending) await entry.pending.catch(() => {})
      // A call queued before a stop/start or clear must not publish into the new generation.
      if (entry.generation !== generation) return
      const last = entry.state
      if (last && last.signature === signature &&
          this.now() - last.writtenAt < this.intervalMs) {
        last.observation = observation
        return
      }
      // Keep the last successful observation for an unchanged-state checkpoint.
      // A transition must not expose the previous state as current. Neither path
      // publishes the new observation before persistence succeeds.
      if (last?.signature !== signature) entry.state = undefined
      const pending = Promise.resolve().then(async () => {
        const checkpoint = await persist(last?.signature === signature)
        if (entry.generation === generation) {
          entry.state = { signature, writtenAt: this.now(), checkpoint, observation }
        }
      })
      entry.pending = pending
      try {
        await pending
      } catch (error) {
        if (entry.generation === generation) entry.state = undefined
        throw error
      } finally {
        if (entry.pending === pending) entry.pending = undefined
      }
    } finally {
      entry.users--
      // Never evict entries with pending or queued callers.
      if (this.entries.size > 2048) {
        for (const [id, value] of this.entries) {
          if (id !== key && value.users === 0) {
            this.entries.delete(id)
            if (this.entries.size <= 2048) break
          }
        }
      }
    }
  }

  observation(key: string, checkpoint: string, signature: string): T | undefined {
    const state = this.entries.get(key)?.state
    return state && state.checkpoint === checkpoint && state.signature === signature
      ? state.observation
      : undefined
  }

  invalidate(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      entry.generation++
      entry.state = undefined
    }
  }

  invalidateStation(stationId: string) {
    for (const key of this.entries.keys()) {
      if (key.startsWith(JSON.stringify([stationId]).slice(0, -1) + ',')) this.invalidate(key)
    }
  }
}
