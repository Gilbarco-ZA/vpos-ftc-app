import { NextResponse } from 'next/server'
import { defineMutationRoute } from '@/src/shared/http/defineRoute'
import { releaseReviewedBorTransaction, type ReleaseReviewedBorTransactionInput } from '@/src/modules/transactions/application/commands/release-reviewed-bor-transaction'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export const POST = defineMutationRoute<ReleaseReviewedBorTransactionInput>({
  roles: ['administrator'],
  handler: async (_req, { user, body }) => {
    const result = await releaseReviewedBorTransaction(body, user)
    return NextResponse.json({ success: true, data: result })
  },
})
