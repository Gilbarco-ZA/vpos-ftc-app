import { createWorkerDrain } from '@/src/platform/runtime/worker-drain.cjs'
import {
  queryAll,
  queryOne,
  txQuery,
  withTransaction,
} from '@/src/platform/db/postgres'
import { getEnvValue } from '@/src/shared/config/envDb'
import {
  getFiscalizationResultsSinceViaProxy,
  getCountryInvoiceStatusViaProxy,
  getOfflineQueueItemViaProxy,
  getOfflineQueuePendingViaProxy,
} from '@/src/shared/proxy/client'
import { mapFiscalReceipt } from '@/src/shared/receipts/mapFiscalReceipt'
import { getRuntimeBus } from '@/src/shared/runtime/bus'
import { IdlePollPolicy } from '@/src/shared/runtime/idle-poll-policy'
import { upsertProcessHeartbeat } from '@/src/shared/runtime/heartbeats'
import { getDefaultTaxTypeForCountry } from '@/src/shared/server/config/countryCatalog'
import { getUserDisplayName } from '@/src/shared/server/users'
import { getStationId } from '@/src/shared/utils/getStationId'
import { logger } from '@/src/shared/utils/logger'
import { safeAsync } from '@/src/shared/utils/safeAsync'
import { isUuid } from '@/src/shared/utils/uuid'

import { enqueueFiscalInboxReviewFailure } from '@/src/modules/fiscal-inbox/application/fiscalInbox'
import { syncDeductionForTransaction } from '@/src/modules/tank-levels/application/legacyTransactionSync'
import {
  isTanzaniaCountry,
  normalizeFiscalCountryCode,
} from '@/src/modules/tanzania-fiscal/infrastructure/country'
import { enrichTanzaniaProxyInvoice } from '@/src/modules/tanzania-fiscal/infrastructure/proxyInvoice'
import { getStationFiscalizationRoute, getStationFiscalizationRouteSnapshot } from '@/src/modules/tanzania-fiscal/infrastructure/route'
import { classifyProxyInvoiceStatus } from '@/src/modules/transactions/domain/kenya-proxy-invoice-status'
import { mergeChangedProxyInvoiceStatus } from '@/src/modules/transactions/domain/proxy-invoice-status-evidence'
import { markTransactionFailed } from '@/src/modules/transactions/application/commands/mark-transaction-failed'
import { markTransactionFiscalized } from '@/src/modules/transactions/application/commands/mark-transaction-fiscalized'
import { enqueueAutoPrintFiscalReceipt } from '@/src/modules/transactions/infrastructure/fiscalization/autoPrintFiscalReceipt'
import { persistFiscalizationEventRepo } from '@/src/modules/transactions/infrastructure/fiscalization/fiscalization-event.repository'
import {
  getFiscalizationLegacyFallbackReadCount,
  resolveCanonicalFiscalizationPayload,
} from '@/src/modules/transactions/infrastructure/fiscalization/fiscalization-read-compat'
import {
  submitCreditNotesToProxy,
  submitInvoiceToProxy,
} from '@/src/modules/transactions/infrastructure/fiscalization/proxyClient'
import {
  mapTransactionToProxyCreditNote,
  mapTransactionToProxyInvoice,
} from '@/src/modules/transactions/infrastructure/fiscalization/transaction-proxy.mapper'
import { getStationLinkingWindowSeconds, normalizeLinkingWindowSeconds } from '@/src/modules/transactions/infrastructure/linkingWindow'
import { getTransactionDetailsRepo } from '@/src/modules/transactions/infrastructure/persistence/transaction-read.repository'
import { mapTransactionInvoiceLines } from '@/src/modules/transactions/infrastructure/persistence/transaction.mapper'
import { claimEligibleProxyFiscalizationTransactionsRepo } from '@/src/modules/transactions/infrastructure/persistence/transaction.repository'

const WORKER_NAME = 'proxySenderWorker'
const HEARTBEAT_MS = 5_000

function isLinkingWindowExpired(
  txn: any,
  linkingWindowSeconds: number | null,
): boolean {
  const now = Date.now()
  const explicit = txn?.linking_window_expires_at
    ? new Date(txn.linking_window_expires_at).getTime()
    : NaN
  if (Number.isFinite(explicit)) return now >= explicit

  if (linkingWindowSeconds == null) return false

  const created = txn?.created_at ? new Date(txn.created_at).getTime() : NaN
  if (!Number.isFinite(created)) return false
  return now >= created + linkingWindowSeconds * 1000
}

async function loadStation(stationId: string) {
  return await queryOne<any>(`SELECT * FROM fuel_stations WHERE id = $1`, [
    stationId,
  ])
}
async function loadCustomer(stationId: string, customerId: string) {
  return await queryOne<any>(
    `SELECT * FROM customers WHERE station_id = $1 AND id = $2`,
    [stationId, customerId],
  )
}
async function vatRateForCountry(stationId: string, country: string | null) {
  const c = String(country || '').toUpperCase()
  if (c === 'TZ')
    return Number(
      (await getEnvValue(stationId, 'VPOS_VAT_RATE_TZ', '0.18')) || 0,
    )
  if (c === 'KE')
    return Number((await getEnvValue(stationId, 'VPOS_VAT_RATE_KE', '16')) || 0)
  return Number(
    (await getEnvValue(stationId, 'VPOS_VAT_RATE_DEFAULT', '0')) || 0,
  )
}

async function loadFiscalizationEngine(stationId: string): Promise<string> {
  const settings = await queryOne<{ fiscalization_engine: string | null }>(
    `SELECT fiscalization_engine
       FROM station_settings
      WHERE station_id = $1`,
    [stationId],
  )
  return String(settings?.fiscalization_engine || 'proxy').trim() || 'proxy'
}

async function loadTransactionForProxySend(
  stationId: string,
  transactionId: string,
) {
  const detailed = await getTransactionDetailsRepo(stationId, transactionId)
  if (!detailed) return null

  return {
    ...detailed,
    lines: mapTransactionInvoiceLines(detailed.lines),
  }
}

async function tryClaimTransactionForImmediateProxySend(input: {
  stationId: string
  transactionId: string
}) {
  return await queryOne<any>(
    `UPDATE transactions t
        SET status = 'FISCALIZING',
            linking_window_expires_at = NOW(),
            last_error = NULL,
            updated_at = NOW()
       FROM station_settings ss
      WHERE t.station_id = $1
        AND t.id = $2::uuid
        AND ss.station_id = t.station_id
        AND ss.fiscalization_transport = 'proxy'
        AND t.deleted_at IS NULL
        AND t.cloud_transaction_id IS NULL
        AND (t.fiscalization_reference IS NULL OR btrim(t.fiscalization_reference) = '')
        AND t.status IN ('OPEN','ALLOCATED','PENDING','FAILED')
    RETURNING t.*`,
    [input.stationId, input.transactionId],
  )
}

const FINAL_SUCCESS_STATUSES = new Set([
  'SUCCESS',
  'COMPLETED',
  'COMPLETE',
  'DONE',
  'FISCALIZED',
  'PROCESSED',
])

const FINAL_FAILURE_STATUSES = new Set([
  'FAILED',
  'ERROR',
  'REJECTED',
  'DECLINED',
  'CANCELLED',
  'CANCELED',
  'VOIDED',
])

const SUCCESS_RESPONSE_CODES = new Set([
  '200',
  '201',
  '202',
  'OK',
  'SUCCESS',
  'OFFLINE_SUCCESS',
])

function getPath(source: any, path: string) {
  return path.split('.').reduce((acc, key) => {
    if (acc == null || typeof acc !== 'object') return undefined
    return acc[key]
  }, source)
}

function trimString(value: any): string | null {
  const text = String(value ?? '').trim()
  return text.length ? text : null
}

function upperTrim(value: any): string | null {
  const text = trimString(value)
  return text ? text.toUpperCase() : null
}

function extractFirstString(source: any, paths: string[]): string | null {
  for (const path of paths) {
    const value = getPath(source, path)
    if (value === undefined || value === null) continue
    if (typeof value === 'boolean') return value ? 'true' : 'false'
    const text = trimString(value)
    if (text) return text
  }
  return null
}

function extractProxyDocumentId(source: any): string | null {
  return trimString(
    extractFirstString(source, [
      'documentId',
      'DocumentId',
      'document_id',
      'details.documentId',
      'details.DocumentId',
      'details.document_id',
      'data.documentId',
      'data.DocumentId',
      'data.document_id',
      'payload.documentId',
      'payload.DocumentId',
      'payload.document_id',
      'result.documentId',
      'result.DocumentId',
      'result.document_id',
      'response.documentId',
      'response.DocumentId',
      'response.document_id',
      'final.documentId',
      'final.DocumentId',
      'final.document_id',
      'submission.documentId',
      'submission.DocumentId',
      'submission.document_id',
      'invoice.documentId',
      'invoice.DocumentId',
      'invoice.document_id',
      'request.documentId',
      'request.DocumentId',
      'request.document_id',
    ]),
  )
}

function extractProxyDocumentNumber(source: any): string | null {
  return upperTrim(
    extractFirstString(source, [
      'documentNumber',
      'DocumentNumber',
      'document_number',
      'details.documentNumber',
      'details.DocumentNumber',
      'details.document_number',
      'data.documentNumber',
      'data.DocumentNumber',
      'data.document_number',
      'payload.documentNumber',
      'payload.DocumentNumber',
      'payload.document_number',
      'result.documentNumber',
      'result.DocumentNumber',
      'result.document_number',
      'response.documentNumber',
      'response.DocumentNumber',
      'response.document_number',
      'final.documentNumber',
      'final.DocumentNumber',
      'final.document_number',
      'submission.documentNumber',
      'submission.DocumentNumber',
      'submission.document_number',
      'request.documentNumber',
      'request.DocumentNumber',
      'request.document_number',
      'details.receiptNumber',
      'details.ReceiptNumber',
      'receipt.receiptNumber',
      'receipt.ReceiptNumber',
    ]),
  )
}

