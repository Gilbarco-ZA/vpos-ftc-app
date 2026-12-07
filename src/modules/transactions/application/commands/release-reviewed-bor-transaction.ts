import type { SessionUser } from '@/src/shared/types'
import { releaseReviewedBorTransactionRepo } from '@/src/modules/transactions/infrastructure/persistence/bor-fiscal-release.repository'

export type ReleaseReviewedBorTransactionInput = {
  transactionId?: string
  confirmRelease?: string
  fiscalEvidenceReference?: string
  reviewReason?: string
  noPriorFiscalizationVerified?: boolean
  financialEvidenceVerified?: boolean
  historicalMappingAndTaxVerified?: boolean
  customerAndInventoryReviewed?: boolean
}

export async function releaseReviewedBorTransaction(input: ReleaseReviewedBorTransactionInput, user: SessionUser) {
  if (input?.confirmRelease !== 'RELEASE_BOR_TO_COUNTRY_FISCALIZATION' ||
      input.noPriorFiscalizationVerified !== true || input.financialEvidenceVerified !== true ||
      input.historicalMappingAndTaxVerified !== true || input.customerAndInventoryReviewed !== true) {
    throw new Error('Explicit historical, customer, financial, mapping, inventory and fiscal evidence review is required')
  }
  const transactionId = String(input.transactionId ?? '').trim()
  const fiscalEvidenceReference = String(input.fiscalEvidenceReference ?? '').trim()
  const reviewReason = String(input.reviewReason ?? '').trim()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transactionId) ||
      !fiscalEvidenceReference || fiscalEvidenceReference.length > 500 ||
      !reviewReason || reviewReason.length > 1000) {
    throw new Error('A transaction UUID, external fiscal reconciliation reference and review reason are required')
  }
  return await releaseReviewedBorTransactionRepo({
    stationId: user.stationId, actorId: user.id, transactionId, fiscalEvidenceReference, reviewReason,
  })
}
