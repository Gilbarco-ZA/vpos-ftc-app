import { badRequest, ok } from '@/src/platform/web/api/response'
import { defineGetRoute, defineMutationRoute } from '@/src/shared/http/defineRoute'
import {
  changeFuelProductPrices,
  getFuelPricingProducts,
  reconcileActiveFuelProductPrices,
} from '@/src/modules/forecourt/application/fuelProductPricing'

import { fuelPriceChangeSchema } from '@/src/modules/forecourt/application/fuelProductPricingRequest'

import {
  CURRENCY_DECIMAL_PRICE_ENCODING,
  FUEL_PRICE_ENCODING,
  FuelPricingInputError,
} from '@/src/modules/forecourt/domain/fuelProductPricing'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export const GET = defineGetRoute({
  roles: ['administrator', 'manager'],
  handler: async (_req, { user }) => ok(await getFuelPricingProducts(user.stationId)),
})

export const POST = defineMutationRoute({
  roles: ['administrator', 'manager'],
  handler: async (_req, { user, body }) => {
    if (body?.action === 'reconcile') {
      return ok(await reconcileActiveFuelProductPrices(user.stationId, user))
    }
    // Require an explicit encoding; stale clients cannot silently change units.
    if (body?.priceEncoding !== FUEL_PRICE_ENCODING &&
        body?.priceEncoding !== CURRENCY_DECIMAL_PRICE_ENCODING) {
      return badRequest('Specify priceEncoding as doms-wire-integer or currency-decimal. Reload an older pricing page.')
    }
    const parsed = fuelPriceChangeSchema.safeParse(body)
    if (!parsed.success) return badRequest('Invalid Fuel product price update')
    try {
      const result = await changeFuelProductPrices(user.stationId, user, parsed.data)
      if (!result.success) return badRequest(result.message || 'Unable to confirm DOMS price update')
      return ok(result.data)
    } catch (error) {
      if (error instanceof FuelPricingInputError) return badRequest(error.message)
      throw error
    }
  },
})