function extractProxyRequestId(
  source: any,
  opts?: { includeGenericId?: boolean },
): string | null {
  const paths = [
    'requestId',
    'RequestId',
    'request_id',
    'queueId',
    'QueueId',
    'queue_id',
    'itemId',
    'ItemId',
    'item_id',
    'submission.requestId',
    'submission.RequestId',
    'submission.request_id',
    'submission.queueId',
    'submission.QueueId',
    'submission.queue_id',
    'submission.itemId',
    'submission.ItemId',
    'submission.item_id',
    'details.requestId',
    'details.RequestId',
    'details.request_id',
    'details.queueId',
    'details.QueueId',
    'details.queue_id',
    'data.requestId',
    'data.RequestId',
    'data.request_id',
    'data.queueId',
    'data.QueueId',
    'data.queue_id',
    'payload.requestId',
    'payload.RequestId',
    'payload.request_id',
    'payload.queueId',
    'payload.QueueId',
    'payload.queue_id',
    'request.requestId',
    'request.RequestId',
    'request.request_id',
  ]

  if (opts?.includeGenericId !== false) paths.push('id', 'Id')

  return trimString(extractFirstString(source, paths))
}

function extractProxyStatus(source: any): string | null {
  return upperTrim(
    extractFirstString(source, [
      'status',
      'Status',
      'state',
      'State',
      'resultStatus',
      'ResultStatus',
      'processingStatus',
      'ProcessingStatus',
      'details.status',
      'details.Status',
      'details.state',
      'details.State',
      'data.status',
      'data.Status',
      'data.state',
      'data.State',
      'payload.status',
      'payload.Status',
      'payload.state',
      'payload.State',
      'result.status',
      'result.Status',
      'response.status',
      'response.Status',
      'final.status',
      'final.Status',
      'final.state',
      'final.State',
      'submission.status',
      'submission.Status',
      'submission.state',
      'submission.State',
    ]),
  )
}

function extractFailureMessage(source: any): string | null {
  return trimString(
    extractFirstString(source, [
      'message',
      'Message',
      'errorMessage',
      'ErrorMessage',
      'error_message',
      'error.message',
      'error.Message',
      'details.message',
      'details.Message',
      'details.errorMessage',
      'details.ErrorMessage',
      'details.error_message',
      'details.error.message',
      'data.message',
      'data.Message',
      'data.errorMessage',
      'data.ErrorMessage',
      'data.error_message',
      'data.error.message',
      'payload.message',
      'payload.Message',
      'payload.errorMessage',
      'payload.ErrorMessage',
      'payload.error_message',
      'payload.error.message',
      'response.message',
      'response.Message',
      'response.errorMessage',
      'response.ErrorMessage',
      'response.error_message',
      'response.error.message',
      'final.message',
      'final.Message',
      'final.errorMessage',
      'final.ErrorMessage',
      'final.error_message',
      'final.error.message',
      'submission.message',
      'submission.Message',
      'submission.errorMessage',
      'submission.ErrorMessage',
      'submission.error_message',
      'submission.error.message',
    ]),
  )
}

function hasSuccessEnvelope(source: any): boolean {
  const status = extractProxyStatus(source)
  if (status && FINAL_SUCCESS_STATUSES.has(status)) return true

  const responseCode = upperTrim(
    extractFirstString(source, [
      'responseCode',
      'ResponseCode',
      'details.responseCode',
      'details.ResponseCode',
      'data.responseCode',
      'data.ResponseCode',
      'payload.responseCode',
      'payload.ResponseCode',
      'response.responseCode',
      'response.ResponseCode',
      'final.responseCode',
      'final.ResponseCode',
      'submission.responseCode',
      'submission.ResponseCode',
    ]),
  )
  if (responseCode && SUCCESS_RESPONSE_CODES.has(responseCode)) return true

  const message = upperTrim(extractFailureMessage(source))
  if (message && ['SUCCESS', 'OK', 'COMPLETED'].includes(message)) return true

  return false
}

function extractProxyCorrelationKeys(source: any): string[] {
  return Array.from(
    new Set(
      [
        upperTrim(extractProxyDocumentId(source)),
        upperTrim(extractProxyDocumentNumber(source)),
        upperTrim(extractProxyRequestId(source, { includeGenericId: false })),
        upperTrim(
          extractFirstString(source, [
            'posReference',
            'PosReference',
            'pos_reference',
            'documentReference',
            'DocumentReference',
            'document_reference',
            'offlineDocumentNumber',
            'OfflineDocumentNumber',
            'offline_document_number',
            'transactionUniqueNumber',
            'TransactionUniqueNumber',
            'transaction_unique_number',
            'reference',
            'Reference',
            'details.posReference',
            'details.PosReference',
            'details.pos_reference',
            'details.documentReference',
            'details.DocumentReference',
            'details.document_reference',
            'details.offlineDocumentNumber',
            'details.OfflineDocumentNumber',
            'details.offline_document_number',
            'details.transactionUniqueNumber',
            'details.TransactionUniqueNumber',
            'details.transaction_unique_number',
            'data.posReference',
            'data.PosReference',
            'data.pos_reference',
            'payload.posReference',
            'payload.PosReference',
            'payload.pos_reference',
            'request.documentId',
            'request.DocumentId',
            'request.document_id',
          ]),
        ),
      ].filter(Boolean),
    ),
  ) as string[]
}

function extractProxyResults(data: any): any[] {
  // Tanzania and Cloud invoice status endpoints return an invoices collection.
  if (Array.isArray(data?.invoices)) return data.invoices
  if (Array.isArray(data?.data?.invoices)) return data.data.invoices
  // Queue lookups wrap the persisted row under request; completion data is
  // stored in responseData rather than directly on the queue envelope.
  if (data?.request && typeof data.request === 'object') {
    return extractProxyResults(data.request)
  }
  if (data?.responseData && typeof data.responseData === 'object') {
    return extractProxyResults(data.responseData)
  }
  if (Array.isArray(data)) return data

  const candidates = [
    data?.results,
    data?.items,
    data?.entries,
    data?.value,
    data?.pending,
    data?.data?.results,
    data?.data?.items,
    data?.data?.entries,
    data?.data?.value,
    data?.data?.pending,
    data?.payload?.results,
    data?.payload?.items,
    data?.payload?.entries,
    data?.payload?.value,
    data?.payload?.pending,
    data?.response?.results,
    data?.response?.items,
    data?.response?.entries,
    data?.response?.value,
    data?.response?.pending,
  ]

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate
  }

  if (data && typeof data === 'object') {
    const hasResultShape = Boolean(
      extractProxyCorrelationKeys(data).length || extractProxyStatus(data),
    )
    if (hasResultShape) return [data]
  }

  return []
}

function hasFinalFiscalizationPayload(source: any): boolean {
  const receipt = mapFiscalReceipt(source)
  const hasReceiptEvidence = Boolean(
    receipt?.receiptNumber ||
    receipt?.receiptSignature ||
    receipt?.fiscalVerificationCode ||
    receipt?.fiscalQrCodeData ||
    receipt?.receiptInternalData,
  )
  if (hasReceiptEvidence) return true

  const fiscalizedFlag = upperTrim(
    extractFirstString(source, [
      'isFiscalized',
      'is_fiscalized',
      'details.isFiscalized',
      'details.is_fiscalized',
      'data.isFiscalized',
      'data.is_fiscalized',
      'payload.isFiscalized',
      'payload.is_fiscalized',
      'final.isFiscalized',
      'final.is_fiscalized',
    ]),
  )
  const docNo = extractProxyDocumentNumber(source)
  if (docNo && ['TRUE', '1', 'YES'].includes(fiscalizedFlag || '')) return true

  const status = extractProxyStatus(source)
  if (docNo && status && FINAL_SUCCESS_STATUSES.has(status)) return true

  return false
}

function isFailedFiscalizationPayload(source: any): boolean {
  const status = extractProxyStatus(source)
  if (status && FINAL_FAILURE_STATUSES.has(status)) return true

  const explicitError = getPath(source, 'error')
  const nestedError = getPath(source, 'details.error')
  const dataError = getPath(source, 'data.error')
  const payloadError = getPath(source, 'payload.error')
  const responseError = getPath(source, 'response.error')
  const finalError = getPath(source, 'final.error')
  const submissionError = getPath(source, 'submission.error')

  const hasErrorFlag = [
    explicitError,
    nestedError,
    dataError,
    payloadError,
    responseError,
    finalError,
    submissionError,
  ].some((value) => value === true)

  if (!hasErrorFlag) return false

  // Some proxy/cloud envelopes set error=true while still returning
  // success-coded outcomes (e.g. message="Success"). Do not treat those
  // as terminal failures unless a real failure status is present.
  if (hasSuccessEnvelope(source)) return false

  return true
}

function mergeFiscalizationResponses(submission: any, final: any) {
  const submissionObj =
    submission && typeof submission === 'object'
      ? submission
      : { value: submission }
  const finalObj = final && typeof final === 'object' ? final : { value: final }

  return {
    ...submissionObj,
    ...finalObj,
    submission: submission ?? null,
    final: final ?? null,
    finalReceivedAt: new Date().toISOString(),
  }
}

