import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { JplCommandContext } from '@/src/platform/integrations/jpl/commands/contracts'
import type { ResolvedPricingCommandDeps } from '@/src/platform/integrations/jpl/commands/pricing/contracts'
import { ZERO_FC_DATE_TIME } from '@/src/platform/integrations/jpl/commands/pricing/mapping'
import { handleChangeGradePrices } from '@/src/platform/integrations/jpl/commands/pricing/scheduling'
import type { PosCommand } from '@/src/platform/integrations/jpl/types'

const context = (payload: Record<string, unknown>): JplCommandContext => ({
  stationId: 'station-1',
  cmd: { type: 'CHANGE_GRADE_PRICES', payload } as PosCommand,
  client: {},
  timeoutMs: 5000,
  posId: '07',
  fpOperationModeNo: 3,
  runtime: {
    assertAccessAllowed: async () => undefined,
    getGatewayState: () => ({}),
    ensureGatewayStarted: async () => undefined,
    getClient: () => null,
    getConfig: async () => ({}),
    getReplayStatus: async () => ({}),
  },
})

const bank = {
  FcPriceSetId: '01',
  FcPriceGroupId: ['01'],
  FcGradeId: ['01', '02'],
  FcPriceGroups: [['1000', '1900']],
}

function deps(
  overrides: Partial<ResolvedPricingCommandDeps> = {},
): ResolvedPricingCommandDeps {
  return {
    readPriceSetStatus: async () => ({
      response: { data: { FcPendingPriceSet: [] } },
      usedSubCode: '01H',
      usedName: 'FcPriceSetStatus_req',
      supportsPendingQueue: true,
    }),
    readCurrentPriceSet: async () => ({
      response: { data: bank },
      usedSubCode: '04H',
      usedName: 'FcPriceSet_req',
    }),
    readSpecificPriceSet: async () => ({
      response: null,
      usedSubCode: '04H',
      usedName: 'FcPriceSet_req',
    }),
    changePriceSet: async () => ({
      response: { data: { FcPriceSetId: '01' } },
      usedSubCode: '04H',
      usedName: 'change_FcPriceSet_req',
      preservesPendingQueue: true,
    }),
    clearPendingPriceSet: async () => ({
      response: {},
      usedSubCode: '00H',
      usedName: 'clear_PendingFcPriceSet_req',
    }),
    ...overrides,
  }
}

