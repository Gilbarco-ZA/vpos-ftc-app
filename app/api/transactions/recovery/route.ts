import { defineGetRoute, defineMutationRoute } from '@/src/shared/http/defineRoute'
import { ok } from '@/src/platform/web/api/response'
import type { BorManualReviewInput } from '@/src/modules/forecourt/domain/borRecoveryReview'
import { reviewStoredBor } from '@/src/modules/forecourt/application/reviewStoredBor'
import { listBorRecoveryReview } from '@/src/modules/forecourt/infrastructure/repositories/borRecoveryReviewRepo'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export const GET = defineGetRoute({
  roles: ['administrator', 'manager'],
  handler: async (req, { user }) => {
    const params = new URL(req.url).searchParams
    const data = await listBorRecoveryReview(user.stationId, {
      state:params.get('state'),q:params.get('q'),page:params.get('page'),
    })
    return ok(data,{ headers:{ 'Cache-Control':'no-store' } })
  },
})

export const POST = defineMutationRoute<BorManualReviewInput>({
  roles: ['administrator', 'manager'],
  handler: async (_req,{ user,body }) => ok(await reviewStoredBor(body,user)),
})