async function persistProxySubmission(input: {
  stationId: string
  transactionId: string
  engine: string
  fiscalDocumentId?: string | null
  cloudTransactionId?: string | null
  requestPayload?: unknown
  responsePayload: unknown
  existingEventId?: string | null
  idempotencyKey?: string | null
}) {
  const cloudTransactionId = isUuid(String(input.cloudTransactionId || ''))
    ? String(input.cloudTransactionId)
    : null

  return await withTransaction(async (client) => {
    const recorded = await persistFiscalizationEventRepo({
      stationId: input.stationId,
      transactionId: input.transactionId,
      engine: input.engine,
      transport: 'proxy',
      status: 'PENDING',
      fiscalDocumentId: input.fiscalDocumentId ?? null,
      requestPayload: input.requestPayload,
      responsePayload: input.responsePayload,
      existingEventId: input.existingEventId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      client,
    })

    const result = await txQuery<any>(
      client,
      `UPDATE transactions
          SET status = 'FISCALIZING',
              fiscal_document_id = COALESCE(NULLIF(BTRIM(CAST($3 AS text)), ''), fiscal_document_id),
              cloud_transaction_id = COALESCE($4::uuid, cloud_transaction_id),
              latest_fiscal_event_id = $5::uuid,
              fiscalization_response = $6,
              last_error = NULL,
              updated_at = NOW()
        WHERE station_id = $1
          AND id = $2::uuid
          AND deleted_at IS NULL
      RETURNING *`,
      [
        input.stationId,
        input.transactionId,
        input.fiscalDocumentId ?? null,
        cloudTransactionId,
        recorded.event.id,
        JSON.stringify(recorded.compatibilitySummary),
      ],
    )

    return result.rows?.[0] ?? null
  })
}

async function listPendingProxyFiscalizationTransactions(
  stationId: string,
  limit = 50,
  transactionIds?: readonly string[],
) {
  return await queryAll<any>(
    `SELECT t.id,
            t.station_id,
            t.pos_reference,
            t.status,
            t.fiscal_document_id,
            t.cloud_transaction_id,
            t.fiscalization_response,
            t.latest_fiscal_event_id,
            t.created_at,
            t.updated_at,
            event.id AS fiscal_event_id,
            event.engine AS fiscal_event_engine,
            event.request_payload AS fiscal_event_request_payload,
            event.response_payload AS fiscal_event_response_payload
       FROM transactions t
       LEFT JOIN fiscalization_events event
         ON event.id = t.latest_fiscal_event_id
        AND event.station_id = t.station_id
        AND event.transaction_id = t.id
      WHERE t.station_id = $1
        AND t.deleted_at IS NULL
        AND t.status = 'FISCALIZING'
        AND (t.fiscalization_reference IS NULL OR btrim(t.fiscalization_reference) = '')
        AND ($3::uuid[] IS NULL OR t.id = ANY($3::uuid[]))
      ORDER BY t.updated_at ASC
      LIMIT $2`,
    [stationId, limit, transactionIds ?? null],
  )
}

function getStoredProxyFiscalizationPayload(txn: any) {
  return resolveCanonicalFiscalizationPayload({
    eventResponsePayload: txn?.fiscal_event_response_payload,
    legacyTransactionResponse: txn?.fiscalization_response,
  }).payload
}

function matchesFiscalizationResult(txn: any, result: any): boolean {
  const stored = getStoredProxyFiscalizationPayload(txn)
  const candidateKeys = new Set(
    [
      upperTrim(txn?.fiscal_document_id),
      upperTrim(String(txn?.cloud_transaction_id || '')),
      upperTrim(String(txn?.pos_reference || '')),
      ...extractProxyCorrelationKeys(stored),
    ].filter(Boolean) as string[],
  )
  if (!candidateKeys.size) return false

  const resultKeys = extractProxyCorrelationKeys(result)
  return resultKeys.some((value) => candidateKeys.has(value))
}

/**
 * Keep the latest non-terminal proxy status in the existing fiscalization
 * event. Never create an event for a GET and never touch transactions.updated_at
 * (which controls the pending reconciliation order). Skip identical responses.
 */
async function updatePendingProxyInvoiceStatus(input: {
  stationId: string
  transactionId: string
  eventId: string | null
  documentId: string | null
  statusResponse: unknown
}): Promise<boolean> {
  if (!input.eventId) return false

  return await withTransaction(async (client) => {
    const tx = await txQuery<{
      status: string
      latest_fiscal_event_id: string | null
    }>(
      client,
      `SELECT status, latest_fiscal_event_id
         FROM transactions
        WHERE station_id = $1
          AND id = $2::uuid
          AND deleted_at IS NULL
        FOR UPDATE`,
      [input.stationId, input.transactionId],
    )
    const current = tx.rows?.[0]
    if (
      current?.status !== 'FISCALIZING' ||
      current.latest_fiscal_event_id !== input.eventId
    ) return false

    const event = await txQuery<{
      engine: string
      status: string
      request_payload: unknown
      response_payload: unknown
    }>(
      client,
      `SELECT engine, status, request_payload, response_payload
         FROM fiscalization_events
        WHERE id = $1::uuid
          AND station_id = $2::uuid
          AND transaction_id = $3::uuid
          AND transport = 'proxy'
        FOR UPDATE`,
      [input.eventId, input.stationId, input.transactionId],
    )
    const existing = event.rows?.[0]
    if (!existing || existing.status !== 'PENDING') return false

    const responsePayload = mergeChangedProxyInvoiceStatus(
      existing.response_payload,
      input.statusResponse,
    )
    if (responsePayload === null) return false

    const recorded = await persistFiscalizationEventRepo({
      stationId: input.stationId,
      transactionId: input.transactionId,
      engine: existing.engine,
      transport: 'proxy',
      status: 'PENDING',
      existingEventId: input.eventId,
      fiscalDocumentId: input.documentId,
      requestPayload: existing.request_payload,
      responsePayload,
      client,
    })

    await txQuery(
      client,
      `UPDATE transactions
          SET fiscalization_response = $3
        WHERE station_id = $1
          AND id = $2::uuid
          AND status = 'FISCALIZING'
          AND latest_fiscal_event_id = $4::uuid`,
      [
        input.stationId,
        input.transactionId,
        JSON.stringify(recorded.compatibilitySummary),
        input.eventId,
      ],
    )
    return true
  })
}

