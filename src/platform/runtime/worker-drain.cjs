'use strict'

// Local worker lifecycle helper: never cancel claimed work, only interrupt
// idle sleeps. Observe all tracked promises, including child work created
// by a tick while it is draining. No polling timer is needed for stop().
function createWorkerDrain() {
  const pending = new Set()
  const sleepers = new Set()
  let stopping = false
  let failures = 0

  /** @template T @param {Promise<T>} work @returns {Promise<T>} */
  function track(work) {
    pending.add(work)
    void work.then(
      () => pending.delete(work),
      () => {
        if (stopping) failures += 1
        pending.delete(work)
      },
    )
    return work
  }

  /** @param {number} ms @returns {Promise<void>} */
  function sleep(ms) {
    if (stopping) return Promise.resolve()
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer)
        sleepers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      sleepers.add(wake)
    })
  }

  async function stop() {
    stopping = true
    for (const wake of sleepers) wake()
    while (pending.size > 0) {
      await Promise.allSettled(Array.from(pending))
    }
    if (failures > 0) throw new Error('worker operation failed during drain')
  }

  const diagnostics = () => ({ active: pending.size, queued: 0, failed: failures })
  return { track, sleep, stop, diagnostics }
}

module.exports = { createWorkerDrain }
