import { createWorkerDrain } from '@/src/platform/runtime/worker-drain.cjs'
import {
  getJplAdapterState,
  getJplBufferHealth,
} from '@/src/shared/forecourt/jplState'
import { requireNonEmptyString, toPositiveInt } from '@/src/shared/utils/inputs'

import { listForecourtLiveEvents as listForecourtLiveEventsImpl } from '@/src/modules/forecourt/infrastructure/jpl/liveEvents'
import {
  getForecourtRuntimeConfig as getForecourtRuntimeConfigImpl,
  loadForecourtRuntimeConfigFromDb as loadForecourtRuntimeConfigFromDbImpl,
  subscribeForecourtRuntimeConfig as subscribeForecourtRuntimeConfigImpl,
} from '@/src/modules/forecourt/infrastructure/runtimeConfig'

export function getForecourtRuntimeConfig() {
  return getForecourtRuntimeConfigImpl()
}

export async function loadForecourtRuntimeConfigFromDb(stationId: string) {
  return await loadForecourtRuntimeConfigFromDbImpl(
    requireNonEmptyString(stationId, 'stationId'),
  )
}

export function subscribeForecourtRuntimeConfig(
  listener: (cfg: ReturnType<typeof getForecourtRuntimeConfigImpl>) => void,
) {
  return subscribeForecourtRuntimeConfigImpl((cfg) => listener(cfg))
}

export { getJplAdapterState, getJplBufferHealth }

export function getDomsDebugEvents(limit?: number) {
  return listForecourtLiveEventsImpl(toPositiveInt(limit, 100, 1000))
}

export function startForecourtRuntimeConfigWatcher(
  stationId: string,
): () => Promise<void> {
  // Preserve the application facade's existing subscription and one-shot
  // reload contract. Do not introduce a new periodic database poll.
  const unsubscribe = subscribeForecourtRuntimeConfigImpl(() => {})
  const drain = createWorkerDrain()
  void drain.track(loadForecourtRuntimeConfigFromDbImpl(stationId)).catch(() => {})
  return async () => {
    unsubscribe()
    await drain.stop()
  }
}
