import {
  CURRENCY_DECIMAL_PRICE_ENCODING,
  DOMS_WIRE_PRICE_ENCODING,
  encodeCurrencyDecimalPrice,
  MAX_DOMS_WIRE_PRICE,
} from '@/src/shared/forecourt/priceEncoding'

import type { PriceBank, PriceEntry } from './contracts'

export const ZERO_FC_DATE_TIME = '00000000000000'

const pick = (value: any, keys: string[]) => {
  for (const key of keys) {
    if (value && Object.prototype.hasOwnProperty.call(value, key)) {
      return value[key]
    }
  }
  return undefined
}

const unwrapValue = (value: any) => {
  if (value && typeof value === 'object' && 'value' in value) {
    return value.value
  }
  return value
}

export const toId2String = (value: unknown, fallback = '00') => {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return value.trim().padStart(2, '0')
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return String(Math.max(0, Math.trunc(parsed))).padStart(2, '0')
}

const toRequestData = (response: any) => response?.data ?? response ?? {}

const formatFcDateTime = (date: Date) => {
  const yyyy = String(date.getFullYear()).padStart(4, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${yyyy}${mm}${dd}${hh}${mi}${ss}`
}

export const toFcDateTime = (value: unknown): string => {
  if (value == null || value === '') return ZERO_FC_DATE_TIME
  if (value instanceof Date) return formatFcDateTime(value)

  const text = String(value).trim()
  if (!text) return ZERO_FC_DATE_TIME
  if (/^\d{14}$/.test(text)) return text
  if (/^\d{8}$/.test(text)) return `${text}000000`

  const localDateMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (localDateMatch) {
    return `${localDateMatch[1]}${localDateMatch[2]}${localDateMatch[3]}000000`
  }

  const localDateTimeMatch = text.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/,
  )
  if (localDateTimeMatch) {
    const [, yyyy, mm, dd, hh, mi, ss = '00'] = localDateTimeMatch
    return `${yyyy}${mm}${dd}${hh}${mi}${ss}`
  }

  const normalized =
    text.includes(',') && !text.includes('.') ? text.replace(',', '.') : text
  const date = new Date(normalized)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid effective date/time: ${text}`)
  }
  return formatFcDateTime(date)
}

const validateWirePrice = (text: string): string => {
  if (text !== text.trim() || !/^\d+$/.test(text) || Number(text) > MAX_DOMS_WIRE_PRICE) {
    throw new Error('DOMS FC_PRICE_E requires an integer from 0 to 999999')
  }
  return text.length <= 6 ? text : text.replace(/^0+(?=\d)/, '')
}

export const normalizePriceValue = (
  value: unknown,
  encoding?: unknown,
  unitPriceDecimals?: number,
): string => {
  if (encoding === CURRENCY_DECIMAL_PRICE_ENCODING) {
    if (unitPriceDecimals === undefined) {
      throw new Error('Station unit-price precision is unavailable')
    }
    return encodeCurrencyDecimalPrice(value, unitPriceDecimals)
  }

  if (encoding === DOMS_WIRE_PRICE_ENCODING) {
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error('Invalid raw DOMS price')
    }
    return validateWirePrice(String(value))
  }
  if (encoding !== undefined) throw new Error('Unsupported fuel price encoding')

  // Preserve the historical unmarked POS contract: integer values are wire
  // prices, decimal values are rounded to two decimal places. New clients
  // should use the explicit encoding for station-aware currency amounts.
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0) throw new Error('Invalid price value')
    return validateWirePrice(String(Number.isInteger(value) ? value : Math.round(value * 100)))
  }
  const text = String(value ?? '').trim()
  if (!text) throw new Error('Missing price value')
  if (/^\d+$/.test(text)) return validateWirePrice(text)

  const normalized = text.replace(/,/g, '.')
  if (/^\d+(\.\d+)?$/.test(normalized)) {
    return validateWirePrice(String(Math.round(Number(normalized) * 100)))
  }
  throw new Error('Invalid price value')
}

const asIdList = (input: unknown): string[] => {
  if (!Array.isArray(input)) return []
  return input
    .map((item) =>
      toId2String(
        pick(item, ['FcPriceGroupId', 'FcGradeId', 'id', 'value']) ?? item,
        '',
      ),
    )
    .filter(Boolean)
}