describe('DOMS immediate price changes', () => {
  it('uses the zero activation timestamp and verifies the active bank', async () => {
    const submitted: any[] = []
    let currentReads = 0

    const result = await handleChangeGradePrices(
      context({
        applyNow: true,
        entries: [{ gradeId: 2, price: '20.01' }],
      }),
      deps({
        readCurrentPriceSet: async () => {
          currentReads += 1
          return {
            response: {
              data:
                currentReads === 1
                  ? bank
                  : {
                      ...bank,
                      FcPriceGroups: [['1000', '2001']],
                    },
            },
            usedSubCode: '04H',
            usedName: 'FcPriceSet_req',
          }
        },
        changePriceSet: async (_client, _timeout, payload, options) => {
          submitted.push({ payload, options })
          return {
            response: { data: { FcPriceSetId: '01' } },
            usedSubCode: '04H',
            usedName: 'change_FcPriceSet_req',
            preservesPendingQueue: true,
          }
        },
      }),
    )

    assert.equal(submitted[0].payload.activationAt, ZERO_FC_DATE_TIME)
    assert.equal((result as any).data.applyNow, true)
    assert.equal((result as any).data.scheduled, null)
    assert.equal((result as any).data.verifiedOnController, true)
    assert.equal((result as any).data.verificationAttempts, 1)
    assert.equal(currentReads, 2)
  })

  it('verifies zero-padded wire integers across the entire price bank', async () => {
    const original = {
      ...bank,
      FcPriceGroupId: ['01', '02'],
      FcPriceGroups: [['001000', '001900'], ['001100', '002000']],
    }
    let reads = 0
    let writes = 0
    const result = await handleChangeGradePrices(
      context({ applyNow: true, entries: [{ gradeId: 2, price: 2500 }] }),
      deps({
        readCurrentPriceSet: async () => ({
          response: {
            data: ++reads === 1
              ? original
              : {
                  ...original,
                  FcPriceGroups: [['001000', '002500'], ['001100', '002500']],
                },
          },
          usedSubCode: '04H',
          usedName: 'FcPriceSet_req',
        }),
        changePriceSet: async (_client, _timeout, payload) => {
          writes++
          assert.deepEqual(payload.fcPriceGroups, [
            ['001000', '2500'],
            ['001100', '2500'],
          ])
          return {
            response: { data: { FcPriceSetId: '01' } },
            usedSubCode: '04H',
            usedName: 'change_FcPriceSet_req',
            preservesPendingQueue: true,
          }
        },
      }),
    )
    assert.equal((result as any).data.verifiedOnController, true)
    assert.equal((result as any).data.verificationAttempts, 1)
    assert.equal(reads, 2)
    assert.equal(writes, 1)
  })

  it('does not verify changed unrelated prices or malformed or incomplete banks', async () => {
    for (const matrix of [
      [['001001', '002500']],
      [['001000', '25.00']],
      [['001000']],
      [['001000', '002500'], ['001000', '002500']],
    ]) {
      let reads = 0
      const result = await handleChangeGradePrices(
        context({ applyNow: true, entries: [{ gradeId: 2, price: 2500 }] }),
        deps({
          readCurrentPriceSet: async () => ({
            response: {
              data: ++reads === 1 ? bank : { ...bank, FcPriceGroups: matrix },
            },
            usedSubCode: '04H',
            usedName: 'FcPriceSet_req',
          }),
        }),
      )
      assert.equal((result as any).data.verifiedOnController, false)
      assert.equal((result as any).data.verificationAttempts, 3)
    }
  })

  it('retries when DOMS initially returns the previous active price bank', async () => {
    let currentReads = 0
    const result = await handleChangeGradePrices(
      context({
        applyNow: true,
        entries: [{ gradeId: 2, price: '20.01' }],
      }),
      deps({
        readCurrentPriceSet: async () => {
          currentReads += 1
          return {
            response: {
              data:
                currentReads < 3
                  ? bank
                  : {
                      ...bank,
                      FcPriceGroups: [['1000', '2001']],
                    },
            },
            usedSubCode: '04H',
            usedName: 'FcPriceSet_req',
          }
        },
      }),
    )

    assert.equal((result as any).data.verifiedOnController, true)
    assert.equal((result as any).data.verificationAttempts, 2)
    assert.equal(currentReads, 3)
  })

  it('requires SUBC 04 when existing pending prices must be preserved', async () => {
    const submitted: any[] = []
    let statusReads = 0

    await handleChangeGradePrices(
      context({
        applyNow: true,
        entries: [{ gradeId: 2, price: '20.01' }],
      }),
      deps({
        readPriceSetStatus: async () => {
          statusReads += 1
          return {
            response: {
              data: {
                FcPendingPriceSet:
                  statusReads === 1
                    ? [
                        {
                          FcPriceSetId: '01',
                          PriceSetActivationDateAndTime: '20260904120000',
                        },
                      ]
                    : [],
              },
            },
            usedSubCode: '01H',
            usedName: 'FcPriceSetStatus_req',
            supportsPendingQueue: true,
          }
        },
        readCurrentPriceSet: async () => ({
          response: {
            data: {
              ...bank,
              FcPriceGroups: [['1000', '2001']],
            },
          },
          usedSubCode: '04H',
          usedName: 'FcPriceSet_req',
        }),
        changePriceSet: async (_client, _timeout, payload, options) => {
          submitted.push({ payload, options })
          return {
            response: { data: { FcPriceSetId: '01' } },
            usedSubCode: '04H',
            usedName: 'change_FcPriceSet_req',
            preservesPendingQueue: true,
          }
        },
      }),
    )

    assert.equal(submitted[0].options.requirePreservePendingQueue, true)
  })

  it('keeps scheduled changes on the pending-queue verification path', async () => {
    let statusReads = 0
    const result = await handleChangeGradePrices(
      context({
        effectiveAt: '2026-09-04T12:00',
        entries: [{ gradeId: 2, price: '20.01' }],
      }),
      deps({
        readPriceSetStatus: async () => {
          statusReads += 1
          return {
            response: {
              data: {
                FcPendingPriceSet:
                  statusReads === 1
                    ? []
                    : [
                        {
                          FcPriceSetId: '01',
                          PriceSetActivationDateAndTime: '20260904120000',
                        },
                      ],
              },
            },
            usedSubCode: '01H',
            usedName: 'FcPriceSetStatus_req',
            supportsPendingQueue: true,
          }
        },
      }),
    )

    assert.equal((result as any).data.applyNow, false)
    assert.equal((result as any).data.activationAt, '20260904120000')
    assert.equal((result as any).data.verifiedOnController, true)
    assert.equal((result as any).data.scheduled.activationAt, '20260904120000')
  })
})

