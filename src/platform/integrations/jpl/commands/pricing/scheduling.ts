import type { JplCommandContext } from '@/src/platform/integrations/jpl/commands/contracts'

import { logger } from '@/src/shared/utils/logger'
import { CURRENCY_DECIMAL_PRICE_ENCODING } from '@/src/shared/forecourt/priceEncoding'

import type { PriceEntry, ResolvedPricingCommandDeps } from './contracts'
import {
  extractEntries,
  extractExplicitPriceBank,
  extractPendingPriceSets,
  mergePriceBank,
  toFcDateTime,
  toId2String,
  toPriceBank,
  ZERO_FC_DATE_TIME,
} from './mapping'
import { verifyImmediatePriceChange } from './verification'

export async function handleClearPendingPriceSet(
  context: JplCommandContext,
  deps: ResolvedPricingCommandDeps,
) {
  const { client, cmd, timeoutMs } = context
  const payload = ((cmd as any).payload ?? {}) as Record<string, unknown>
  const fcPriceSetId = toId2String(
    payload.fcPriceSetId ?? payload.FcPriceSetId ?? payload.priceSetId,
    '00',
  )
  const activationAt = toFcDateTime(
    payload.activationAt ??
      payload.priceSetActivationDateAndTime ??
      payload.PriceSetActivationDateAndTime,
  )
  const responseResult = await deps.clearPendingPriceSet(
    client,
    timeoutMs,
    fcPriceSetId,
    activationAt,
  )
  const statusAfterResult = await deps.readPriceSetStatus(client, timeoutMs)

  return {
    ok: true,
    accepted: true,
    data: {
      fcPriceSetId,
      activationAt,
      response: responseResult.response,
      responseSubCode: responseResult.usedSubCode,
      statusAfter: statusAfterResult.response,
      capabilities: {
        priceSetStatusSubCode: statusAfterResult.usedSubCode,
        supportsPendingQueue: statusAfterResult.supportsPendingQueue,
        clearPendingPriceSetSubCode: responseResult.usedSubCode,
      },
    },
  }
}

