import { defineMutationRoute } from '@/src/shared/http/defineRoute'
import { ok } from '@/src/platform/web/api/response'
import { releaseReviewedBorTransaction, type ReleaseReviewedBorTransactionInput } from '@/src/modules/transactions/application/commands/release-reviewed-bor-transaction'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export const POST = defineMutationRoute<ReleaseReviewedBorTransactionInput>({
  roles: ['administrator', 'manager'],
  handler: async (_req,{ user,body }) => ok(await releaseReviewedBorTransaction(body,user)),
})
