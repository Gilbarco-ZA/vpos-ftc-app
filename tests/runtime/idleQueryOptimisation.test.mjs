import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path =>
  readFileSync(path, 'utf8').replace(/\r\n/g, '\n')

test('supervisor monitor retains API heartbeat and recovery without calculating unused status', () => {
  const monitor = read('src/modules/runtime/infrastructure/supervisorMonitorWorker.ts')
  const runtime = read('src/modules/supervisor/infrastructure/supervisorRuntime.ts')
  assert.match(monitor, /await supervisor\.refreshApiHeartbeat\(\)/)
  assert.doesNotMatch(monitor, /supervisor\.getStatus\(/)
  assert.match(monitor, /drainFiscalInbox\(/)
  assert.match(monitor, /runFiscalAuthTimeoutSweep\(/)
  assert.match(runtime, /async refreshApiHeartbeat\(\)[\s\S]*processName: 'api'/)
  assert.match(runtime, /async getStatus\(\)[\s\S]*void this\.refreshApiHeartbeat\(\)/)
})

test('watchdog batches normal reads but revalidates a suspect before stopping it', () => {
  const runtime = read('src/modules/runtime/infrastructure/inProcessRuntime.ts')
  assert.match(runtime, /getAllProcessHeartbeats\(stationId\)/)
  assert.match(runtime, /if \(!rows\)[\s\S]*restartConfirmation\.clear/)
  assert.match(runtime, /decision !== 'restart'[\s\S]*getProcessHeartbeat\(stationId, spec\.name\)[\s\S]*if \(!assessment\.stale \|\| isHeartbeatDatabasePressured\(pool\)\)[\s\S]*await stopOne\(spec\.name\)/)
})

test('retired direct queue loop is gated without altering proxy delivery or heartbeat', () => {
  const sql = read('src/modules/transactions/infrastructure/transactionQueueSql.ts')
  const worker = read('src/modules/transactions/infrastructure/fiscalization/transactionQueueWorker.ts')
  assert.match(sql, /DIRECT_FISCAL_QUEUE_CLAIMS_ENABLED = false/)
  assert.equal((sql.match(/AND FALSE \/\* direct TRA\/EWURA fiscalization retired/g) ?? []).length, 4)
  assert.match(worker, /if \(DIRECT_FISCAL_QUEUE_CLAIMS_ENABLED\) \{[\s\S]*loopTimer = setInterval[\s\S]*\n  \}\n  void drain\.track\(runHeartbeat\(\)\)/)
  assert.match(worker, /heartbeatTimer = setInterval/)
})

test('report worker backs off empty polls and retains active batch and drain handling', () => {
  const worker = read('src/modules/reports/infrastructure/reportQueueWorker.ts')
  assert.match(worker, /new IdlePollPolicy\(pollMs, 5000\)/)
  assert.match(worker, /if \(!batch\.length\)[\s\S]*idlePoll\.completed\(false\)[\s\S]*await drain\.sleep\(idlePoll\.delayMs\)[\s\S]*idlePoll\.reset\(\)[\s\S]*for \(const item of batch\)/)
  assert.match(worker, /await drain\.stop\(\)/)
})

test('query counters hook both wrapper paths and reuse existing diagnostic timer', () => {
  const core = read('src/platform/db/postgres/core.ts')
  const server = read('server.ts')
  assert.equal((core.match(/recordQueryCounter\(text, duration, result\.rowCount\)/g) ?? []).length, 2)
  assert.equal((core.match(/recordQueryCounter\(text, duration, null, true\)/g) ?? []).length, 2)
  assert.match(server, /queryCounters: readQueryCountersIfDue\(\)/)
})
