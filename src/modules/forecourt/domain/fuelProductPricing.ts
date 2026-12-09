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

// FC_PRICE_E is an integer field with a six-digit maximum (DPP data dictionary).
// Allow larger decimal input syntax so the shared semantic validator can
// explain the controller limit instead of rejecting it as a malformed price.
export const FUEL_PRICE_INPUT_PATTERN = /^\d{1,10}(?:\.\d{1,3})?$/
export const MAX_DOMS_WIRE_PRICE = 999999

function assertUnitPriceDecimals(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) {
    throw new FuelPricingInputError('Invalid station unit-price decimal configuration')
  }
}

export function maxFuelPrice(decimals: number): string {
  assertUnitPriceDecimals(decimals)
  return (MAX_DOMS_WIRE_PRICE / 10 ** decimals).toFixed(decimals)
}

export function encodeFuelPrice(input: unknown, decimals: number): string {
  assertUnitPriceDecimals(decimals)
  if (typeof input !== 'string' || !FUEL_PRICE_INPUT_PATTERN.test(input)) {
    throw new FuelPricingInputError('Enter a valid decimal price per litre (up to ten integer digits and three fractional digits)')
  }
  const [whole, fraction = ''] = input.split('.')
  // Trailing zeroes are exact at a lower configured precision, e.g. 20000.00
  // at a zero-decimal station. Never round or silently change the scale.
  const significantFraction = fraction.replace(/0+$/, '')
  if (significantFraction.length > decimals) {
    throw new FuelPricingInputError(`Price supports at most ${decimals} decimal places; non-zero extra digits cannot be sent to DOMS`)
  }
  const wire = (whole + significantFraction.padEnd(decimals, '0')).replace(/^0+(?=\d)/, '')
  if (Number(wire) <= 0) {
    throw new FuelPricingInputError('Price must be greater than zero')
  }
  if (Number(wire) > MAX_DOMS_WIRE_PRICE) {
    throw new FuelPricingInputError(
      `Maximum DOMS price is ${maxFuelPrice(decimals)} per litre with ${decimals} configured unit-price decimals. Verify the FTC decimal setting matches PSS; do not change precision just to bypass the limit.`,
    )
  }
  return wire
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
    return { product, gradeId: product.gradeId, price: encodeFuelPrice(entry.price, decimals) }
  })
}
