export type BorRecoveryState = 'attention' | 'held' | 'released' | 'matched'
export type BorRecoveryFilter = BorRecoveryState | 'all'

export type BorReviewRow = {
  bor_seq_no: string
  source_hash: string
  entry_no: number
  detail_no: number
  xml_sequence: string
  fp_id: number
  trans_seq_no: number
  finish_token: string
  finish_local: string
  system_number: string
  controller_station_id: string
  service_mode: number
  grade_id: number
  grade_option: number
  amount: string
  volume: string
  unit_price: string
  till_type: string
  error_text: string | null
  has_error27: boolean
  outcome: string
  reason: string | null
  transaction_id: string | null
  transaction_status: string | null
  fiscalization_reference: string | null
  state: BorRecoveryState
  released_at: string | null
  released_by: string | null
  fiscal_evidence_reference: string | null
  release_reason: string | null
  last_review_at: string | null
  last_review_by: string | null
  last_review_reason: string | null
}

export type UnindexedBorRow = {
  bor_seq_no: string
  source_hash: string
  collected_at: string
  processing_status: string
  processing_error: string | null
  process_attempts: number
}

export type BorRecoveryReviewData = {
  rows: BorReviewRow[]
  hasMore: boolean
  page: number
  counts: Record<BorRecoveryState, number>
  unindexedCount: number
  unindexedRows: UnindexedBorRow[]
  configurationReady: boolean
  automaticImportEnabled: boolean
}

export type BorManualReviewInput = {
  action?: 'inspect' | 'recover'
  borSeqNo?: string
  sourceHash?: string
  entryNo?: number
  detailNo?: number
  confirmAction?: string
  reviewReason?: string
  financialEvidenceVerified?: boolean
  historicalMappingVerified?: boolean
  error27Corroborated?: boolean
}

export type ValidatedBorManualReview = {
  action: 'inspect' | 'recover'
  borSeqNo: string
  sourceHash: string
  entryNo: number | null
  detailNo: number | null
  reviewReason: string
  error27Corroborated: boolean
}

// The browser supplies evidence keys and attestations only, never editable sale
// amounts, nozzle mapping, controller identifiers or station ownership.
export function validateBorManualReview(input: BorManualReviewInput): ValidatedBorManualReview {
  if (!input || !['inspect', 'recover'].includes(String(input.action))) {
    throw new Error('Select an inspect or recover action')
  }
  const action = input.action as 'inspect' | 'recover'
  const borSeqNo = typeof input.borSeqNo === 'string' ? input.borSeqNo : ''
  const sourceHash = typeof input.sourceHash === 'string' ? input.sourceHash : ''
  const reviewReason = typeof input.reviewReason === 'string' ? input.reviewReason.trim() : ''
  if (!/^\d{1,8}$/.test(borSeqNo) || !/^[0-9a-f]{64}$/i.test(sourceHash) ||
      !reviewReason || reviewReason.length > 1000) {
    throw new Error('A valid BOR source key and review reason are required')
  }
  if (action === 'recover') {
    if (input.confirmAction !== 'RECOVER_BOR_ON_HOLD' ||
        input.financialEvidenceVerified !== true || input.historicalMappingVerified !== true ||
        !Number.isInteger(input.entryNo) || Number(input.entryNo) < 1 || Number(input.entryNo) > 100 ||
        !Number.isInteger(input.detailNo) || Number(input.detailNo) < 1 || Number(input.detailNo) > 100) {
      throw new Error('Confirm the selected BOR detail, financial evidence and historical mapping')
    }
  } else if (input.confirmAction !== 'INSPECT_STORED_BOR') {
    throw new Error('Confirm inspection of the stored BOR record')
  }
  return {
    action, borSeqNo, sourceHash, reviewReason,
    entryNo: action === 'recover' ? Number(input.entryNo) : null,
    detailNo: action === 'recover' ? Number(input.detailNo) : null,
    error27Corroborated: input.error27Corroborated === true,
  }
}

export type BorIndexedOutcome = 'matched' | 'recovered' | 'review' | 'conflict' | 'mapping_required'
export const borDetailKey = (entry: number, detail: number) => entry + ':' + detail

export function selectManualBorDetails<T extends { entryNo: number; detailNo: number; errorText: string }>(
  sales: readonly T[],
  outcomes: ReadonlyMap<string, BorIndexedOutcome>,
  input: ValidatedBorManualReview,
): T[] {
  if (input.action === 'inspect') {
    return sales.filter(sale => !outcomes.has(borDetailKey(sale.entryNo,sale.detailNo)))
  }
  const selected = sales.filter(sale => sale.entryNo === input.entryNo && sale.detailNo === input.detailNo)
  if (selected.length !== 1 || !outcomes.has(borDetailKey(input.entryNo!,input.detailNo!))) {
    throw new Error('Selected BOR detail is not staged for review; inspect the stored record first')
  }
  if (selected[0].errorText.trim().toLowerCase() === 'fuelling data used error' && !input.error27Corroborated) {
    throw new Error('Error 27 requires independent dispenser/totalizer and financial corroboration')
  }
  return selected
}

export function resolveManualBorProcessingStatus(
  sales: readonly { entryNo: number; detailNo: number }[],
  outcomes: ReadonlyMap<string, BorIndexedOutcome>,
): 'failed' | 'pending' | 'buffered' | 'processed' {
  const states = sales.map(sale => outcomes.get(borDetailKey(sale.entryNo,sale.detailNo)))
  return states.includes('conflict') ? 'failed' :
    states.some(state => state == null) ? 'pending' :
    states.some(state => state === 'review' || state === 'mapping_required') ? 'buffered' : 'processed'
}
