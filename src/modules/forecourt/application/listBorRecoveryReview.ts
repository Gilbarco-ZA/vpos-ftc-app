import type { SessionUser } from '@/src/shared/types'
import { forbiddenError } from '@/src/platform/web/api/api-error'
import { listBorRecoveryReview as listStationBorRecoveryReview } from '@/src/modules/forecourt/infrastructure/repositories/borRecoveryReviewRepo'

export async function listBorRecoveryReview(user: SessionUser, options: {
  state?: string | null
  q?: string | null
  page?: string | null
}) {
  if (user.role !== 'administrator' && user.role !== 'manager') throw forbiddenError()
  return await listStationBorRecoveryReview(user.stationId,options)
}
