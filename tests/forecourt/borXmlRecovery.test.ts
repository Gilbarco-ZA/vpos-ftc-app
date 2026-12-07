import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { borFinishIdentity, parseBorFuelXml } from '../../src/modules/forecourt/infrastructure/jpl/borXmlParser'
import { canTransitionTransactionStatus } from '../../src/modules/transactions/domain/transaction-policy'

const xml = (date = '2026-11-09', error = 'No error') => '<bor_entries structure="1" version="2" station_id="123" system_number="TEST">' +
  '<bor_entry bor_seq_no="42"><trans_header till_type="PSS" no_detail_records="1"/>' +
  '<details_fuel record_no="1" trans_seq_no="5553" fp_id="01" sm_id="31" grade_id="05" grade_opt_no="1" ' +
  'price="227.00" volume="15.36" amount="3500.00" finish_date="' + date +
  '" finish_time="05:52:41" trans_error_text="' + error + '"/></bor_entry></bor_entries>'

test('parses decimal values and exact historical identity without JPL rescaling', () => {
  const [sale] = parseBorFuelXml(xml())
  assert.equal(sale.amount, '3500.00')
  assert.equal(sale.volume, '15.36')
  assert.equal(sale.finishLocal, '2026-11-09T05:52:41')
  assert.equal(borFinishIdentity(sale, 'supervised'), 'finish:supervised:1:5553:20261109055241')
  const [newer] = parseBorFuelXml(xml('2026-12-03'))
  assert.notEqual(borFinishIdentity(sale, 'supervised'), borFinishIdentity(newer, 'supervised'))
  assert.equal(parseBorFuelXml(xml('2026-11-09', 'Fuelling data used error'))[0].errorText, 'Fuelling data used error')
})
test('rejects XML entity declarations, impossible dates, incomplete and nonfuel records', () => {
  assert.throws(() => parseBorFuelXml('<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]>' + xml()))
  assert.throws(() => parseBorFuelXml(xml('2026-02-30')))
  assert.throws(() => parseBorFuelXml(xml().replace('no_detail_records="1"', 'no_detail_records="2"')))
  assert.throws(() => parseBorFuelXml(xml().replace('details_fuel', 'details_shop')))
  assert.throws(() => parseBorFuelXml(xml().replace('3500.00', 'NaN')))
})
test('held transactions are not eligible for ordinary fiscal transitions', () => {
  for (const status of ['OPEN', 'PENDING', 'FISCALIZING', 'FISCALIZED', 'FAILED'] as const) {
    assert.equal(canTransitionTransactionStatus('RECOVERY_REVIEW', status), false)
  }
})

test('BOR finalization uses explicit text casts on all reused status parameters (PostgreSQL 42P08)', () => {
  const source = readFileSync('src/modules/forecourt/infrastructure/jpl/borRecovery.ts', 'utf8')
  const start = source.indexOf('UPDATE forecourt_jpl_back_office_records SET processing_status = $4')
  assert.ok(start >= 0)
  const end = source.indexOf('[stationId, key.bor_seq_no, key.source_hash, status]', start)
  assert.ok(end > start)
  const statement = source.slice(start, end)
  const uses = statement.match(/\$4(?=\D|$)/g) ?? []
  const casts = statement.match(/\$4::text\b/g) ?? []
  assert.equal(uses.length, 5)
  assert.equal(casts.length, uses.length)
  assert.match(statement, /processing_status = \$4::text/)
  assert.match(statement, /replay_required = \$4::text <> 'processed'/)
})
