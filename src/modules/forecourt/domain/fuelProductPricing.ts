import {
  CURRENCY_DECIMAL_PRICE_ENCODING,
  DOMS_WIRE_PRICE_ENCODING,
  encodeCurrencyDecimalPrice,
  MAX_DOMS_WIRE_PRICE,
  type PriceEncoding,
} from '@/src/shared/forecourt/priceEncoding'

export { CURRENCY_DECIMAL_PRICE_ENCODING, MAX_DOMS_WIRE_PRICE }
export type { PriceEncoding }

export type FuelPricingProduct = {
  id: string
  productId: string
  productName: string
  productCode: string
  unitPrice: number
  currency: string
  gradeId: string | null
  lastSyncStatus: string | null
}

export class FuelPricingInputError extends Error {}

export function normalizeFuelGradeId(value: unknown): string | null {
  const raw = String(value ?? '').trim()
  return /^\d{1,2}$/.test(raw) && Number(raw) > 0
    ? raw.padStart(2, '0')
    : null
}

// The PSS import map is authoritative. Do not guess a grade from a product ID.
export function resolveImportedFuelGrade(
  productRecordId: string,
  gradeMap: Record<string, string>,
): string | null {
  const matches = Object.entries(gradeMap)
    .filter(([, id]) => id === productRecordId)
    .map(([grade]) => normalizeFuelGradeId(grade))
  if (matches.length !== 1 || !matches[0]) return null
  const grade = matches[0]
  return Object.keys(gradeMap).filter((id) => normalizeFuelGradeId(id) === grade).length === 1
    ? grade
    : null
}

// Frontend inputs remain raw FC_PRICE_E integers. API clients can explicitly
// opt into currency-decimal amounts; never infer the encoding from the input.
export const FUEL_PRICE_ENCODING = DOMS_WIRE_PRICE_ENCODING
export const FUEL_PRICE_INPUT_PATTERN = /^\d{1,10}$/

function assertUnitPriceDecimals(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) {
    throw new FuelPricingInputError('Invalid station unit-price decimal configuration')
  }
}

export function encodeFuelPrice(
  input: unknown,
  decimals: number,
  encoding: PriceEncoding = FUEL_PRICE_ENCODING,
): string {
  assertUnitPriceDecimals(decimals)
  if (encoding === CURRENCY_DECIMAL_PRICE_ENCODING) {
    let wire: string
    try {
      wire = encodeCurrencyDecimalPrice(input, decimals)
    } catch (error) {
      throw new FuelPricingInputError(error instanceof Error ? error.message : 'Invalid currency price')
    }
    if (wire === '0') throw new FuelPricingInputError('Price must be greater than zero')
    return wire
  }
  if (encoding !== FUEL_PRICE_ENCODING) {
    throw new FuelPricingInputError('Unsupported fuel price encoding')
  }
  if (typeof input !== 'string' || input !== input.trim() || !FUEL_PRICE_INPUT_PATTERN.test(input)) {
    throw new FuelPricingInputError('Enter a raw whole-number DOMS price without a decimal point')
  }
  const wire = input.replace(/^0+(?=\d)/, '')
  if (Number(wire) <= 0) {
    throw new FuelPricingInputError('Price must be greater than zero')
  }
  if (Number(wire) > MAX_DOMS_WIRE_PRICE) {
    throw new FuelPricingInputError(
      `DOMS FC_PRICE_E supports a maximum raw value of ${MAX_DOMS_WIRE_PRICE} (${(MAX_DOMS_WIRE_PRICE / 10 ** decimals).toFixed(decimals)} per litre at this station's precision)`,
    )
  }
  return wire
}

export function previewFuelPrice(input: string, decimals: number): string {
  return (Number(encodeFuelPrice(input, decimals)) / 10 ** decimals).toFixed(decimals)
}

export function fuelPriceInputError(input: string, decimals: number): string | null {
  try {
    encodeFuelPrice(input, decimals)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid fuel price'
  }
}

type ActiveBank = {
  fcPriceGroupIds: string[]
  fcGradeIds: string[]
  fcPriceGroups: string[][]
}

// Match the PSS import convention: price group 01, otherwise first group.
// Require a complete, unambiguous bank before updating catalogue prices.
export function activeFuelPrices(bank: ActiveBank, decimals: number): Map<string, number> {
  assertUnitPriceDecimals(decimals)
  const groups = bank.fcPriceGroupIds
  const grades = bank.fcGradeIds
  const matrix = bank.fcPriceGroups
  if (!groups.length || !grades.length ||
      new Set(groups).size !== groups.length ||
      new Set(grades).size !== grades.length ||
      !groups.every((id) => normalizeFuelGradeId(id) === id) ||
      !grades.every((id) => normalizeFuelGradeId(id) === id) ||
      matrix.length !== groups.length ||
      !matrix.every((row) => row.length === grades.length && row.every((price) => /^\d{1,6}$/.test(price)))) {
    throw new Error('Controller price bank is incomplete or invalid')
  }
  const primary = groups.includes('01') ? groups.indexOf('01') : 0
  return new Map(grades.map((grade, index) => [grade, Number(matrix[primary][index]) / 10 ** decimals]))
}

export function buildFuelPriceEntries(
  products: FuelPricingProduct[],
  entries: unknown,
  decimals: number,
  encoding: PriceEncoding = FUEL_PRICE_ENCODING,
) {
  if (!Array.isArray(entries) || !entries.length || entries.length > products.length) {
    throw new FuelPricingInputError('Select at least one mapped Fuel product')
  }
  const seen = new Set<string>()
  return entries.map((entry) => {
    const product = products.find((item) => item.id === entry?.productId)
    if (!product?.gradeId || seen.has(product.gradeId)) {
      throw new FuelPricingInputError('Select a distinct, mapped Fuel product')
    }
    seen.add(product.gradeId)
    return { product, gradeId: product.gradeId, price: encodeFuelPrice(entry.price, decimals, encoding) }
  })
}
