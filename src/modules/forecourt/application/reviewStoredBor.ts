import type { SessionUser } from '@/src/shared/types'
import { badRequestError, forbiddenError } from '@/src/platform/web/api/api-error'
import { validateBorManualReview, type BorManualReviewInput } from '@/src/modules/forecourt/domain/borRecoveryReview'
import { reviewStoredBorRecord } from '@/src/modules/forecourt/infrastructure/jpl/borRecovery'

export async function reviewStoredBor(input: BorManualReviewInput, user: SessionUser) {
  if (user.role !== 'administrator' && user.role !== 'manager') throw forbiddenError()
  let validated: ReturnType<typeof validateBorManualReview>
  try {
    validated = validateBorManualReview(input)
  } catch (error) {
    throw badRequestError(error instanceof Error ? error.message : 'Invalid BOR review')
  }
  return await reviewStoredBorRecord({ ...validated, stationId: user.stationId, actorId: user.id })
}