async function reconcilePendingProxyFiscalizations(input: {
  stationId: string
  pendingLimit?: number
  resultsLimit?: number
  excludeTransactionIds?: ReadonlySet<string>
  mode?: 'bulk-results' | 'kenya-document-status' | 'tanzania-document-status'
  transactionIds?: readonly string[]
}) {
  const directCountry =
    input.mode === 'tanzania-document-status'
      ? 'TZ'
      : input.mode === 'kenya-document-status'
        ? 'KE'
        : null
  const directDocumentLookup = directCountry !== null
  const pendingRows = await listPendingProxyFiscalizationTransactions(
    input.stationId,
    Math.max(1, Number(input.pendingLimit ?? 50)),
    input.transactionIds,
  )
  const pending = input.excludeTransactionIds?.size
    ? pendingRows.filter(
        (row) => !input.excludeTransactionIds?.has(String(row.id)),
      )
    : pendingRows
  if (!pending.length) {
    return { checked: 0, finalized: 0, failed: 0, polledResults: 0 }
  }

  const oldestPendingAt = pending.reduce((acc, row) => {
    const ts = row?.updated_at ? new Date(row.updated_at).getTime() : NaN
    if (!Number.isFinite(ts)) return acc
    return Math.min(acc, ts)
  }, Date.now())

  const sinceMs = Math.max(
    oldestPendingAt - 5 * 60 * 1000,
    Date.now() - 24 * 60 * 60 * 1000,
  )

  let results: any[] = []
  if (!directDocumentLookup) {
    try {
      const sinceRes = await getFiscalizationResultsSinceViaProxy(
        input.stationId,
        {
          since: new Date(sinceMs).toISOString(),
          limit: Math.max(25, Number(input.resultsLimit ?? 200)),
        },
      )

      if (!sinceRes.ok) {
        logger.warn(`[${WORKER_NAME}] proxy result reconciliation poll failed`, {
          stationId: input.stationId,
          status: sinceRes.status,
        })
      } else {
        results = extractProxyResults(sinceRes.data)
      }
    } catch (error: any) {
      logger.warn(`[${WORKER_NAME}] proxy result reconciliation poll errored`, {
        stationId: input.stationId,
        error: String(error?.message || error),
      })
    }

    if (!results.length) {
      try {
        const pendingRes = await getOfflineQueuePendingViaProxy(input.stationId)
        if (!pendingRes.ok) {
          logger.warn(
            `[${WORKER_NAME}] proxy offline queue pending poll failed`,
            {
              stationId: input.stationId,
              status: pendingRes.status,
            },
          )
        } else {
          results = extractProxyResults(pendingRes.data)
        }
      } catch (error: any) {
        logger.warn(`[${WORKER_NAME}] proxy offline queue pending poll errored`, {
          stationId: input.stationId,
          error: String(error?.message || error),
        })
      }
    }

    if (pending.length && !results.length) {
      logger.warn(
        `[${WORKER_NAME}] no proxy reconciliation results for pending fiscalizations`,
        {
          stationId: input.stationId,
          pendingCount: pending.length,
          since: new Date(sinceMs).toISOString(),
          transactionIds: pending.map((row) => String(row.id)),
        },
      )
    }

  }

  // Independently recover older Kenya and Tanzania invoices that have fallen
  // outside the time-windowed bulk results feed. Never infer approval from the
  // HTTP 200 envelope; only an exactly matching invoice's terminal status.
  const statusByTransactionId = new Map<string, Record<string, unknown>>()
  if (directDocumentLookup) {
    const batchSize = 4
    for (let index = 0; index < pending.length; index += batchSize) {
      const batch = pending.slice(index, index + batchSize)
      await Promise.all(batch.map(async (txn) => {
        const request = txn?.fiscal_event_request_payload
        const originalDocumentId =
          (request && typeof request === 'object'
            ? String(request.documentId ?? request.DocumentId ?? '').trim()
            : '') ||
          trimString(txn?.fiscal_document_id) ||
          trimString(txn?.pos_reference)
        if (!originalDocumentId) return
        try {
          if (!directCountry) return
          const invoice = await getCountryInvoiceStatusViaProxy(
            input.stationId,
            originalDocumentId,
            directCountry,
          )
          // Include non-terminal results: the current event can be updated
          // in place when the returned invoice status materially changes.
          statusByTransactionId.set(String(txn.id), invoice)
        } catch (error: unknown) {
          logger.warn(`[${WORKER_NAME}] ${directCountry} invoice status lookup failed`, {
            stationId: input.stationId,
            transactionId: String(txn.id),
            error: String(error instanceof Error ? error.message : error),
          })
        }
      }))
    }
  }

  let finalized = 0
  let failed = 0
  const defaultProxyEngine = await loadFiscalizationEngine(input.stationId)

  for (const txn of pending) {
    const stored = getStoredProxyFiscalizationPayload(txn)
    const proxyEngine =
      String(txn?.fiscal_event_engine || defaultProxyEngine).trim() ||
      defaultProxyEngine
    let matched = directDocumentLookup
      ? statusByTransactionId.get(String(txn.id))
      : results.find((result) => matchesFiscalizationResult(txn, result))

    if (!matched && !directDocumentLookup) {
      const requestId = extractProxyRequestId(stored, {
        includeGenericId: false,
      })
      if (requestId) {
        try {
          const lookup = await getOfflineQueueItemViaProxy(
            input.stationId,
            requestId,
          )
          if (lookup.ok) matched = lookup.data
        } catch (error: any) {
          logger.warn(`[${WORKER_NAME}] proxy offline item lookup failed`, {
            stationId: input.stationId,
            transactionId: String(txn.id),
            requestId,
            error: String(error?.message || error),
          })
        }
      }
    }

    if (!matched) {
      if (directDocumentLookup) continue
      logger.warn(
        `[${WORKER_NAME}] pending proxy fiscalization has no matching proxy result`,
        {
          stationId: input.stationId,
          transactionId: String(txn.id),
          candidateKeys: [
            upperTrim(txn?.fiscal_document_id),
            upperTrim(String(txn?.cloud_transaction_id || '')),
            upperTrim(String(txn?.pos_reference || '')),
            ...extractProxyCorrelationKeys(stored),
          ].filter(Boolean),
        },
      )
      continue
    }

    // A final decision is committed under a row lock below so overlapping
    // browser and worker requests cannot both finalize this attempt.
    const directOutcome = directDocumentLookup
      ? classifyProxyInvoiceStatus(matched)
      : null
    const merged = mergeFiscalizationResponses(stored, matched)
    if (directDocumentLookup) {
      merged.statusLookup = matched
    }
    const matchedDocId =
      extractProxyDocumentId(matched) ||
      extractProxyDocumentId(stored) ||
      trimString(txn?.fiscal_document_id)

    const awaitingFinalResult = directDocumentLookup
      ? directOutcome === 'pending'
      : !hasFinalFiscalizationPayload(matched) &&
        !isFailedFiscalizationPayload(matched)

    if (awaitingFinalResult) {
      if (directDocumentLookup) {
        // Most frequent 10-minute GET responses are unchanged. Compare the
        // already-loaded snapshot before taking a database lock.
        if (mergeChangedProxyInvoiceStatus(stored, matched) === null) continue
        await updatePendingProxyInvoiceStatus({
          stationId: input.stationId,
          transactionId: String(txn.id),
          eventId: txn?.fiscal_event_id ?? null,
          documentId: matchedDocId,
          statusResponse: matched,
        }).catch((error: unknown) => {
          logger.warn(`[${WORKER_NAME}] unable to update pending invoice status`, {
            stationId: input.stationId,
            transactionId: String(txn.id),
            error: String(error instanceof Error ? error.message : error),
          })
        })
        continue
      }

      const matchedRequestId = extractProxyRequestId(matched, {
        includeGenericId: false,
      })
      const storedRequestId = extractProxyRequestId(stored, {
        includeGenericId: false,
      })
      const matchedDocNumber = extractProxyDocumentNumber(matched)
      const storedDocNumber = extractProxyDocumentNumber(stored)

      const shouldRefreshStoredSubmission = Boolean(
        matchedRequestId ||
        (!storedDocNumber && matchedDocNumber) ||
        (!extractProxyDocumentId(stored) && extractProxyDocumentId(matched)),
      )

      if (shouldRefreshStoredSubmission) {
        await persistProxySubmission({
          stationId: input.stationId,
          transactionId: String(txn.id),
          engine: proxyEngine,
          fiscalDocumentId: matchedDocId,
          cloudTransactionId: matchedRequestId || storedRequestId,
          requestPayload: txn?.fiscal_event_request_payload ?? null,
          responsePayload: merged,
          existingEventId: txn?.fiscal_event_id ?? null,
        }).catch(() => {})
      }

      continue
    }

    if (directDocumentLookup
      ? directOutcome === 'failed'
      : isFailedFiscalizationPayload(matched)) {
      const failedTransaction = await withTransaction(async (client) => {
        const locked = await txQuery<{
          status: string
          latest_fiscal_event_id: string | null
        }>(
          client,
          `SELECT status, latest_fiscal_event_id
             FROM transactions
            WHERE station_id = $1
              AND id = $2::uuid
              AND deleted_at IS NULL
            FOR UPDATE`,
          [input.stationId, String(txn.id)],
        )
        const current = locked.rows?.[0]
        if (!current || current.status !== 'FISCALIZING' ||
          String(current.latest_fiscal_event_id ?? '') !==
            String(txn.fiscal_event_id ?? '')) return null
        return await markTransactionFailed({
        stationId: input.stationId,
        client,
        transactionId: String(txn.id),
        lastError:
          extractFailureMessage(matched) || 'Proxy fiscalization failed',
        incrementRetryCount: true,
        fiscalDocumentId: matchedDocId,
        fiscalEvent: {
          engine: proxyEngine,
          transport: 'proxy',
          existingEventId: txn?.fiscal_event_id ?? null,
          requestPayload: txn?.fiscal_event_request_payload ?? null,
          responsePayload: merged,
          errorMessage:
            extractFailureMessage(matched) || 'Proxy fiscalization failed',
        },
        })
      }).catch(() => null)
      if (!failedTransaction) continue

      logger.warn(`[${WORKER_NAME}] proxy fiscalization result marked failed`, {
        stationId: input.stationId,
        transactionId: String(txn.id),
        documentId: matchedDocId,
        status: extractProxyStatus(matched),
      })

      failed += 1
      continue
    }

    if (
      directDocumentLookup
        ? directOutcome !== 'approved'
        : !hasFinalFiscalizationPayload(matched)
    ) continue

    const receipt = mapFiscalReceipt(merged) || mapFiscalReceipt(matched)
    const fiscalReference =
      upperTrim(receipt?.documentNumber) ||
      upperTrim(receipt?.receiptNumber) ||
      extractProxyDocumentNumber(matched) ||
      extractProxyDocumentNumber(stored)

    const fiscalizedTransaction = await withTransaction(async (client) => {
      const locked = await txQuery<{
        status: string
        latest_fiscal_event_id: string | null
      }>(
        client,
        `SELECT status, latest_fiscal_event_id
           FROM transactions
          WHERE station_id = $1
            AND id = $2::uuid
            AND deleted_at IS NULL
          FOR UPDATE`,
        [input.stationId, String(txn.id)],
      )
      const current = locked.rows?.[0]
      if (!current || current.status !== 'FISCALIZING' ||
        String(current.latest_fiscal_event_id ?? '') !==
          String(txn.fiscal_event_id ?? '')) return null
      return await markTransactionFiscalized({
      stationId: input.stationId,
      client,
      transactionId: String(txn.id),
      fiscalizationReference: fiscalReference,
      fiscalDocumentId: matchedDocId,
      fiscalEvent: {
        engine: proxyEngine,
        transport: 'proxy',
        reference: fiscalReference,
        existingEventId: txn?.fiscal_event_id ?? null,
        requestPayload: txn?.fiscal_event_request_payload ?? null,
        responsePayload: merged,
      },
      })
    }).catch(() => null)
    if (!fiscalizedTransaction) continue

    await syncDeductionForTransaction({
      stationId: input.stationId,
      transactionId: String(txn.id),
    }).catch((err) => {
      logger.error(`[${WORKER_NAME}] Failed to sync tank deduction`, {
        error: err,
        transactionId: String(txn.id),
      })
    })

    const autoPrint = await enqueueAutoPrintFiscalReceipt({
      stationId: input.stationId,
      transactionId: String(txn.id),
    }).catch((error: any) => {
      logger.error(`[${WORKER_NAME}] proxy auto-print enqueue failed`, {
        stationId: input.stationId,
        transactionId: String(txn.id),
        error: String(error?.message || error),
      })
      return null
    })

    logger.info(`[${WORKER_NAME}] proxy fiscalization result reconciled`, {
      stationId: input.stationId,
      transactionId: String(txn.id),
      documentId: matchedDocId,
      documentNumber: fiscalReference,
      status: extractProxyStatus(matched),
      autoPrintEnabled: autoPrint?.enabled ?? null,
      autoPrintEnqueued: autoPrint?.enqueued ?? false,
      printJobId: autoPrint?.printJobId ?? null,
    })

    finalized += 1
  }

  return {
    checked: pending.length,
    finalized,
    failed,
    polledResults: results.length,
  }
}

