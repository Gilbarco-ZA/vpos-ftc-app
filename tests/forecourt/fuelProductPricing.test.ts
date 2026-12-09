import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  activeFuelPrices,
  buildFuelPriceEntries,
  encodeFuelPrice,
  resolveImportedFuelGrade,
  type FuelPricingProduct,
} from '../../src/modules/forecourt/domain/fuelProductPricing'

const product: FuelPricingProduct = {
  id: 'c9dc5ed0-9543-45b7-904c-f74e23561433',
  productId: '2',
  productName: 'Fuel grade 2',
  productCode: 'G2',
  unitPrice: 20.26,
  currency: 'ZAR',
  gradeId: '02',
  lastSyncStatus: 'synced',
}

describe('Fuel pricing catalogue policy', () => {
  it('uses the imported product UUID and never guesses from a numeric product ID', () => {
    assert.equal(resolveImportedFuelGrade(product.id, { '2': product.id }), '02')
    assert.equal(resolveImportedFuelGrade(product.id, { '2': 'another-product' }), null)
    assert.equal(resolveImportedFuelGrade(product.id, { '2': product.id, '3': product.id }), null)
    assert.equal(resolveImportedFuelGrade(product.id, { '02': product.id, '2': 'another-product' }), null)
  })

  it('converts decimal prices with exact configured scaling', () => {
    assert.equal(encodeFuelPrice('25.00', 2), '2500')
    assert.equal(encodeFuelPrice('25', 2), '2500')
    assert.equal(encodeFuelPrice('25.123', 3), '25123')
    assert.equal(encodeFuelPrice('2500', 0), '2500')
    for (const value of ['0', '-1', '25.001', '25,00', '1e3', '10000.00', '']) {
      assert.throws(() => encodeFuelPrice(value, 2))
    }
  })

  it('rejects unmapped, unknown and duplicate product selections', () => {
    const entry = { productId: product.id, price: '25.00' }
    assert.deepEqual(buildFuelPriceEntries([product], [entry], 2), [
      { product, gradeId: '02', price: '2500' },
    ])
    assert.throws(() => buildFuelPriceEntries([product], [{ ...entry, productId: '2' }], 2))
    assert.throws(() => buildFuelPriceEntries([{ ...product, gradeId: null }], [entry], 2))
    assert.throws(() => buildFuelPriceEntries([product, { ...product, id: 'other' }], [entry, { ...entry, productId: 'other' }], 2))
  })

  it('uses group 01 when present and otherwise the first controller group', () => {
    const bank = {
      fcPriceGroupIds: ['02', '01'],
      fcGradeIds: ['01', '02'],
      fcPriceGroups: [['002600', '002140'], ['002500', '002026']],
    }
    assert.deepEqual([...activeFuelPrices(bank, 2)], [['01', 25], ['02', 20.26]])
    assert.deepEqual([...activeFuelPrices({ ...bank, fcPriceGroupIds: ['02', '03'] }, 2)], [['01', 26], ['02', 21.4]])
  })

  it('rejects incomplete, malformed and duplicate banks before catalogue writes', () => {
    const bank = {
      fcPriceGroupIds: ['01'],
      fcGradeIds: ['01', '02'],
      fcPriceGroups: [['002500', '002026']],
    }
    assert.throws(() => activeFuelPrices({ ...bank, fcPriceGroups: [['002500']] }, 2))
    assert.throws(() => activeFuelPrices({ ...bank, fcPriceGroups: [['002500', '25.00']] }, 2))
    assert.throws(() => activeFuelPrices({ ...bank, fcGradeIds: ['01', '01'] }, 2))
    assert.throws(() => activeFuelPrices({ ...bank, fcPriceGroups: [] }, 2))
  })
})
