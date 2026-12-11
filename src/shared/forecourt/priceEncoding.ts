// Currency amounts are converted exactly once at the API boundary. DOMS
// FC_PRICE_E remains an integer string, regardless of station precision.
export const DOMS_WIRE_PRICE_ENCODING = 'doms-wire-integer' as const
export const CURRENCY_DECIMAL_PRICE_ENCODING = 'currency-decimal' as const
export type PriceEncoding =
  | typeof DOMS_WIRE_PRICE_ENCODING
  | typeof CURRENCY_DECIMAL_PRICE_ENCODING

export const MAX_DOMS_WIRE_PRICE = 999999
export const CURRENCY_PRICE_INPUT_PATTERN = /^\d{1,10}(?:\.\d{1,12})?$/

export function assertPriceDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) {
    throw new Error('Invalid station unit-price decimal configuration')
  }
}

export function encodeCurrencyDecimalPrice(input: unknown, decimals: number): string {
  assertPriceDecimals(decimals)
  // JSON numbers cannot preserve textual trailing zeros, so the encoding
  // marker, not the presence of a decimal point, determines interpretation.
  const text = typeof input === 'number' && Number.isFinite(input)
    ? String(input)
    : typeof input === 'string' ? input : ''
  if (text !== text.trim() || !CURRENCY_PRICE_INPUT_PATTERN.test(text)) {
    throw new Error('Enter a non-negative currency price using a decimal point')
  }
  const [whole, fraction = ''] = text.split('.')
  if (/[1-9]/.test(fraction.slice(decimals))) {
    throw new Error(`Price is not representable at the station's ${decimals}-decimal precision`)
  }
  // String arithmetic avoids floating-point scaling/rounding errors.
  const wire = (whole + fraction.slice(0, decimals).padEnd(decimals, '0'))
    .replace(/^0+(?=\d)/, '')
  if (wire.length > 6 || Number(wire) > MAX_DOMS_WIRE_PRICE) {
    throw new Error(`DOMS FC_PRICE_E supports a maximum raw value of ${MAX_DOMS_WIRE_PRICE} (${(MAX_DOMS_WIRE_PRICE / 10 ** decimals).toFixed(decimals)} per litre at this station's precision)`)
  }
  return wire
}