const asPriceMatrix = (input: unknown): string[][] => {
  if (!Array.isArray(input)) return []
  return input.map((row) => {
    if (!Array.isArray(row)) return []
    return row.map((cell) => {
      const raw = unwrapValue(
        pick(cell, ['Price_e', 'Price', 'price', 'value']) ?? cell,
      )
      return String(raw ?? '').trim()
    })
  })
}

export const extractEntries = (
  payload: Record<string, unknown>,
  unitPriceDecimals?: number,
): PriceEntry[] => {
  const encoding = payload.priceEncoding
  if (encoding !== undefined &&
      encoding !== DOMS_WIRE_PRICE_ENCODING &&
      encoding !== CURRENCY_DECIMAL_PRICE_ENCODING) {
    throw new Error('Unsupported fuel price encoding')
  }
  const explicit = encoding !== undefined
  const priceOf = (obj: Record<string, unknown>) => {
    if (encoding === CURRENCY_DECIMAL_PRICE_ENCODING && obj.price_e != null) {
      throw new Error('price_e is a raw DOMS wire field; use price for currency-decimal input')
    }
    const prices = [obj.price, obj.price_e, obj.pricePerLiter, obj.amount, obj.value]
    if (explicit && prices.filter(value => value != null).length > 1) {
      throw new Error('Specify one price field per entry')
    }
    return prices.find(value => value != null)
  }

  const listCandidates = [
    payload.entries,
    payload.gradePrices,
    payload.prices,
    payload.items,
  ]

  for (const candidate of listCandidates) {
    if (!Array.isArray(candidate)) continue
    const entries: PriceEntry[] = []

    for (const item of candidate) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        if (explicit) throw new Error('Invalid price entry')
        continue
      }
      const obj = item as Record<string, unknown>
      const rawPrice = priceOf(obj)
      if (rawPrice == null) {
        if (explicit) throw new Error('Missing price value')
        continue
      }

      entries.push({
        productId:
          obj.productId != null ? toId2String(obj.productId, '') : undefined,
        gradeId:
          obj.gradeId != null
            ? toId2String(obj.gradeId, '')
            : obj.fcGradeId != null
              ? toId2String(obj.fcGradeId, '')
              : undefined,
        priceGroupId:
          obj.priceGroupId != null
            ? toId2String(obj.priceGroupId, '')
            : obj.fcPriceGroupId != null
              ? toId2String(obj.fcPriceGroupId, '')
              : undefined,
        price: normalizePriceValue(rawPrice, encoding, unitPriceDecimals),
      })
    }

    if (entries.length || explicit) return entries
  }

  const rawPrice = priceOf(payload)
  if (rawPrice == null) return []

  return [
    {
      productId:
        payload.productId != null
          ? toId2String(payload.productId, '')
          : undefined,
      gradeId:
        payload.gradeId != null
          ? toId2String(payload.gradeId, '')
          : payload.fcGradeId != null
            ? toId2String(payload.fcGradeId, '')
            : undefined,
      priceGroupId:
        payload.priceGroupId != null
          ? toId2String(payload.priceGroupId, '')
          : payload.fcPriceGroupId != null
            ? toId2String(payload.fcPriceGroupId, '')
            : undefined,
      price: normalizePriceValue(rawPrice, encoding, unitPriceDecimals),
    },
  ]
}

export const extractExplicitPriceBank = (
  payload: Record<string, unknown>,
): PriceBank | null => {
  const fcPriceSetId = toId2String(
    payload.fcPriceSetId ?? payload.FcPriceSetId,
    '',
  )
  const fcPriceGroupIds = asIdList(
    payload.fcPriceGroupIds ?? payload.FcPriceGroupId,
  )
  const fcGradeIds = asIdList(payload.fcGradeIds ?? payload.FcGradeId)
  const fcPriceGroups = asPriceMatrix(
    payload.fcPriceGroups ?? payload.FcPriceGroups,
  )

  if (
    !fcPriceSetId ||
    !fcPriceGroupIds.length ||
    !fcGradeIds.length ||
    !fcPriceGroups.length
  ) {
    return null
  }

  return {
    fcPriceSetId,
    fcPriceGroupIds,
    fcGradeIds,
    fcPriceGroups,
    fcPriceSetDateAndTime:
      String(
        payload.fcPriceSetDateAndTime ??
          payload.FcPriceSetDateAndTime ??
          payload.PriceSetActivationDateAndTime ??
          '',
      ).trim() || undefined,
    userId: String(payload.userId ?? payload.UserId ?? '').trim() || undefined,
  }
}

