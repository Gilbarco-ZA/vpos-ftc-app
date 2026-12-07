import { ok } from '@/src/platform/web/api/response'
import { defineGetRoute } from '@/src/shared/http/defineRoute'

import { getDomsConfigurationReconciliation } from '@/src/modules/forecourt/application/getDomsConfigurationReconciliation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Read-only, station-scoped projection for Forecourt Setup. Keep the complete
// reconciliation payload and all remediation endpoints administrator-only.
export const GET = defineGetRoute({
  roles: ['administrator', 'manager'],
  handler: async (_req, { user }) => {
    const result = await getDomsConfigurationReconciliation(user.stationId)
    return ok({
      severity: result.severity,
      generatedAt: result.generatedAt,
      summary: {
        configuredPumps: result.summary.configuredPumps,
        configuredNozzles: result.summary.configuredNozzles,
        configuredTanks: result.summary.configuredTanks,
        unresolvedBlockingIssueCount: result.summary.unresolvedBlockingIssueCount,
      },
      issues: result.issues.map(({ severity, code, message, entityId }) => ({
        severity,
        code,
        message,
        entityId,
      })),
    })
  },
})
