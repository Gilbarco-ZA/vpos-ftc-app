import assert from 'node:assert/strict'
import { it } from 'node:test'

import { encodeCurrencyDecimalPrice } from '@/src/shared/forecourt/priceEncoding'

it('encodes monetary prices at each supported station precision using exact decimal arithmetic', () => {
  for (const [input, decimals, expected] of [
    ['200.00', 0, '200'],
    ['200.00', 1, '2000'],
    ['200.00', 2, '20000'],
    ['200.00', 3, '200000'],
    ['25.34', 2, '2534'],
    [25.34, 2, '2534'],
    [200, 2, '20000'],
    ['200', 2, '20000'],
    ['1.13', 2, '113'],
    ['12.345', 3, '12345'],
    ['00025.34000', 2, '2534'],
    ['0.001', 3, '1'],
    [0, 2, '0'],
  ] as const) {
    assert.equal(encodeCurrencyDecimalPrice(input, decimals), expected)
  }
})

it('enforces FC_PRICE_E range for decimal currency amounts at each precision', () => {
  for (const [decimals, max, overflow] of [
    [0, '999999', '1000000'],
    [1, '99999.9', '100000.0'],
    [2, '9999.99', '10000.00'],
    [3, '999.999', '1000.000'],
  ] as const) {
    assert.equal(encodeCurrencyDecimalPrice(max, decimals), '999999')
    assert.throws(() => encodeCurrencyDecimalPrice(overflow, decimals), /999999/)
  }
})

it('rejects nonrepresentable, malformed and ambiguous decimal amounts rather than rounding them', () => {
  for (const [input, decimals] of [
    ['12.345', 2], ['1.01', 1], ['1.1', 0], [1.001, 2],
    ['-1', 2], [-1, 2], ['25,34', 2], ['1e2', 2],
    ['25.', 2], ['.25', 2], ['25.34\n', 2], [' 25.34', 2],
    ['', 2], [null, 2], [true, 2], [Infinity, 2], [NaN, 2],
    [{ value: '25.34' }, 2], ['25.34', 4], ['25.34', -1], ['25.34', NaN],
  ] as const) {
    assert.throws(() => encodeCurrencyDecimalPrice(input, decimals))
  }
})
