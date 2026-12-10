import { z } from 'zod'

import { CURRENCY_PRICE_INPUT_PATTERN } from '@/src/shared/forecourt/priceEncoding'
import {
  CURRENCY_DECIMAL_PRICE_ENCODING,
  FUEL_PRICE_ENCODING,
  FUEL_PRICE_INPUT_PATTERN,
} from '../domain/fuelProductPricing'

const commonChangeFields = {
  applyNow: z.boolean(),
  effectiveAt: z.string().optional(),
}
export const fuelPriceChangeSchema = z.discriminatedUnion('priceEncoding', [
  z.object({
    ...commonChangeFields,
    priceEncoding: z.literal(FUEL_PRICE_ENCODING),
    entries: z.array(z.object({
      productId: z.string().uuid(),
      price: z.string().regex(FUEL_PRICE_INPUT_PATTERN),
    })).min(1).max(99),
  }),
  z.object({
    ...commonChangeFields,
    priceEncoding: z.literal(CURRENCY_DECIMAL_PRICE_ENCODING),
    entries: z.array(z.object({
      productId: z.string().uuid(),
      price: z.union([z.string().regex(CURRENCY_PRICE_INPUT_PATTERN), z.number().finite()]),
    })).min(1).max(99),
  }),
])

