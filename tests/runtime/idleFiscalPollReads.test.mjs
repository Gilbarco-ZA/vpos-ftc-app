import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(path, 'utf8')
const proxy = read('src/modules/transactions/infrastructure/fiscalization/proxySenderWorker.ts')
const offline = read('src/modules/transactions/infrastructure/fiscalization/offlineReceiptPrintWorker.ts')

test('proxy invoice polling keeps eligibility fresh and only reads full station data for a claimed batch', () => {
  const worker = proxy.slice(proxy.indexOf('export function startProxyFiscalSenderWorker('))
  const tick = worker.slice(worker.indexOf('async function tick()'), worker.indexOf('async function creditNoteTick()'))
  const claim = tick.indexOf('await claimEligibleProxyFiscalizationTransactionsRepo(')
  const route = tick.indexOf('await getStationFiscalizationRouteSnapshot(')
  const linking = tick.indexOf('normalizeLinkingWindowSeconds(snapshot.linkingWindowSeconds)')
  const empty = tick.indexOf('if (rows.length === 0) return')
  const load = tick.indexOf('loadStation(stationId)')
  const dispatch = tick.indexOf('dispatchSend(station, txn, linkingWindowSeconds, route.country)')
  assert.ok(route >= 0 && linking > route && claim > linking && empty > claim && load > empty && dispatch > load)
  assert.match(tick, /snapshot\.linkingWindowSeconds === undefined\s*\? await getStationLinkingWindowSeconds\(stationId\)/)
  assert.ok(tick.indexOf('await reconcilePendingProxyFiscalizations(') < claim)
  assert.equal((tick.match(/loadStation\(stationId\)/g) || []).length, 1)
})

test('credit-note poll skips full station reads on empty claims without removing route or dispatch checks', () => {
  const tick = proxy.slice(proxy.indexOf('async function creditNoteTick()'), proxy.indexOf('const hbTimer ='))
  const route = tick.indexOf('await getStationFiscalizationRoute(')
  const claim = tick.indexOf('await claimCreditNoteQueueItems(')
  const empty = tick.indexOf('if (items.length === 0) {')
  const load = tick.indexOf('loadStation(stationId)')
  const send = tick.indexOf('sendCreditNoteQueueItemToProxy(')
  assert.ok(route >= 0 && claim > route && empty > claim && load > empty && send > load)
  assert.match(tick, /if \(stopped\) return/)
  assert.match(tick, /!creditNoteIdlePoll\.ready\(\)/)
  assert.match(tick, /if \(items\.length === 0\) \{[\s\S]*?creditNoteIdlePoll\.completed\(false\)[\s\S]*?return\s*\}\s*creditNoteIdlePoll\.reset\(\)/)
  assert.match(tick, /drain\.track\(run\)/)
  assert.match(proxy, /ss\.fiscalization_transport = 'proxy'/)
  assert.match(proxy, /FOR UPDATE OF tq SKIP LOCKED/)
})

test('offline receipt poll re-reads the setting and preserves SQL eligibility and heartbeat', () => {
  const tick = offline.slice(offline.indexOf('async function tick()'))
  assert.match(tick, /await queryOne<\{ auto_print_receipts: boolean \}>\(/)
  assert.match(tick, /settings\?\.auto_print_receipts === true/)
  assert.match(tick, /if \(autoPrintEnabled && beforeRetry\.ready\(\)\) \{[\s\S]*const beforeCandidates =\s*await loadConfiguredBeforeFiscalizationCandidates\(stationId, batchSize\)/)
  assert.match(tick, /const recoveryCandidates = autoPrintEnabled\s*\? await loadOfflineRecoveryCandidates\(stationId, batchSize\)\s*: \[\]/)
  assert.equal((offline.match(/ss\.auto_print_receipts = TRUE/g) || []).length, 2)
  assert.match(offline, /ss\.print_receipt_order = 'before_fiscalization'/)
  assert.match(tick, /isOfflineProxySubmission\(candidate\.response_payload\)/)
  assert.match(tick, /await upsertProcessHeartbeat\(/)
  assert.match(tick, /setInterval\(\(\) => drain\.track\(tick\(\)\)\.catch\(\(\) => \{\}\), pollMs\)/)
})
