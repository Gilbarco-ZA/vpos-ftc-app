import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  activeFuelPrices,
  buildFuelPriceEntries,
  encodeFuelPrice,
  previewFuelPrice,
  fuelPriceInputError,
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

  it('sends raw DOMS integer values without rescaling at any configured precision', () => {
    for (const decimals of [0, 1, 2, 3]) {
      assert.equal(encodeFuelPrice('20000', decimals), '20000')
      assert.equal(encodeFuelPrice('002500', decimals), '2500')
      assert.equal(encodeFuelPrice('999999', decimals), '999999')
    }
    assert.equal(previewFuelPrice('20000', 2), '200.00')
    assert.equal(previewFuelPrice('20000', 0), '20000')
    assert.equal(previewFuelPrice('20000', 3), '20.000')
    assert.equal(fuelPriceInputError('20000', 2), null)
    assert.match(fuelPriceInputError('9999999999', 2) ?? '', /999999/)
    for (const value of ['0', '-1', '25.00', '25,00', '1e3', '1000000', '9999999999', '']) {
      assert.throws(() => encodeFuelPrice(value, 2))
    }
    assert.throws(() => encodeFuelPrice('20000', 4))
    assert.throws(() => encodeFuelPrice('20000', -1))
  })

  it('decodes the verified raw bank exactly once for catalogue persistence', () => {
    const bank = {
      fcPriceGroupIds: ['01', '02'],
      fcGradeIds: ['05', '06'],
      fcPriceGroups: [['020000', '001000'], ['020000', '001000']],
    }
    assert.deepEqual([...activeFuelPrices(bank, 2)], [['05', 200], ['06', 10]])
    assert.deepEqual([...activeFuelPrices(bank, 0)], [['05', 20000], ['06', 1000]])
    assert.deepEqual([...activeFuelPrices(bank, 3)], [['05', 20], ['06', 1]])
  })

  it('rejects unmapped, unknown and duplicate product selections', () => {
    const entry = { productId: product.id, price: '20000' }
    assert.deepEqual(buildFuelPriceEntries([product], [entry], 2), [
      { product, gradeId: '02', price: '20000' },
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
