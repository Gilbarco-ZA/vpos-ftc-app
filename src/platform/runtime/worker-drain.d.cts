export function createWorkerDrain(): {
  track<T>(work: Promise<T>): Promise<T>
  sleep(ms: number): Promise<void>
  stop(): Promise<void>
  diagnostics(): { active: number; queued: number; failed: number }
}