export const toPriceBank = (response: any): PriceBank | null => {
  const data = toRequestData(response)
  const fcPriceSetId = toId2String(
    pick(data, ['FcPriceSetId', 'fcPriceSetId', 'priceSetId']),
    '',
  )
  const fcPriceGroupIds = asIdList(
    pick(data, ['FcPriceGroupId', 'fcPriceGroupId', 'priceGroups']),
  )
  const fcGradeIds = asIdList(pick(data, ['FcGradeId', 'fcGradeId', 'grades']))
  const fcPriceGroups = asPriceMatrix(
    pick(data, ['FcPriceGroups', 'fcPriceGroups', 'Price', 'prices', 'Prices']),
  )

  if (
    !fcPriceSetId ||
    !fcPriceGroupIds.length ||
    !fcGradeIds.length ||
    !fcPriceGroups.length
  ) {
    return null
  }

  return {
    fcPriceSetId,
    fcPriceGroupIds,
    fcGradeIds,
    fcPriceGroups,
    fcPriceSetDateAndTime:
      String(
        pick(data, [
          'FcPriceSetDateAndTime',
          'fcPriceSetDateAndTime',
          'PriceSetActivationDateAndTime',
        ]) ?? '',
      ).trim() || undefined,
    userId: String(pick(data, ['UserId', 'userId']) ?? '').trim() || undefined,
  }
}

export type PendingPriceSet = {
  fcPriceSetId: string
  activationAt: string
}

export const extractPendingPriceSets = (response: any): PendingPriceSet[] => {
  const data = toRequestData(response)
  const pending = pick(data, [
    'FcPendingPriceSet',
    'fcPendingPriceSet',
    'pending',
  ])
  if (!Array.isArray(pending)) return []

  return pending
    .map((item) => {
      const fcPriceSetId = toId2String(
        pick(item, ['FcPriceSetId', 'fcPriceSetId', 'priceSetId']),
        '',
      )
      const activationAt = String(
        pick(item, [
          'PriceSetActivationDateAndTime',
          'priceSetActivationDateAndTime',
          'activationAt',
        ]) ?? '',
      ).trim()
      if (!fcPriceSetId || !activationAt) return null
      return { fcPriceSetId, activationAt }
    })
    .filter((item): item is PendingPriceSet => Boolean(item))
}

export const mergePriceBank = (
  base: PriceBank,
  entries: PriceEntry[],
): PriceBank => {
  const fcGradeIds = [...base.fcGradeIds]
  const fcPriceGroupIds = [...base.fcPriceGroupIds]
  const fcPriceGroups = base.fcPriceGroups.map((row) => [...row])

  while (fcPriceGroups.length < fcPriceGroupIds.length) {
    fcPriceGroups.push(Array(fcGradeIds.length).fill('0'))
  }
  for (let rowIndex = 0; rowIndex < fcPriceGroups.length; rowIndex++) {
    const row = fcPriceGroups[rowIndex] ?? []
    while (row.length < fcGradeIds.length) row.push('0')
    fcPriceGroups[rowIndex] = row
  }

  for (const entry of entries) {
    const targetGradeId = entry.gradeId || entry.productId
    if (!targetGradeId) {
      throw new Error(
        'Each scheduled price entry must include productId or gradeId',
      )
    }

    const gradeIndex = fcGradeIds.findIndex(
      (gradeId) => gradeId === targetGradeId,
    )
    if (gradeIndex < 0) {
      throw new Error(
        `Grade ${targetGradeId} is not present in the active DOMS price bank`,
      )
    }

    const groupIndexes = entry.priceGroupId
      ? fcPriceGroupIds
          .map((groupId, index) =>
            groupId === entry.priceGroupId ? index : -1,
          )
          .filter((index) => index >= 0)
      : fcPriceGroupIds.map((_, index) => index)

    if (!groupIndexes.length) {
      throw new Error(
        `Price group ${entry.priceGroupId} is not present in the active DOMS price bank`,
      )
    }

    for (const groupIndex of groupIndexes) {
      if (!fcPriceGroups[groupIndex]) {
        fcPriceGroups[groupIndex] = Array(fcGradeIds.length).fill('0')
      }
      fcPriceGroups[groupIndex][gradeIndex] = entry.price
    }
  }

  return {
    fcPriceSetId: base.fcPriceSetId,
    fcPriceGroupIds,
    fcGradeIds,
    fcPriceGroups,
    fcPriceSetDateAndTime: base.fcPriceSetDateAndTime,
    userId: base.userId,
  }
}