export async function handleChangeGradePrices(
  context: JplCommandContext,
  deps: ResolvedPricingCommandDeps,
) {
  const { client, cmd, timeoutMs } = context
  const payload = ((cmd as any).payload ?? {}) as Record<string, unknown>
  let precision: number | undefined
  if (payload.priceEncoding === CURRENCY_DECIMAL_PRICE_ENCODING) {
    try {
      precision = await deps.getUnitPriceDecimals?.(context.stationId)
    } catch {
      return { ok: false, accepted: false, error: 'Unable to resolve station unit-price precision' }
    }
  }
  let entries: PriceEntry[]
  try {
    entries = extractEntries(payload, precision)
  } catch (error) {
    return {
      ok: false,
      accepted: false,
      error: error instanceof Error ? error.message : 'Invalid price entries',
    }
  }
  if (!entries.length) {
    return {
      ok: false,
      accepted: false,
      error: 'No price entries were provided',
    }
  }

  const requestedActivation =
    payload.activationAt ?? payload.effectiveAt ?? payload.effectiveDate
  const applyNow = payload.applyNow === true || requestedActivation == null
  const activationAt = applyNow
    ? ZERO_FC_DATE_TIME
    : toFcDateTime(requestedActivation)
  const requestedBy =
    String(
      payload.requestedBy ?? payload.userId ?? payload.UserId ?? 'system',
    ).trim() || 'system'

  const statusBeforeResult = await deps.readPriceSetStatus(client, timeoutMs)
  const statusBefore = statusBeforeResult.response
  const pendingBefore = statusBeforeResult.supportsPendingQueue
    ? extractPendingPriceSets(statusBefore)
    : []
  const warnings: string[] = []
  if (!applyNow && !statusBeforeResult.supportsPendingQueue) {
    warnings.push(
      'This controller only supports FcPriceSetStatus SUBC 00H, so pending scheduled price sets cannot be listed or verified.',
    )
  }

  let currentResponse: any = null
  let currentPriceSetSubCode: string | undefined
  try {
    const currentPriceSetResult = await deps.readCurrentPriceSet(
      client,
      timeoutMs,
    )
    currentResponse = currentPriceSetResult.response
    currentPriceSetSubCode = currentPriceSetResult.usedSubCode
  } catch {
    currentResponse = null
  }

  const baseBank =
    toPriceBank(currentResponse) ?? extractExplicitPriceBank(payload)
  if (!baseBank) {
    return {
      ok: false,
      accepted: false,
      error:
        'Unable to resolve the active DOMS price bank. Provide a full price bank payload or load prices on the controller first.',
    }
  }

  const mergedBank = mergePriceBank(baseBank, entries)
  // Full price-bank cells are always FC_PRICE_E wire integers, never currency
  // amounts. Reject invalid cells before any pending-set clear or mutation.
  if (mergedBank.fcPriceGroups.some(row => row.some(price => !/^\d{1,6}$/.test(price)))) {
    return { ok: false, accepted: false, error: 'DOMS price bank contains an invalid FC_PRICE_E value' }
  }
  if (
    !applyNow &&
    statusBeforeResult.supportsPendingQueue &&
    (payload.clearExistingAtSameActivation ??
      payload.replaceExistingAtSameActivation) === true
  ) {
    const toClear = pendingBefore.filter(
      (item) =>
        item.activationAt === activationAt &&
        item.fcPriceSetId === mergedBank.fcPriceSetId,
    )
    for (const item of toClear) {
      await deps.clearPendingPriceSet(
        client,
        timeoutMs,
        item.fcPriceSetId,
        item.activationAt,
      )
    }
  }

  const responseResult = await deps.changePriceSet(
    client,
    timeoutMs,
    {
      userId: requestedBy,
      fcPriceSetId: mergedBank.fcPriceSetId,
      fcPriceGroupIds: mergedBank.fcPriceGroupIds,
      fcGradeIds: mergedBank.fcGradeIds,
      fcPriceGroups: mergedBank.fcPriceGroups,
      activationAt,
    },
    { requirePreservePendingQueue: pendingBefore.length > 0 },
  )
  if (!responseResult.preservesPendingQueue) {
    warnings.push(
      `The controller accepted the price change via change_FcPriceSet ${responseResult.usedSubCode}, which can clear existing pending price sets automatically.`,
    )
  }

  const statusAfterResult = await deps.readPriceSetStatus(client, timeoutMs)
  const statusAfter = statusAfterResult.response

  if (applyNow) {
    const verification = await verifyImmediatePriceChange({
      client,
      timeoutMs,
      deps,
      expectedBank: mergedBank,
      changePriceSetSubCode: responseResult.usedSubCode,
      fallbackCurrentPriceSetSubCode: currentPriceSetSubCode,
    })

    return {
      ok: true,
      accepted: true,
      data: {
        requestedBy,
        activationAt,
        applyNow: true,
        scheduled: null,
        controllerAccepted: true,
        verifiedOnController: verification.verifiedOnController,
        verificationAttempts: verification.verificationAttempts,
        verificationError: verification.verificationError,
        response: responseResult.response,
        responseSubCode: responseResult.usedSubCode,
        statusBefore,
        statusAfter,
        activePriceSet: verification.activePriceSet,
        priceBank: mergedBank,
        warnings,
        capabilities: {
          priceSetStatusSubCode: statusBeforeResult.usedSubCode,
          supportsPendingQueue: statusBeforeResult.supportsPendingQueue,
          currentPriceSetSubCode: verification.currentPriceSetSubCode,
          changePriceSetSubCode: responseResult.usedSubCode,
        },
      },
    }
  }

  const pendingAfter = statusAfterResult.supportsPendingQueue
    ? extractPendingPriceSets(statusAfter)
    : []
  const requestedPending = pendingAfter.find(
    (item) =>
      item.activationAt === activationAt &&
      item.fcPriceSetId === mergedBank.fcPriceSetId,
  )

  if (!requestedPending) {
    logger.warn('[jpl]', {
      msg: 'price scheduling accepted without queue verification',
      activationAt,
      fcPriceSetId: mergedBank.fcPriceSetId,
      changePriceSetSubCode: responseResult.usedSubCode,
      priceSetStatusSubCode: statusAfterResult.usedSubCode,
      supportsPendingQueue: statusAfterResult.supportsPendingQueue,
    })
  }

  return {
    ok: true,
    accepted: true,
    data: {
      requestedBy,
      activationAt,
      applyNow: false,
      scheduled: requestedPending ?? null,
      controllerAccepted: true,
      verifiedOnController: Boolean(requestedPending),
      response: responseResult.response,
      responseSubCode: responseResult.usedSubCode,
      statusBefore,
      statusAfter,
      priceBank: mergedBank,
      warnings,
      capabilities: {
        priceSetStatusSubCode: statusBeforeResult.usedSubCode,
        supportsPendingQueue: statusBeforeResult.supportsPendingQueue,
        currentPriceSetSubCode,
        changePriceSetSubCode: responseResult.usedSubCode,
      },
    },
  }
}
