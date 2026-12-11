import assert from 'node:assert/strict'
import { it } from 'node:test'

import {
  changeFuelProductPrices,
  reconcileActiveFuelProductPrices,
} from '@/src/modules/forecourt/application/fuelProductPricing'

const stationId = 'station-1'
const actor = { id: 'operator' }
const product = {
  id: 'fuel-record', productId: '2', productName: 'Fuel',
  productCode: 'G2', unitPrice: 20.26, currency: 'ZAR',
  gradeId: '02', lastSyncStatus: 'synced',
}
const request = { applyNow: true, entries: [{ productId: product.id, price: '20000' }] }
const bank = { data: { FcPriceSetId: '92', FcGradeId: ['02'], FcPriceGroupId: ['01'], FcPriceGroups: [['020000']] } }
const getProducts = async () => ({ products: [product], unitPriceDecimals: 2 })

it('syncs only selected products using verified active readback', async () => {
  const commands: unknown[] = []
  const result = await changeFuelProductPrices(stationId, actor, request, {
    getProducts,
    execute: async (station, command, body) => {
      commands.push({ station, command, body })
      return { success: true as const, message: '', data: { verifiedOnController: true, activePriceSet: bank } }
    },
    syncActive: async (station, user, products, active, decimals) => {
      assert.equal(station, stationId)
      assert.deepEqual(user, actor)
      assert.deepEqual(products, [product])
      assert.equal(active, bank)
      assert.equal(decimals, 2)
      return [{ productId: '2', status: 'synced' }]
    },
  })
  assert.deepEqual(commands, [{ station: stationId, command: 'changeGradePrices', body: { applyNow: true, entries: [{ gradeId: '02', price: '20000' }], replaceExistingAtSameActivation: false } }])
  assert.equal(result.success, true)
  assert.equal(result.success && result.data.productSync[0].status, 'synced')
})

it('does not save scheduled or unverified immediate prices', async () => {
  for (const applyNow of [true, false]) {
    const result = await changeFuelProductPrices(stationId, actor, {
      ...request, applyNow, effectiveAt: '2026-12-10T12:00',
    }, {
      getProducts,
      execute: async () => ({ success: true as const, message: '', data: { verifiedOnController: !applyNow } }),
      syncActive: async () => { assert.fail('must not sync an unactivated price') },
    })
    assert.equal(result.success && result.data.productSyncDeferred, true)
  }
})

it('reports deferred catalogue sync rather than failing an accepted DOMS change', async () => {
  const result = await changeFuelProductPrices(stationId, actor, request, {
    getProducts,
    execute: async () => ({ success: true as const, message: '', data: { verifiedOnController: true, activePriceSet: bank } }),
    syncActive: async () => { throw new Error('local persistence unavailable') },
  })
  assert.equal(result.success && result.data.productSyncDeferred, true)
})

it('reconciles using a read-only controller command without another price mutation', async () => {
  const commands: string[] = []
  const result = await reconcileActiveFuelProductPrices(stationId, actor, {
    getProducts,
    execute: async (_station, command, body) => {
      commands.push(command)
      assert.deepEqual(body, { type: 'current' })
      return { success: true as const, message: '', data: { current: bank } }
    },
    syncActive: async (_station, _actor, products, active) => {
      assert.deepEqual(products, [product])
      assert.equal(active, bank)
      return [{ productId: '2', status: 'synced' }]
    },
  })
  assert.deepEqual(commands, ['getGradePrices'])
  assert.equal(result.productSync[0].status, 'synced')
})

it('converts third-party decimal product updates exactly once before verified catalogue synchronization', async () => {
  for (const [unitPriceDecimals, input, wire, decoded] of [
    [0, 200, '200', 200],
    [1, '200.00', '2000', 200],
    [2, 25.34, '2534', 25.34],
    [3, '12.345', '12345', 12.345],
  ] as const) {
    let dispatched = 0
    let synchronized = 0
    const active = { data: {
      FcPriceSetId: '92', FcGradeId: ['02'], FcPriceGroupId: ['01'],
      FcPriceGroups: [[wire.padStart(6, '0')]],
    } }
    const result = await changeFuelProductPrices(stationId, actor, {
      applyNow: true, priceEncoding: 'currency-decimal',
      entries: [{ productId: product.id, price: input }],
    }, {
      getProducts: async () => ({ products: [product], unitPriceDecimals }),
      execute: async (_station, command, body) => {
        dispatched++
        assert.equal(command, 'changeGradePrices')
        assert.deepEqual(body.entries, [{ gradeId: '02', price: wire }])
        return { success: true as const, message: '', data: { verifiedOnController: true, activePriceSet: active } }
      },
      syncActive: async (_station, _actor, products, bank, decimals) => {
        synchronized++
        assert.deepEqual(products, [product])
        assert.equal(bank, active)
        assert.equal(decimals, unitPriceDecimals)
        assert.equal(Number(wire) / 10 ** decimals, decoded)
        return [{ productId: '2', status: 'synced' }]
      },
    })
    assert.equal(result.success, true)
    assert.equal(dispatched, 1)
    assert.equal(synchronized, 1)
  }
})

it('rejects unrepresentable decimal product updates before dispatch or catalogue sync', async () => {
  for (const price of ['25.345', '10000.00', 0]) {
    await assert.rejects(changeFuelProductPrices(stationId, actor, {
      applyNow: true, priceEncoding: 'currency-decimal',
      entries: [{ productId: product.id, price }],
    }, {
      getProducts,
      execute: async () => assert.fail('must not dispatch invalid input'),
      syncActive: async () => assert.fail('must not sync invalid input'),
    }))
  }
})
