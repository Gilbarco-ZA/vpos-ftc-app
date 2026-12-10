import type { PssXmlIdMap } from '@/src/shared/integrations/pssXml/types'
import { PSS_XML_KEYS } from '@/src/shared/integrations/pssXml/keys'
import { kvGet } from '@/src/shared/storage/stationKv'
import { toPriceBank } from '@/src/platform/integrations/jpl/commands/pricing/mapping'
import { getAdminSettings } from '@/src/modules/admin-config/application/getAdminSettings'
import { executePosDomsCommand } from '@/src/modules/pos/application/executePosDomsCommand'
import {
  listFuelPricingProductsRepo,
  saveConfirmedFuelPriceRepo,
  finishFuelPriceSyncRepo,
} from '@/src/modules/products/infrastructure/persistence/fuel-price.repository'
import {
  buildProductCloudSyncInput,
  resolveProductOnlineStatus,
  syncProductsToCloudService,
} from '@/src/modules/products/application/services/product-service'
import {
  activeFuelPrices,
  FuelPricingInputError,
  buildFuelPriceEntries,
  resolveImportedFuelGrade,
  type FuelPricingProduct,
  type PriceEncoding,
} from '../domain/fuelProductPricing'

export async function getFuelPricingProducts(stationId: string) {
  const [rows, imported, settings] = await Promise.all([
    listFuelPricingProductsRepo(stationId),
    kvGet<PssXmlIdMap>(stationId, PSS_XML_KEYS.ID_MAP),
    getAdminSettings(stationId),
  ])
  const configuredDecimals = settings?.unit_price_decimals ?? 2
  const unitPriceDecimals = Number(configuredDecimals)
  if (!Number.isInteger(unitPriceDecimals) || unitPriceDecimals < 0 || unitPriceDecimals > 3) {
    throw new Error('Invalid station unit-price decimal configuration')
  }
  const gradeMap = imported?.version === 1 ? imported.productDbIdByGradeId ?? {} : {}
  const products: FuelPricingProduct[] = rows.map((row) => ({
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    productCode: row.product_code,
    unitPrice: Number(row.unit_price),
    currency: row.currency,
    gradeId: resolveImportedFuelGrade(row.id, gradeMap),
    lastSyncStatus: row.last_sync_status,
  }))
  return { products, unitPriceDecimals }
}

type PricingActor = { id: string; fullName?: string | null; username?: string | null }
type SyncOutcome = { productId: string; status: 'synced' | 'pending' | 'failed' | 'local_failed' | 'unchanged' }

async function syncActiveProducts(
  stationId: string,
  actor: PricingActor,
  products: FuelPricingProduct[],
  response: unknown,
  decimals: number,
): Promise<SyncOutcome[]> {
  const bank = toPriceBank(response)
  if (!bank) throw new Error('No valid active price bank available')
  const prices = activeFuelPrices(bank, decimals)
  const local: Array<{ item: FuelPricingProduct; saved: Awaited<ReturnType<typeof saveConfirmedFuelPriceRepo>> }> = []
  const results: SyncOutcome[] = []

  // Commit local price changes before making any cloud call.
  for (const item of products) {
    const price = item.gradeId ? prices.get(item.gradeId) : undefined
    if (price === undefined || price <= 0) {
      results.push({ productId: item.productId, status: 'local_failed' })
      continue
    }
    try {
      const saved = await saveConfirmedFuelPriceRepo(stationId, item.id, price)
      if (saved.needsSync) local.push({ item, saved })
      else results.push({ productId: item.productId, status: 'unchanged' })
    } catch {
      results.push({ productId: item.productId, status: 'local_failed' })
    }
  }
  if (!local.length) return results
  const online = await resolveProductOnlineStatus(stationId).catch(() => false)
  for (const { item, saved } of local) {
    if (!online) {
      results.push({ productId: item.productId, status: 'pending' })
      continue
    }
    let synced = false
    try {
      const response = await syncProductsToCloudService({
        stationId,
        products: [buildProductCloudSyncInput(saved.product, {
          createdByName: actor.fullName || actor.username || 'Forecourt pricing',
          isOnline: true,
        })],
      })
      synced = response.ok && !(response.data as { error?: unknown } | undefined)?.error
    } catch {
      // The local price is already saved. Never resend the DOMS mutation.
    }
    const status = synced ? 'synced' : 'failed'
    const recorded = await finishFuelPriceSyncRepo({
      stationId, productRecordId: item.id, revision: saved.revision, status,
    }).catch(() => false)
    results.push({ productId: item.productId, status: recorded ? status : 'pending' })
  }
  return results
}

