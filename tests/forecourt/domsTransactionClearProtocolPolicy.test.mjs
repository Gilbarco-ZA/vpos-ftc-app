import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')

test('supervised DOMS clear always sends an empty PaymentParameters object', () => {
  const service = read(
    'src/modules/forecourt/infrastructure/jpl/transactionService.ts',
  )
  const schema = read(
    'src/modules/forecourt/infrastructure/jpl/protocol/schema.ts',
  )

  assert.match(service, /name: 'clear_FpSupTrans_req'/)
  assert.match(service, /subCode: '04H'/)
  assert.match(service, /Vol_e: extra\.Vol_e/)
  assert.match(service, /Money_e: extra\.Money_e/)
  assert.match(service, /const paymentParameters = \{\}/)
  assert.match(service, /PaymentParameters: paymentParameters/)
  assert.match(service, /requires Vol_e and Money_e/)
  assert.match(service, /PSS\/JTM requires PaymentParameters/)
  assert.match(service, /ReferenceNo omitted/)
  assert.doesNotMatch(service, /ReferenceNo: \[0\]/)
  assert.doesNotMatch(service, /subCode:\s*useExtended\s*\?\s*'04H'\s*:\s*'00H'/)

  assert.match(schema, /clear_FpSupTrans_req:[\s\S]*subCode: z\.literal\('04H'\)/)
  assert.match(schema, /Vol_e: dec10Schema/)
  assert.match(schema, /Money_e: dec10Schema/)
  assert.match(
    schema,
    /ReferenceNo: z[\s\S]*?array\(z\.number\(\)\.int\(\)\.min\(0\)\.max\(255\)\)[\s\S]*?\.optional\(\)/,
  )
  const clearSchemaStart = schema.indexOf('clear_FpSupTrans_req:')
  const clearSchemaEnd = schema.indexOf('change_FcStatusUpdateMode_req:', clearSchemaStart)
  const clearSchema = schema.slice(clearSchemaStart, clearSchemaEnd)
  assert.ok(clearSchemaStart >= 0)
  assert.ok(clearSchemaEnd > clearSchemaStart)
  assert.match(clearSchema, /ReferenceNo:[\s\S]*?\.optional\(\)/)
})

test('command facade collects supervised ETS values before clear when callers only provide identity', () => {
  const commands = read(
    'src/platform/integrations/jpl/commands/transactions.ts',
  )

  assert.match(commands, /resolveSupervisedClearTransaction/)
  assert.match(commands, /buildReadSupervisedTransactionRequest/)
  assert.match(commands, /Timed out reading supervised transaction before clear/)
  assert.match(commands, /posId: args\.posId/)
  assert.match(commands, /transSeqNo: args\.transSeqNo/)

  const complete = commands.indexOf("if (cmd.type === 'COMPLETE_TRANSACTION')")
  const collect = commands.indexOf(
    'await resolveSupervisedClearTransaction({',
    complete,
  )
  const clear = commands.indexOf(
    'buildClearSupervisedTransactionRequest({',
    collect,
  )
  assert.ok(complete >= 0)
  assert.ok(collect > complete)
  assert.ok(clear > collect)
})

test('DOMS clear is only acknowledged locally after buffer disappearance is verified', () => {
  const replay = read('src/modules/forecourt/infrastructure/jpl/replay.ts')
  const recovery = read(
    'src/modules/forecourt/infrastructure/jpl/transactionRecovery.ts',
  )
  const verifier = read(
    'src/modules/forecourt/infrastructure/jpl/transactionBufferStatus.ts',
  )

  assert.match(verifier, /verifyTransactionAbsentFromBuffer/)
  assert.match(verifier, /transactionBufferContains/)
  assert.match(verifier, /still contains[\s\S]*after clear response/)

  const supervisedRequest = replay.indexOf(
    'await (client as any).request(clearRequest)',
  )
  const supervisedVerify = replay.indexOf(
    'await verifyTransactionAbsentFromBuffer({',
    supervisedRequest,
  )
  const supervisedMark = replay.indexOf(
    "markBufferCleared('supervised'",
    supervisedVerify,
  )
  assert.ok(supervisedRequest >= 0)
  assert.ok(supervisedVerify > supervisedRequest)
  assert.ok(supervisedMark > supervisedVerify)

  // Both live replay paths must verify disappearance after their actual clear.
  const unsupervisedRequest = replay.indexOf(
    'buildClearUnsupervisedTransactionRequest({',
    supervisedMark,
  )
  const unsupervisedVerify = replay.indexOf(
    'await verifyTransactionAbsentFromBuffer({',
    unsupervisedRequest,
  )
  const unsupervisedMark = replay.indexOf(
    "markBufferCleared('unsupervised'",
    unsupervisedVerify,
  )
  assert.ok(unsupervisedRequest > supervisedMark)
  assert.ok(unsupervisedVerify > unsupervisedRequest)
  assert.ok(unsupervisedMark > unsupervisedVerify)
  assert.match(
    replay.slice(supervisedVerify, supervisedMark),
    /sourceMode: 'supervised'[\s\S]*?transSeqNo: seq4/,
  )
  assert.match(
    replay.slice(unsupervisedVerify, unsupervisedMark),
    /sourceMode: 'unsupervised'[\s\S]*?transSeqNo: seq4/,
  )
})

test('checkpoint recovery observes the current buffer and never clears a reused pointer from cached data', () => {
  const recovery = read(
    'src/modules/forecourt/infrastructure/jpl/transactionRecovery.ts',
  )
  const sweep = recovery.slice(recovery.indexOf('export const runJplTransactionRecoverySweep ='))
  assert.ok(sweep.startsWith('export const runJplTransactionRecoverySweep ='))
  assert.doesNotMatch(sweep, /\b(?:input\.client|client)\s*(?:\?\.)?\s*\.?\s*request\s*\(/)
  assert.doesNotMatch(sweep, /clear_(?:FpSupTrans|FpUnSupTrans)_req/)
  const status = sweep.indexOf('await requestTransactionBufferStatusWithFallback({')
  const absent = sweep.indexOf('!transactionBufferContains({', status)
  const owner = sweep.indexOf('if (!row.normalized_transaction_id)', absent)
  const complete = sweep.indexOf('await completeCheckpointAsCleared({ row, posId })', owner)
  assert.ok(status >= 0)
  assert.ok(absent > status)
  assert.ok(owner > absent)
  assert.ok(complete > owner)
  // A missing durable owner must return before completing the checkpoint.
  assert.match(sweep.slice(owner, complete), /action: 'deferred_live_reread'[\s\S]*?\breturn\s*\}/)
  // A present sequence may now represent a different physical transaction.
  assert.match(sweep.slice(complete), /action: 'deferred_live_reread'[\s\S]*?Present buffer pointer requires fresh live read and capture before clear/)
  assert.equal((sweep.match(/await completeCheckpointAsCleared\(/g) ?? []).length, 1)
})