/**
 * Explicit reconciliation for a Kenya station, limited to existing local
 * FISCALIZING transactions. No invoice is submitted or re-submitted.
 */
/**
 * Tanzania proxy-only status reconciliation. Requires the station itself
 * to be configured for Tanzania; operators cannot supply a country override.
 */
export async function reconcileTanzaniaFiscalizingTransactions(input: {
  stationId: string
  transactionIds?: string[]
}) {
  const route = await getStationFiscalizationRoute(input.stationId)
  if (route.country !== 'TZ' || route.route !== 'proxy') {
    return { checked: 0, finalized: 0, failed: 0, polledResults: 0, skipped: true }
  }
  return await reconcilePendingProxyFiscalizations({
    stationId: input.stationId,
    mode: 'tanzania-document-status',
    pendingLimit: input.transactionIds?.length || 50,
    transactionIds: input.transactionIds,
  })
}

export async function reconcileKenyaFiscalizingTransactions(input: {
  stationId: string
  transactionIds?: string[]
}) {
  const route = await getStationFiscalizationRoute(input.stationId)
  if (!['KE', 'KEN', 'KENYA'].includes(String(route.country ?? '').toUpperCase()) || route.route !== 'proxy') {
    return { checked: 0, finalized: 0, failed: 0, polledResults: 0, skipped: true }
  }
  return await reconcilePendingProxyFiscalizations({
    stationId: input.stationId,
    mode: 'kenya-document-status',
    pendingLimit: input.transactionIds?.length || 50,
    transactionIds: input.transactionIds,
  })
}

export async function sendClaimedTransactionToProxy(input: {
  stationId: string
  station: any
  txn: any
  linkingWindowSeconds: number | null
  countryCode?: string | null
  trigger: 'worker' | 'sendNow'
}) {
  const {
    stationId,
    station,
    txn,
    linkingWindowSeconds,
    countryCode,
    trigger,
  } = input

  let docId: string | null = null
  let docNo: string | null = null
  let proxyEngine = 'proxy'
  let proxyRequestPayload: unknown = null
  let proxyHttpResponse: { status: number; body: unknown } | null = null

  try {
    proxyEngine = await loadFiscalizationEngine(stationId)
    const customer =
      txn.customer_id != null
        ? await loadCustomer(stationId, txn.customer_id)
        : null
    const country = normalizeFiscalCountryCode(countryCode ?? station?.country)
    const stationForPayload = country ? { ...station, country } : station
    const defaultTaxType = await getDefaultTaxTypeForCountry(country)
    const vatRate =
      defaultTaxType?.rate != null
        ? Number(defaultTaxType.rate)
        : await vatRateForCountry(stationId, country)
    const createdByName = await getUserDisplayName(txn.allocated_by)

    const fullTxn =
      (await loadTransactionForProxySend(stationId, String(txn.id))) ?? txn
    const pumpNumber =
      fullTxn.pump_number != null ? Number(fullTxn.pump_number) : null
    const enrichment = await resolveEnrichmentFromTables(
      stationId,
      String(fullTxn.id ?? txn.id),
      pumpNumber,
      fullTxn.fuel_type ?? txn.fuel_type ?? null,
    )

    const mappedInvoice = mapTransactionToProxyInvoice({
      transaction: fullTxn,
      customer,
      station: stationForPayload,
      vatRate,
      taxType: defaultTaxType?.code ?? null,
      taxRate: defaultTaxType?.rate ?? null,
      createdByName,
      enrichment,
    })
    const invoice = isTanzaniaCountry(country)
      ? await enrichTanzaniaProxyInvoice({
          stationId,
          transaction: fullTxn,
          customer,
          createdByName,
          invoice: mappedInvoice,
        })
      : mappedInvoice
    proxyRequestPayload = invoice

    logger.info(`[${WORKER_NAME}] submitting transaction to proxy`, {
      stationId,
      transactionId: String(txn.id),
      trigger,
      hasCustomer: !!txn.customer_id,
      lineCount: Array.isArray(fullTxn?.lines) ? fullTxn.lines.length : 0,
      linkingWindowExpired: isLinkingWindowExpired(txn, linkingWindowSeconds),
      country,
      payloadContract: isTanzaniaCountry(country) ? 'tanzania' : 'legacy',
    })

    getRuntimeBus().publish('proxy', {
      type: 'proxySendAttempt',
      stationId,
      transactionId: String(txn.id),
      hasCustomer: !!txn.customer_id,
      linkingWindowExpired: isLinkingWindowExpired(txn, linkingWindowSeconds),
      trigger,
      at: Date.now(),
    })

    const res = await submitInvoiceToProxy(stationId, invoice, {
      idempotencyKey: `${stationId}:${txn.id}`,
      onPreparedPayload: (payload) => {
        proxyRequestPayload = payload
      },
    })
    proxyHttpResponse = { status: res.status, body: res.data }
    if (!res.ok)
      throw new Error(
        `Proxy submit failed: ${res.status} ${JSON.stringify(res.data)}`,
      )

    // Tanzania final responses may omit documentId. The exact identifier sent
    // to the proxy remains authoritative and is safer than leaving the local
    // transaction without a correlation identifier.
    docId = extractProxyDocumentId(res.data) || trimString(invoice.documentId)
    docNo = extractProxyDocumentNumber(res.data)

    const requestId = extractProxyRequestId(res.data, {
      includeGenericId: false,
    })
    const hasFinalPayload = hasFinalFiscalizationPayload(res.data)
    const hasFailurePayload = isFailedFiscalizationPayload(res.data)

    try {
      if (hasFailurePayload) {
        const failedTransaction = await markTransactionFailed({
          stationId,
          transactionId: String(txn.id),
          lastError:
            extractFailureMessage(res.data) || 'Proxy fiscalization failed',
          incrementRetryCount: true,
          fiscalDocumentId: docId,
          fiscalEvent: {
            engine: proxyEngine,
            transport: 'proxy',
            requestPayload: proxyRequestPayload,
            responsePayload: res.data ?? {},
            errorMessage:
              extractFailureMessage(res.data) || 'Proxy fiscalization failed',
            idempotencyKey: `proxy:${txn.id}:attempt:${Number(txn.retry_count ?? 0)}`,
          },
        })
        await enqueueFiscalInboxReviewFailure({
          stationId,
          topic: 'external_fiscalization',
          requestId: `proxy-fiscalization-review:${txn.id}`,
          error:
            extractFailureMessage(res.data) || 'Proxy fiscalization failed',
          message: {
            type: 'proxyFiscalizationReviewRequired',
            stationId,
            transactionId: String(txn.id),
            documentId: docId,
            documentNumber: docNo,
            fiscalEventId: failedTransaction?.latest_fiscal_event_id ?? null,
            fiscalizationSummary:
              failedTransaction?.fiscalization_response ?? null,
            at: Date.now(),
          },
        }).catch((err) => {
          logger.error(
            `[${WORKER_NAME}] failed to enqueue fiscal inbox review`,
            {
              stationId,
              transactionId: String(txn.id),
              error: String((err as any)?.message || err),
            },
          )
        })
      } else if (hasFinalPayload) {
        await markTransactionFiscalized({
          stationId,
          transactionId: String(txn.id),
          fiscalizationReference: docNo,
          fiscalDocumentId: docId,
          fiscalEvent: {
            engine: proxyEngine,
            transport: 'proxy',
            reference: docNo,
            requestPayload: proxyRequestPayload,
            responsePayload: res.data ?? {},
            idempotencyKey: `proxy:${txn.id}:attempt:${Number(txn.retry_count ?? 0)}`,
          },
        })
      } else {
        await persistProxySubmission({
          stationId,
          transactionId: String(txn.id),
          engine: proxyEngine,
          fiscalDocumentId: docId,
          cloudTransactionId: requestId,
          requestPayload: proxyRequestPayload,
          responsePayload: {
            submission: res.data ?? {},
            requestId,
            documentId: docId,
            documentNumber: docNo,
            submittedAt: new Date().toISOString(),
            submitStatus: res.status,
            final: null,
          },
          idempotencyKey: `proxy:${txn.id}:attempt:${Number(txn.retry_count ?? 0)}`,
        })
      }
    } catch (error: any) {
      logger.error(
        `[${WORKER_NAME}] proxy submit succeeded but local fiscalization update failed`,
        {
          stationId,
          transactionId: String(txn.id),
          trigger,
          documentId: docId,
          documentNumber: docNo,
          hasFinalPayload,
          error: String(error?.message || error),
        },
      )
      throw error
    }

    if (hasFailurePayload) {
      logger.warn(`[${WORKER_NAME}] proxy submit returned terminal failure`, {
        stationId,
        transactionId: String(txn.id),
        trigger,
        documentId: docId,
        documentNumber: docNo,
        status: extractProxyStatus(res.data),
        message: extractFailureMessage(res.data),
      })
    } else if (hasFinalPayload) {
      await syncDeductionForTransaction({
        stationId,
        transactionId: String(txn.id),
      }).catch((err) => {
        logger.error(`[${WORKER_NAME}] Failed to sync tank deduction`, {
          error: err,
          transactionId: String(txn.id),
        })
      })

      const autoPrint = await enqueueAutoPrintFiscalReceipt({
        stationId,
        transactionId: String(txn.id),
      }).catch((error: any) => {
        logger.error(`[${WORKER_NAME}] proxy auto-print enqueue failed`, {
          stationId,
          transactionId: String(txn.id),
          trigger,
          error: String(error?.message || error),
        })
        return null
      })

      logger.info(`[${WORKER_NAME}] proxy submit succeeded`, {
        stationId,
        transactionId: String(txn.id),
        trigger,
        documentId: docId,
        documentNumber: docNo,
        finalized: true,
        autoPrintEnabled: autoPrint?.enabled ?? null,
        autoPrintEnqueued: autoPrint?.enqueued ?? false,
        printJobId: autoPrint?.printJobId ?? null,
      })
    } else {
      logger.info(
        `[${WORKER_NAME}] proxy submit accepted; awaiting final result`,
        {
          stationId,
          transactionId: String(txn.id),
          trigger,
          documentId: docId,
          documentNumber: docNo,
          requestId,
        },
      )
    }

    getRuntimeBus().publish('proxy', {
      type: 'proxySendSuccess',
      stationId,
      transactionId: String(txn.id),
      documentId: docId,
      documentNumber: docNo,
      trigger,
      awaitingFinalResult: !hasFinalPayload,
      at: Date.now(),
    })

    return {
      ok: true as const,
      documentId: docId,
      documentNumber: docNo,
      awaitingFinalResult: !hasFinalPayload,
    }
  } catch (e: any) {
    logger.error(`[${WORKER_NAME}] proxy submit failed`, {
      stationId,
      transactionId: String(txn.id),
      trigger,
      error: String(e?.message || e),
    })

    getRuntimeBus().publish('proxy', {
      type: 'proxySendFailed',
      stationId,
      transactionId: String(txn.id),
      error: String(e?.message || e),
      trigger,
      at: Date.now(),
    })

    const failedTransaction = await markTransactionFailed({
      stationId,
      transactionId: String(txn.id),
      lastError: String(e?.message || e),
      incrementRetryCount: true,
      fiscalDocumentId: docId,
      fiscalEvent: {
        engine: proxyEngine,
        transport: 'proxy',
        requestPayload: proxyRequestPayload,
        responsePayload: {
          error: String(e?.message || e),
          documentId: docId,
          ...(proxyHttpResponse
            ? {
                httpStatus: proxyHttpResponse.status,
                proxyResponse: proxyHttpResponse.body,
              }
            : {}),
        },
        errorMessage: String(e?.message || e),
        idempotencyKey: `proxy:${txn.id}:attempt:${Number(txn.retry_count ?? 0)}`,
      },
    }).catch(() => null)
    await enqueueFiscalInboxReviewFailure({
      stationId,
      topic: 'external_fiscalization',
      requestId: `proxy-fiscalization-review:${txn.id}`,
      error: e,
      message: {
        type: 'proxyFiscalizationReviewRequired',
        stationId,
        transactionId: String(txn.id),
        documentId: docId,
        trigger,
        fiscalEventId: failedTransaction?.latest_fiscal_event_id ?? null,
        fiscalizationSummary: failedTransaction?.fiscalization_response ?? null,
        error: String(e?.message || e),
        at: Date.now(),
      },
    }).catch((err) => {
      logger.error(`[${WORKER_NAME}] failed to enqueue fiscal inbox review`, {
        stationId,
        transactionId: String(txn.id),
        error: String((err as any)?.message || err),
      })
    })

    return { ok: false as const, error: String(e?.message || e) }
  }
}

