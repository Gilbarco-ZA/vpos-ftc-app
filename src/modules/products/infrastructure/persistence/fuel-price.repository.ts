import { query, queryAll, queryOne } from '@/src/platform/db/postgres'
import { mapProductRow } from './product.mapper'

// Same category selection as Import PSS config.xml, including legacy Fuel name.
const fuelCategory = `SELECT id FROM product_categories
  WHERE station_id = $1 AND (UPPER(code) = 'FUEL' OR LOWER(name) = 'fuel')
  ORDER BY CASE WHEN UPPER(code) = 'FUEL' THEN 0 ELSE 1 END,
           sort_order ASC, name ASC, id ASC LIMIT 1`

const fuelPredicate = `p.station_id = $1
  AND p.category_id = (${fuelCategory})
  AND p.is_active IS DISTINCT FROM FALSE`

export async function listFuelPricingProductsRepo(stationId: string) {
  return await queryAll<{
    id: string
    product_id: string
    product_name: string
    product_code: string
    unit_price: string | number
    currency: string
    last_sync_status: string | null
  }>(`SELECT p.id::text, p.product_id, p.product_name, p.product_code,
             p.unit_price, p.currency, p.last_sync_status
        FROM products p WHERE ${fuelPredicate}
       ORDER BY p.product_name, p.product_id`, [stationId])
}

// Update only prices and sync state; preserve identifiers, tax and stock data.
// The old local row cannot be used to overwrite a differently mapped product.
export async function saveConfirmedFuelPriceRepo(
  stationId: string,
  productRecordId: string,
  price: number,
) {
  const changed = await queryOne<Record<string, unknown>>(
    `UPDATE products p SET unit_price = $3, ext_unit_price = $3,
       last_sync_status = 'pending', last_sync_at = NULL,
       last_sync_message = 'DOMS price confirmed; cloud sync pending',
       updated_at = NOW()
     WHERE ${fuelPredicate} AND p.id = $2
       AND (p.unit_price IS DISTINCT FROM $3::numeric
         OR p.ext_unit_price IS DISTINCT FROM $3::numeric)
     RETURNING p.*, p.updated_at::text AS price_sync_revision`,
    [stationId, productRecordId, price],
  )
  const row = changed ?? await queryOne<Record<string, unknown>>(
    `SELECT p.*, p.updated_at::text AS price_sync_revision
       FROM products p WHERE ${fuelPredicate} AND p.id = $2
         AND p.unit_price = $3 AND p.ext_unit_price = $3`,
    [stationId, productRecordId, price],
  )
  if (!row) throw new Error('Fuel product changed or is no longer available')
  return {
    product: mapProductRow(row),
    revision: String(row.price_sync_revision),
    needsSync: Boolean(changed) || String(row.last_sync_status ?? '').toLowerCase() !== 'synced',
  }
}

// A late cloud response must not mark a more recent catalogue update synced.
export async function finishFuelPriceSyncRepo(params: {
  stationId: string
  productRecordId: string
  revision: string
  status: 'synced' | 'failed'
}) {
  const result = await query(
    // Explicitly type the shared parameter in both SQL contexts. PostgreSQL
    // otherwise infers varchar from the column and text from the comparison.
    `UPDATE products SET last_sync_status = $4::varchar, last_sync_at = NOW(),
       last_sync_message = CASE WHEN $4::varchar = 'synced' THEN NULL
         ELSE 'DOMS price saved locally; cloud sync failed' END,
       updated_at = NOW()
     WHERE station_id = $1 AND id = $2 AND updated_at = $3::timestamptz`,
    [params.stationId, params.productRecordId, params.revision, params.status],
  )
  return (result.rowCount ?? 0) === 1
}
