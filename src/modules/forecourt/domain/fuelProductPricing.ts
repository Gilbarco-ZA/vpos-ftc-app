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

export function encodeFuelPrice(input: unknown, decimals: number): string {
  if (typeof input !== 'string' || !/^\d+(?:\.\d+)?$/.test(input)) {
    throw new FuelPricingInputError('Enter a valid decimal price per litre')
  }
  const [whole, fraction = ''] = input.split('.')
  if (fraction.length > decimals) {
    throw new FuelPricingInputError(`Price supports at most ${decimals} decimal places`)
  }
  const wire = (whole + fraction.padEnd(decimals, '0')).replace(/^0+(?=\d)/, '')
  if (!/^\d{1,6}$/.test(wire) || Number(wire) <= 0) {
    throw new FuelPricingInputError('Price must be positive and fit the DOMS price field')
  }
  return wire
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