export async function sendTransactionToProxyNow(input: {
  stationId: string
  transactionId: string
}) {
  const route = await getStationFiscalizationRoute(input.stationId)
  if (route.route === 'local_tz') {
    return {
      ok: false as const,
      skipped: true as const,
      reason:
        'Proxy send is disabled because this station is using local Tanzania fiscalization.',
    }
  }

  const station = await safeAsync(
    loadStation(input.stationId),
    'proxySenderWorker.sendNow.loadStation',
  )
  const linkingWindowSeconds = await getStationLinkingWindowSeconds(
    input.stationId,
  )
  const claimed = await tryClaimTransactionForImmediateProxySend(input)

  if (!claimed) {
    return {
      ok: false as const,
      skipped: true as const,
      reason: 'Transaction was not eligible for immediate proxy send',
    }
  }

  return await sendClaimedTransactionToProxy({
    stationId: input.stationId,
    station,
    txn: claimed,
    linkingWindowSeconds,
    countryCode: route.country,
    trigger: 'sendNow',
  })
}

// ─── Credit Note Queue Helpers ──────────────────────────────────────────────

async function claimCreditNoteQueueItems(stationId: string, limit: number) {
  return await queryAll<{
    id: string
    station_id: string
    payload: any
    retry_count: number
    transaction_id: string | null
  }>(
    `WITH claimed AS (
      SELECT tq.id
        FROM transaction_queue tq
        JOIN station_settings ss ON ss.station_id = tq.station_id
       WHERE tq.station_id = $1
         AND tq.status = 'PENDING'
         AND ss.fiscalization_transport = 'proxy'
         AND tq.payload->>'kind' = 'CREDIT_NOTE'
         AND (tq.next_attempt_at IS NULL OR tq.next_attempt_at <= NOW())
       ORDER BY tq.created_at ASC
       FOR UPDATE OF tq SKIP LOCKED
       LIMIT $2
    )
    UPDATE transaction_queue tq
       SET status = 'PROCESSING',
           processing_started_at = NOW(),
           updated_at = NOW()
      FROM claimed
     WHERE tq.id = claimed.id
    RETURNING tq.id, tq.station_id, tq.payload, tq.retry_count, tq.transaction_id`,
    [stationId, limit],
  )
}

async function markCreditNoteQueueDone(queueId: string) {
  await queryOne(
    `UPDATE transaction_queue
        SET status = 'DONE', last_error = NULL, next_attempt_at = NULL, updated_at = NOW()
      WHERE id = $1`,
    [queueId],
  )
}