type FuelPricingDeps = {
  getProducts: typeof getFuelPricingProducts
  execute: typeof executePosDomsCommand
  syncActive: typeof syncActiveProducts
}

const defaultDeps: FuelPricingDeps = {
  getProducts: getFuelPricingProducts,
  execute: executePosDomsCommand,
  syncActive: syncActiveProducts,
}

// Serialize the manual pricing page operations within this process. Existing
// legacy and cloud polling paths retain their own command contracts.
const busyStations = new Set<string>()
async function withManualPricingOperation<T>(stationId: string, run: () => Promise<T>) {
  if (busyStations.has(stationId)) {
    throw new FuelPricingInputError('A pricing operation is already running for this station')
  }
  busyStations.add(stationId)
  try {
    return await run()
  } finally {
    busyStations.delete(stationId)
  }
}

export async function changeFuelProductPrices(
  stationId: string,
  actor: PricingActor,
  input: { applyNow: boolean; effectiveAt?: string; entries: unknown; priceEncoding?: PriceEncoding },
  overrides: Partial<FuelPricingDeps> = {},
) {
  const deps = { ...defaultDeps, ...overrides }
  return await withManualPricingOperation(stationId, async () => {
    const { products, unitPriceDecimals } = await deps.getProducts(stationId)
    const entries = buildFuelPriceEntries(products, input.entries, unitPriceDecimals, input.priceEncoding)
    if (!input.applyNow && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(input.effectiveAt ?? '')) {
      throw new FuelPricingInputError('Select a valid controller-local activation date and time')
    }
    const result = await deps.execute(stationId, 'changeGradePrices', {
      applyNow: input.applyNow,
      ...(input.applyNow ? {} : { effectiveAt: input.effectiveAt }),
      entries: entries.map(({ gradeId, price }) => ({ gradeId, price })),
      replaceExistingAtSameActivation: !input.applyNow,
    }, { userId: actor.id })
    if (!result.success) return result
    const data = result.data
    if (!input.applyNow || data?.verifiedOnController !== true) {
      return { ...result, data: { ...data, productSync: [], productSyncDeferred: true } }
    }

    // A successful controller change remains successful even if catalogue or
    // proxy synchronization fails. The operator can reconcile without resending.
    try {
      const productSync = await deps.syncActive(
        stationId, actor, entries.map((entry) => entry.product),
        data.activePriceSet, unitPriceDecimals,
      )
      return { ...result, data: { ...data, productSync } }
    } catch {
      return { ...result, data: { ...data, productSync: [], productSyncDeferred: true } }
    }
  })
}

export async function reconcileActiveFuelProductPrices(
  stationId: string,
  actor: PricingActor,
  overrides: Partial<FuelPricingDeps> = {},
) {
  const deps = { ...defaultDeps, ...overrides }
  return await withManualPricingOperation(stationId, async () => {
    const { products, unitPriceDecimals } = await deps.getProducts(stationId)
    const result = await deps.execute(stationId, 'getGradePrices', { type: 'current' })
    if (!result.success) throw new Error('Unable to read the active DOMS price bank')
    const productSync = await deps.syncActive(
      stationId, actor, products.filter((product) => product.gradeId),
      result.data?.current, unitPriceDecimals,
    )
    return { productSync }
  })
}
