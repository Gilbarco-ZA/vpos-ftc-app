import assert from 'node:assert/strict'
import { it } from 'node:test'

import {
  buildFuelPriceEntries,
  encodeFuelPrice,
  fuelPriceInputError,
} from '@/src/modules/forecourt/domain/fuelProductPricing'
import { fuelPriceChangeSchema } from '@/src/modules/forecourt/application/fuelProductPricingRequest'
import {
  extractEntries,
  normalizePriceValue,
} from '@/src/platform/integrations/jpl/commands/pricing/mapping'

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

it('preserves the historical unmarked POS interpretation and supports explicit decimal aliases', () => {
  assert.equal(normalizePriceValue(200), '200')
  assert.equal(normalizePriceValue('200'), '200')
  assert.equal(normalizePriceValue('200.00'), '20000')
  assert.equal(normalizePriceValue(25.34), '2534')
  assert.equal(normalizePriceValue('12,34'), '1234')
  assert.equal(normalizePriceValue(12.345), '1235')
  assert.equal(normalizePriceValue('002500'), '002500')
  assert.equal(normalizePriceValue('999999'), '999999')
  for (const price of [200, '200', '200.00']) {
    assert.equal(normalizePriceValue(price, 'currency-decimal', 3), '200000')
  }
  assert.equal(normalizePriceValue('20000', 'doms-wire-integer', 3), '20000')
  for (const key of ['entries', 'gradePrices', 'prices', 'items']) {
    const entries = extractEntries({
      priceEncoding: 'currency-decimal', [key]: [{ gradeId: 2, pricePerLiter: '12.345' }],
    }, 3)
    assert.equal(entries[0].gradeId, '02')
    assert.equal(entries[0].price, '12345')
  }
  assert.equal(extractEntries({ priceEncoding: 'currency-decimal', gradeId: 2, amount: 200 }, 2)[0].price, '20000')
})

it('rejects ambiguous or invalid explicit requests instead of partially applying them', () => {
  for (const body of [
    { priceEncoding: 'unknown', price: '200.00' },
    { priceEncoding: 'currency-decimal', price_e: '20000' },
    { priceEncoding: 'currency-decimal', price: '25.34', amount: '20.00' },
    { priceEncoding: 'currency-decimal', entries: [{ gradeId: 2, price: 25.34 }, { gradeId: 3 }] },
    { priceEncoding: 'currency-decimal', entries: [{ gradeId: 2, price: 25.34 }, null] },
    { priceEncoding: 'doms-wire-integer', price: '25.34' },
    { priceEncoding: 'currency-decimal', price: '10000.00' },
    { priceEncoding: 'currency-decimal', price: '25.345' },
    { priceEncoding: 'doms-wire-integer', price: '1000000' },
  ]) {
    assert.throws(() => extractEntries(body, 2))
  }
  assert.throws(() => extractEntries({ priceEncoding: 'currency-decimal', gradeId: 2, price: 200 }))
  for (const value of [-1, '1000000', 1000000, '10000.00']) {
    assert.throws(() => normalizePriceValue(value))
  }
})