async function markCreditNoteQueueFailed(
  queueId: string,
  retryCount: number,
  error: string,
  retryDelaySeconds?: number,
) {
  if (retryDelaySeconds != null && retryDelaySeconds > 0) {
    await queryOne(
      `UPDATE transaction_queue
          SET status = 'PENDING',
              retry_count = $2,
              last_error = $3,
              next_attempt_at = NOW() + ($4 * INTERVAL '1 second'),
              updated_at = NOW()
        WHERE id = $1`,
      [queueId, retryCount + 1, error, retryDelaySeconds],
    )
  } else {
    await queryOne(
      `UPDATE transaction_queue
          SET status = 'FAILED',
              retry_count = $2,
              last_error = $3,
              next_attempt_at = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [queueId, retryCount + 1, error],
    )
  }
}

async function updateCreditNoteStatus(
  stationId: string,
  creditNoteId: string,
  status: string,
  opts?: { proxyResponse?: unknown; lastError?: string | null },
) {
  await queryOne(
    `UPDATE credit_notes
        SET status = $3,
            proxy_response = COALESCE($4::jsonb, proxy_response),
            last_error = $5,
            updated_at = NOW()
      WHERE station_id = $1 AND id = $2`,
    [
      stationId,
      creditNoteId,
      status,
      opts?.proxyResponse != null ? JSON.stringify(opts.proxyResponse) : null,
      opts?.lastError ?? null,
    ],
  )
}

async function sendCreditNoteQueueItemToProxy(input: {
  stationId: string
  station: any
  queueItem: {
    id: string
    payload: any
    retry_count: number
    transaction_id: string | null
  }
}) {
  const { stationId, station, queueItem } = input
  const payload =
    typeof queueItem.payload === 'string'
      ? JSON.parse(queueItem.payload)
      : queueItem.payload

  const creditNoteId = String(payload?.creditNoteId ?? '')
  const transactionId = String(
    payload?.transactionId ?? queueItem.transaction_id ?? '',
  )
  const reasonCode = payload?.reasonCode ?? null
  const notes = payload?.notes ?? null

  if (!creditNoteId || !transactionId) {
    logger.error(
      `[${WORKER_NAME}] credit note queue item missing creditNoteId or transactionId`,
      { stationId, queueId: queueItem.id, payload },
    )
    await markCreditNoteQueueFailed(
      queueItem.id,
      queueItem.retry_count,
      'Missing creditNoteId or transactionId in queue payload',
    )
    return {
      ok: false as const,
      error: 'Missing required queue payload fields',
    }
  }

  try {
    const country = station?.country
      ? String(station.country).toUpperCase()
      : null
    if (country !== 'KE' && country !== 'KEN' && country !== 'KENYA') {
      throw new Error('Credit notes are currently supported only for Kenya stations.')
    }
    const defaultTaxType = await getDefaultTaxTypeForCountry(country)
    const vatRate =
      defaultTaxType?.rate != null
        ? Number(defaultTaxType.rate)
        : await vatRateForCountry(stationId, country)

    const fullTxn =
      (await loadTransactionForProxySend(stationId, transactionId)) ??
      (await queryOne<any>(
        `SELECT * FROM transactions WHERE station_id = $1 AND id = $2::uuid AND deleted_at IS NULL`,
        [stationId, transactionId],
      ))

    if (!fullTxn) {
      throw new Error(`Transaction ${transactionId} not found`)
    }

    await updateCreditNoteStatus(stationId, creditNoteId, 'PENDING', {
      lastError: null,
    })

    const customer =
      fullTxn.customer_id != null
        ? await loadCustomer(stationId, fullTxn.customer_id)
        : null
    const pumpNumber =
      fullTxn.pump_number != null ? Number(fullTxn.pump_number) : null
    const enrichment = await resolveEnrichmentFromTables(
      stationId,
      transactionId,
      pumpNumber,
      fullTxn.fuel_type ?? null,
    )

    const documentReference = trimString(fullTxn.fiscal_document_id)
    if (!documentReference) throw new Error('Original fiscal document ID required for Kenya credit note')
    if (!trimString(fullTxn.grade_id) && !trimString(fullTxn.fuel_type)) {
      throw new Error('Credit notes are currently supported only for fuel transactions')
    }

    // Reuse the buyer sent on the original successful Kenya invoice rather
    // than constructing a possibly different buyer from today's customer row.
    const originalInvoiceEvent = await queryOne<{ request_payload: unknown }>(
      `SELECT request_payload
         FROM fiscalization_events
        WHERE station_id = $1::uuid
          AND transaction_id = $2::uuid
          AND status = 'SUCCESS'
        ORDER BY occurred_at ASC, created_at ASC
        LIMIT 1`,
      [stationId, transactionId],
    )

    const creditNotePayload = mapTransactionToProxyCreditNote({
      transaction: fullTxn,
      customer,
      station,
      vatRate,
      taxType: defaultTaxType?.code ?? null,
      taxRate: defaultTaxType?.rate ?? null,
      createdByName: null,
      enrichment,
      creditNoteId,
      originalInvoiceRequest: originalInvoiceEvent?.request_payload,
      documentReference,
      reasonCode,
      notes,
    })

    logger.info(`[${WORKER_NAME}] submitting credit note to proxy`, {
      stationId,
      transactionId,
      creditNoteId,
      queueId: queueItem.id,
    })

    const res = await submitCreditNotesToProxy(stationId, creditNotePayload, {
      idempotencyKey: `${stationId}:cn:${creditNoteId}`,
    })

    if (!res.ok) {
      throw new Error(
        `Proxy credit note submit failed: ${res.status} ${JSON.stringify(res.data)}`,
      )
    }

    const hasFinalPayload = hasFinalFiscalizationPayload(res.data)
    const hasFailurePayload = isFailedFiscalizationPayload(res.data)

    if (hasFailurePayload) {
      await updateCreditNoteStatus(stationId, creditNoteId, 'FAILED', {
        proxyResponse: res.data ?? null,
        lastError:
          extractFailureMessage(res.data) ||
          'Proxy credit note submission failed',
      })
      await markCreditNoteQueueFailed(
        queueItem.id,
        queueItem.retry_count,
        extractFailureMessage(res.data) ||
          'Proxy credit note submission failed',
      )
      logger.warn(`[${WORKER_NAME}] proxy returned failure for credit note`, {
        stationId,
        transactionId,
        creditNoteId,
        status: extractProxyStatus(res.data),
        message: extractFailureMessage(res.data),
      })
      return { ok: false as const, error: 'Proxy returned failure response' }
    }

    await updateCreditNoteStatus(stationId, creditNoteId, 'SENT', {
      proxyResponse: res.data ?? null,
      lastError: null,
    })
    await markCreditNoteQueueDone(queueItem.id)

    logger.info(`[${WORKER_NAME}] credit note proxy submit succeeded`, {
      stationId,
      transactionId,
      creditNoteId,
      documentId: extractProxyDocumentId(res.data),
      documentNumber: extractProxyDocumentNumber(res.data),
      finalized: hasFinalPayload,
    })

    return { ok: true as const, finalized: hasFinalPayload }
  } catch (e: any) {
    const errMsg = String(e?.message || e)
    logger.error(`[${WORKER_NAME}] credit note proxy submit failed`, {
      stationId,
      transactionId,
      creditNoteId,
      queueId: queueItem.id,
      error: errMsg,
    })
    await updateCreditNoteStatus(stationId, creditNoteId, 'FAILED', {
      lastError: errMsg,
    }).catch(() => {})
    const retryDelay = queueItem.retry_count < 3 ? 30 : 120
    await markCreditNoteQueueFailed(
      queueItem.id,
      queueItem.retry_count,
      errMsg,
      retryDelay,
    )
    return { ok: false as const, error: errMsg }
  }
}

// ─── End Credit Note Queue Helpers ───────────────────────────────────────────

/**
 * Resolve pump, nozzle, tank, and product details directly from
 * the relational tables (pumps → nozzles → tanks → products).
 */
async function resolveEnrichmentFromTables(
  stationId: string,
  transactionId: string,
  pumpNumber: number | null,
  fuelType?: string | null,
) {
  // Resolve the product actually sold, not an arbitrary nozzle on the pump.
  // This also picks up refreshed cloud mappings on a first retry.
  const exactProduct = await queryOne<any>(
    `SELECT p.*
       FROM transaction_lines tl
       JOIN products p ON p.id = tl.product_id AND p.station_id = $1
      WHERE tl.transaction_id = $2::uuid
      ORDER BY tl.created_at ASC LIMIT 1`,
    [stationId, transactionId],
  )
  if (pumpNumber == null) return {}

  const pump = await queryOne<{ id: string }>(
    `SELECT id FROM pumps WHERE station_id = $1 AND pump_number = $2`,
    [stationId, pumpNumber],
  )
  if (!pump) return { pumpId: String(pumpNumber) }

  const nozzles = await queryAll<{
    id: string
    tank_id: string | null
    nozzle_number: number | null
  }>(
    `SELECT id, tank_id, nozzle_number FROM nozzles WHERE station_id = $1 AND pump_id = $2 AND is_active = TRUE ORDER BY nozzle_number`,
    [stationId, pump.id],
  )
  if (!nozzles.length) return { pumpId: String(pump.id) }

  let bestNozzle = nozzles[0]
  let bestProduct: any = null

  for (const nz of nozzles) {
    if (!nz.tank_id) continue
    const tank = await queryOne<{
      id: string
      name?: string
      product_id?: string | null
    }>(
      `SELECT id, name, product_id FROM tanks WHERE id = $1 AND station_id = $2`,
      [nz.tank_id, stationId],
    )
    if (!tank?.product_id) continue

    const product = await queryOne<any>(
      `SELECT id, product_id, product_code, product_name, unit_of_measure,
              product_class_code, product_type_code, commodity_code, hazardous_indicator,
              ext_product_id, ext_product_code, ext_product_class_code, ext_product_type_code,
              ext_description, ext_unit_of_measure, ext_unit_of_packaging, ext_unit_price,
              ext_currency, ext_tax_code, ext_hazardous_indicator, tax_rate
       FROM products WHERE id = $1 AND station_id = $2`,
      [tank.product_id, stationId],
    )
    if (!product) continue

    const fuelKey = String(fuelType ?? '')
      .trim()
      .toLowerCase()
    const matches =
      fuelKey &&
      ((product.product_name &&
        product.product_name.toLowerCase().includes(fuelKey)) ||
        (tank.name && tank.name.toLowerCase().includes(fuelKey)))
    if (matches || !bestProduct) {
      bestNozzle = nz
      bestProduct = { ...product, tankId: tank.id, tankName: tank.name }
      if (matches) break
    }
  }

  // Fallback: resolve tank for first nozzle if no product found yet
  if (!bestProduct && bestNozzle.tank_id) {
    const tank = await queryOne<{
      id: string
      name?: string
      product_id?: string | null
    }>(
      `SELECT id, name, product_id FROM tanks WHERE id = $1 AND station_id = $2`,
      [bestNozzle.tank_id, stationId],
    )
    if (tank?.product_id) {
      const product = await queryOne<any>(
        `SELECT id, product_id, product_code, product_name, unit_of_measure,
                product_class_code, product_type_code, commodity_code, hazardous_indicator,
                ext_product_id, ext_product_code, ext_product_class_code, ext_product_type_code,
                ext_description, ext_unit_of_measure, ext_unit_of_packaging, ext_unit_price,
                ext_currency, ext_tax_code, ext_hazardous_indicator, tax_rate
         FROM products WHERE id = $1 AND station_id = $2`,
        [tank.product_id, stationId],
      )
      if (product)
        bestProduct = { ...product, tankId: tank.id, tankName: tank.name }
    }
  }

  const line = await queryOne<{
    unit_price: number | string | null
    tax_rate: number | string | null
    tax_code: string | null
  }>(
    `SELECT tl.unit_price,
            COALESCE(tl.tax_rate, p.tax_rate) AS tax_rate,
            tl.tax_code
     FROM transaction_lines tl
     LEFT JOIN products p
       ON p.id = tl.product_id
      AND p.station_id = $1
     WHERE tl.transaction_id = $2::uuid
     ORDER BY tl.created_at ASC
     LIMIT 1`,
    [stationId, transactionId],
  )

  if (exactProduct) bestProduct = { ...bestProduct, ...exactProduct }

  return {
    pumpId: String(pump.id),
    nozzleId: String(bestNozzle.id),
    tankId:
      bestProduct?.tankId ??
      (bestNozzle.tank_id ? String(bestNozzle.tank_id) : null),
    gradeId: bestProduct?.product_id ?? bestProduct?.product_code ?? null,
    gradeName: bestProduct?.product_name ?? bestProduct?.tankName ?? null,
    // ext_ fields take priority over standard fields
    productId: bestProduct?.ext_product_id ?? bestProduct?.product_id ?? null,
    productCode:
      bestProduct?.ext_product_code ?? bestProduct?.product_code ?? null,
    productClassCode:
      bestProduct?.ext_product_class_code ??
      bestProduct?.product_class_code ??
      null,
    productTypeCode:
      bestProduct?.ext_product_type_code ??
      bestProduct?.product_type_code ??
      null,
    unitOfMeasure:
      bestProduct?.ext_unit_of_measure ?? bestProduct?.unit_of_measure ?? null,
    unitOfPackaging: bestProduct?.ext_unit_of_packaging ?? null,
    unitPrice:
      bestProduct?.ext_unit_price != null
        ? Number(bestProduct.ext_unit_price)
        : line?.unit_price != null
          ? Number(line.unit_price)
          : null,
    taxRate:
      line?.tax_rate != null && Number.isFinite(Number(line.tax_rate))
        ? Number(line.tax_rate)
        : bestProduct?.tax_rate != null &&
            Number.isFinite(Number(bestProduct.tax_rate))
          ? Number(bestProduct.tax_rate)
          : null,
    currency: bestProduct?.ext_currency ?? null,
    taxCode: bestProduct?.ext_tax_code ?? bestProduct?.tax_code ?? line?.tax_code ?? null,
    commodityCode: bestProduct?.commodity_code ?? null,
    hazardousIndicator:
      bestProduct?.ext_hazardous_indicator != null
        ? bestProduct.ext_hazardous_indicator
        : (bestProduct?.hazardous_indicator ?? null),
    description:
      bestProduct?.ext_description ?? bestProduct?.product_name ?? null,
  }
}

export function startProxyFiscalSenderWorker(opts?: {
  pollMs?: number
  stationId?: string
}) {
  const pollMs = opts?.pollMs ?? 1000
  const stationId = opts?.stationId || getStationId()
  const maxInFlight = Math.max(
    1,
    Math.min(20, Number(process.env.VPOS_PROXY_SENDER_MAX_IN_FLIGHT ?? '4')),
  )
  const reconcilePollMs = Math.max(
    pollMs,
    Number(process.env.VPOS_PROXY_RECONCILE_POLL_MS ?? '5000'),
  )
  const pendingLimit = Math.max(
    maxInFlight * 4,
    Number(process.env.VPOS_PROXY_RECONCILE_PENDING_LIMIT ?? '50'),
  )
  const resultsLimit = Math.max(
    pendingLimit * 4,
    Number(process.env.VPOS_PROXY_RECONCILE_RESULTS_LIMIT ?? '200'),
  )

  let stopped = false
  const drain = createWorkerDrain()
  let tickRunning = false
  let creditNoteTickRunning = false
  const creditNoteIdlePoll = new IdlePollPolicy(pollMs, 5_000)
  let lastReconcileAt = 0
  let lastCountryDocumentStatusAt = 0
  const countryDocumentStatusIntervalMs = 10 * 60 * 1000
  const inFlight = new Map<string, Promise<unknown>>()
  const cnInFlight = new Map<string, Promise<unknown>>()

  logger.info(`[${WORKER_NAME}] starting`, {
    stationId,
    pollMs,
    maxInFlight,
    reconcilePollMs,
  })

  function dispatchSend(
    station: any,
    txn: any,
    linkingWindowSeconds: number | null,
    countryCode: string | null,
  ) {
    const transactionId = String(txn.id)
    const run = sendClaimedTransactionToProxy({
      stationId,
      station,
      txn,
      linkingWindowSeconds,
      countryCode,
      trigger: 'worker',
    }).finally(() => {
      inFlight.delete(transactionId)
    })

    inFlight.set(transactionId, drain.track(run))
  }

  async function tick() {
    if (stopped || tickRunning) return
    tickRunning = true

    try {
      const snapshot = await getStationFiscalizationRouteSnapshot(stationId)
      const route = snapshot.route
      if (route.route === 'local_tz') {
        await upsertProcessHeartbeat({
          stationId,
          processName: WORKER_NAME,
          status: 'idle',
          connected: true,
          metrics: {
            pollMs,
            maxInFlight,
            inFlight: inFlight.size,
            cnInFlight: cnInFlight.size,
            reconcilePollMs,
            legacyFiscalizationFallbackReads:
              getFiscalizationLegacyFallbackReadCount(),
            route: route.route,
            skipped: 'local_tz_route',
          },
        }).catch(() => {})
        return
      }

      const linkingWindowSeconds = snapshot.linkingWindowSeconds === undefined
        ? await getStationLinkingWindowSeconds(stationId)
        : normalizeLinkingWindowSeconds(snapshot.linkingWindowSeconds)

      if (Date.now() - lastReconcileAt >= reconcilePollMs) {
        const summary = await reconcilePendingProxyFiscalizations({
          stationId,
          pendingLimit,
          resultsLimit,
          excludeTransactionIds: new Set(inFlight.keys()),
        })
        lastReconcileAt = Date.now()

        if (summary.finalized > 0 || summary.failed > 0) {
          logger.info(`[${WORKER_NAME}] proxy result reconciliation summary`, {
            stationId,
            ...summary,
          })
        }
      }

      if (
        ['KE', 'TZ'].includes(String(route.country ?? '').toUpperCase()) &&
        Date.now() - lastCountryDocumentStatusAt >= countryDocumentStatusIntervalMs
      ) {
        // This runs in the worker even when no operator/browser is connected.
        lastCountryDocumentStatusAt = Date.now()
        try {
          const summary = await reconcilePendingProxyFiscalizations({
            stationId,
            mode: route.country === 'TZ'
              ? 'tanzania-document-status'
              : 'kenya-document-status',
            pendingLimit,
            excludeTransactionIds: new Set(inFlight.keys()),
          })
          if (summary.finalized || summary.failed) {
            logger.info(`[${WORKER_NAME}] ${route.country} DocumentId reconciliation`, {
              stationId,
              ...summary,
            })
          }
        } catch (error: unknown) {
          logger.warn(`[${WORKER_NAME}] ${route.country} DocumentId reconciliation failed`, {
            stationId,
            error: String(error instanceof Error ? error.message : error),
          })
        }
      }

      const capacity = Math.max(0, maxInFlight - inFlight.size)
      if (capacity <= 0) return

      if (stopped) return
      const rows = await claimEligibleProxyFiscalizationTransactionsRepo({
        stationId,
        linkingWindowSeconds,
        limit: capacity,
      })

      if (rows.length === 0) return

      // Full station metadata is only consumed when constructing an invoice.
      // Keep route and linking window in one fresh snapshot and the actual
      // atomic claim fresh on every poll; never cache fiscal eligibility.
      const station = await safeAsync(
        loadStation(stationId),
        'proxySenderWorker.loadStation',
      )

      logger.info(`[${WORKER_NAME}] claimed proxy fiscalization batch`, {
        stationId,
        count: rows.length,
        transactionIds: rows.map((row) => String(row.id)),
        inFlight: inFlight.size,
        capacity,
      })

      for (const txn of rows) {
        dispatchSend(station, txn, linkingWindowSeconds, route.country)
      }
    } finally {
      tickRunning = false
    }
  }

  async function creditNoteTick() {
    if (stopped || creditNoteTickRunning || !creditNoteIdlePoll.ready()) return
    creditNoteTickRunning = true
    try {
      const route = await getStationFiscalizationRoute(stationId)
      if (route.route === 'local_tz') return

      const capacity = Math.max(0, maxInFlight - cnInFlight.size)
      if (capacity <= 0) return

      if (stopped) return
      const items = await claimCreditNoteQueueItems(stationId, capacity)

      if (items.length === 0) {
        // Do not repeatedly claim an empty queue. Active invoice polling,
        // reconciliation, and the worker heartbeat are independent.
        creditNoteIdlePoll.completed(false)
        return
      }
      creditNoteIdlePoll.reset()

      // No station details are needed for an empty credit-note claim.
      const station = await safeAsync(
        loadStation(stationId),
        'proxySenderWorker.creditNoteTick.loadStation',
      )

      logger.info(`[${WORKER_NAME}] claimed credit note queue batch`, {
        stationId,
        count: items.length,
        creditNoteIds: items.map((i) => {
          const p =
            typeof i.payload === 'string' ? JSON.parse(i.payload) : i.payload
          return p?.creditNoteId
        }),
      })

      for (const item of items) {
        const p =
          typeof item.payload === 'string'
            ? JSON.parse(item.payload)
            : item.payload
        const key = String(p?.creditNoteId ?? item.id)
        if (cnInFlight.has(key)) continue
        const run = sendCreditNoteQueueItemToProxy({
          stationId,
          station,
          queueItem: item,
        }).finally(() => cnInFlight.delete(key))
        cnInFlight.set(key, drain.track(run))
      }
    } finally {
      creditNoteTickRunning = false
    }
  }

  const hbTimer = setInterval(
    () =>
      drain.track(upsertProcessHeartbeat({
        stationId,
        processName: WORKER_NAME,
        status: 'OK',
        connected: true,
        metrics: {
          pollMs,
          maxInFlight,
          inFlight: inFlight.size,
          cnInFlight: cnInFlight.size,
          reconcilePollMs,
          legacyFiscalizationFallbackReads:
            getFiscalizationLegacyFallbackReadCount(),
        },
      })).catch(() => {}),
    HEARTBEAT_MS,
  )

  const timer = setInterval(() => drain.track(tick()).catch(() => {}), pollMs)
  const cnTimer = setInterval(() => drain.track(creditNoteTick()).catch(() => {}), pollMs)
  void drain.track(tick()).catch(() => {})
  void drain.track(creditNoteTick()).catch(() => {})
  return async () => {
    stopped = true
    clearInterval(timer)
    clearInterval(cnTimer)
    clearInterval(hbTimer)
    await drain.stop()
  }
}