it('explicit decimal POS updates use station precision once and preserve the other price-bank cells', async () => {
  for (const [decimals, input, expected] of [
    [0, 200, '200'], [1, '200.00', '2000'], [2, 25.34, '2534'], [3, '12.345', '12345'],
  ] as const) {
    let writes = 0
    let reads = 0
    let settingsReads = 0
    const result = await handleChangeGradePrices(
      context({ applyNow: true, priceEncoding: 'currency-decimal', entries: [{ gradeId: 2, price: input }] }),
      deps({
        getUnitPriceDecimals: async stationId => {
          assert.equal(stationId, 'station-1')
          settingsReads++
          return decimals
        },
        readCurrentPriceSet: async () => ({
          response: { data: ++reads === 1 ? bank : {
            ...bank, FcPriceGroups: [['1000', expected.padStart(6, '0')]],
          } },
          usedSubCode: '04H',
        }),
        changePriceSet: async (_client, _timeout, payload) => {
          writes++
          assert.deepEqual(payload.fcPriceGroups, [['1000', expected]])
          assert.equal(payload.activationAt, ZERO_FC_DATE_TIME)
          return { response: { accepted: true }, usedSubCode: '04H', preservesPendingQueue: true }
        },
      }),
    )
    assert.equal(result.ok, true)
    assert.equal(result.data?.verifiedOnController, true)
    assert.equal(writes, 1)
    assert.equal(settingsReads, 1)
  }
})

it('raw POS updates do not read station precision or rescale the price', async () => {
  const result = await handleChangeGradePrices(
    context({ applyNow: true, priceEncoding: 'doms-wire-integer', entries: [{ gradeId: 2, price: '20000' }] }),
    deps({
      getUnitPriceDecimals: async () => assert.fail('raw prices must not resolve precision'),
      readCurrentPriceSet: async () => ({
        response: { data: { ...bank, FcPriceGroups: [['1000', '020000']] } },
        usedSubCode: '04H',
      }),
      changePriceSet: async (_client, _timeout, payload) => {
        assert.deepEqual(payload.fcPriceGroups, [['1000', '20000']])
        return { response: { accepted: true }, usedSubCode: '04H', preservesPendingQueue: true }
      },
    }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.data?.verifiedOnController, true)
})

it('explicit decimal scheduled requests retain the original pending-queue semantics', async () => {
  let writes = 0
  let statusReads = 0
  const result = await handleChangeGradePrices(
    context({ effectiveAt: '2026-12-10T12:00', priceEncoding: 'currency-decimal', entries: [{ gradeId: 2, price: '12.345' }] }),
    deps({
      getUnitPriceDecimals: async () => 3,
      readPriceSetStatus: async () => ({
        response: { data: { FcPendingPriceSet: ++statusReads === 1 ? [] : [
          { FcPriceSetId: '01', PriceSetActivationDateAndTime: '20261210120000' },
        ] } },
        usedSubCode: '01H', supportsPendingQueue: true,
      }),
      changePriceSet: async (_client, _timeout, payload) => {
        writes++
        assert.deepEqual(payload.fcPriceGroups, [['1000', '12345']])
        assert.equal(payload.activationAt, '20261210120000')
        return { response: { accepted: true }, usedSubCode: '04H', preservesPendingQueue: true }
      },
    }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.data?.applyNow, false)
  assert.equal(result.data?.verifiedOnController, true)
  assert.equal(writes, 1)
})

it('invalid precision, unsupported encodings and out-of-range prices fail before controller I/O', async () => {
  for (const [encoding, price, precision] of [
    ['currency-decimal', '25.345', 2],
    ['currency-decimal', '10000.00', 2],
    ['currency-decimal', '25.34', 4],
    ['currency-decimal', '25.34', undefined],
    ['unknown', '20000', 2],
    ['doms-wire-integer', '1000000', 2],
    [undefined, '1000000', 2],
  ] as const) {
    let io = 0
    const result = await handleChangeGradePrices(
      context({ priceEncoding: encoding, effectiveAt: '2026-12-10T12:00', replaceExistingAtSameActivation: true, entries: [{ gradeId: 2, price }] }),
      deps({
        getUnitPriceDecimals: async () => {
          if (precision === undefined) throw new Error('settings unavailable')
          return precision
        },
        readPriceSetStatus: async () => { io++; throw new Error('unexpected status read') },
        readCurrentPriceSet: async () => { io++; throw new Error('unexpected bank read') },
        clearPendingPriceSet: async () => { io++; throw new Error('unexpected clear') },
        changePriceSet: async () => { io++; throw new Error('unexpected mutation') },
      }),
    )
    assert.equal(result.ok, false)
    assert.equal(result.accepted, false)
    assert.equal(io, 0)
  }
})
