import assert from 'node:assert/strict'
import { it } from 'node:test'

import {
  buildFuelPriceEntries,
  encodeFuelPrice,
  fuelPriceInputError,
} from '@/src/modules/forecourt/domain/fuelProductPricing'
import { fuelPriceChangeSchema } from '@/src/modules/forecourt/application/fuelProductPricingRequest'
import { extractEntries } from '@/src/platform/integrations/jpl/commands/pricing/mapping'

const productId = 'a4016d78-20de-4e0b-867d-2aa1721bb1a1'
const product = {
  id: productId, productId: '2', productName: 'Fuel', productCode: 'G2',
  unitPrice: 20.26, currency: 'ZAR', gradeId: '02', lastSyncStatus: 'synced',
}
const request = (priceEncoding: unknown, price: unknown) => ({
  priceEncoding, applyNow: true, entries: [{ productId, price }],
})

it('product pricing request schema accepts both explicit encodings without changing the raw UI contract', () => {
  assert.equal(fuelPriceChangeSchema.safeParse(request('doms-wire-integer', '20000')).success, true)
  assert.equal(fuelPriceChangeSchema.safeParse(request('doms-wire-integer', '200.00')).success, false)
  assert.equal(fuelPriceChangeSchema.safeParse(request('doms-wire-integer', 200)).success, false)
  for (const amount of ['200.00', 200, 25.34, '25.34']) {
    const parsed = fuelPriceChangeSchema.safeParse(request('currency-decimal', amount))
    assert.equal(parsed.success, true)
    if (parsed.success) assert.equal(parsed.data.entries[0].price, amount)
  }
  for (const amount of ['25,34', '1e2', null, true, Infinity, {}, '']) {
    assert.equal(fuelPriceChangeSchema.safeParse(request('currency-decimal', amount)).success, false)
  }
  for (const encoding of [undefined, null, 'unknown']) {
    assert.equal(fuelPriceChangeSchema.safeParse(request(encoding, '20000')).success, false)
  }
  assert.equal(fuelPriceInputError('200.00', 2) !== null, true)
  assert.equal(fuelPriceInputError('20000', 2), null)
})

it('maps the selected imported Fuel product once to its controller grade and raw wire amount', () => {
  for (const [encoding, price, decimals, expected] of [
    ['doms-wire-integer', '20000', 2, '20000'],
    ['currency-decimal', '200.00', 2, '20000'],
    ['currency-decimal', 200, 2, '20000'],
    ['currency-decimal', 25.34, 2, '2534'],
    ['currency-decimal', '12.345', 3, '12345'],
  ] as const) {
    const entries = buildFuelPriceEntries([product], request(encoding, price).entries, decimals, encoding)
    assert.deepEqual(entries, [{ product, gradeId: '02', price: expected }])
    assert.equal(extractEntries({ entries }).at(0)?.price, expected)
  }
  assert.throws(() => encodeFuelPrice('0.00', 2, 'currency-decimal'), /greater than zero/)
  assert.throws(() => encodeFuelPrice('12.345', 2, 'currency-decimal'), /not representable/)
  assert.throws(() => buildFuelPriceEntries([{ ...product, gradeId: null }], request('currency-decimal', 25.34).entries, 2, 'currency-decimal'), /mapped Fuel product/)
})

it('validates all selected product entries before returning a controller payload', () => {
  const other = { ...product, id: '663230ef-58b2-40d6-92c0-b3d9606f87bb', gradeId: '03' }
  const entries = [{ productId, price: '25.34' }, { productId: other.id, price: '12.345' }]
  assert.throws(() => buildFuelPriceEntries([product, other], entries, 2, 'currency-decimal'), /not representable/)
  assert.throws(() => buildFuelPriceEntries([product, other], [entries[0], entries[0]], 2, 'currency-decimal'), /distinct/)
  const scheduled = { ...request('currency-decimal', '25.34'), applyNow: false, effectiveAt: '2026-12-11T12:00' }
  assert.deepEqual(fuelPriceChangeSchema.parse(scheduled), scheduled)
})
