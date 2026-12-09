import { z } from 'zod'

import { badRequest, ok } from '@/src/platform/web/api/response'
import { defineGetRoute, defineMutationRoute } from '@/src/shared/http/defineRoute'
import {
  changeFuelProductPrices,
  getFuelPricingProducts,
  reconcileActiveFuelProductPrices,
} from '@/src/modules/forecourt/application/fuelProductPricing'

import { FuelPricingInputError } from '@/src/modules/forecourt/domain/fuelProductPricing'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const changeSchema = z.object({
  applyNow: z.boolean(),
  effectiveAt: z.string().optional(),
  entries: z.array(z.object({
    productId: z.string().uuid(),
    price: z.string().regex(/^\d{1,6}(?:\.\d{1,3})?$/),
  })).min(1).max(99),
})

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
    const parsed = changeSchema.safeParse(body)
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
