import { PageHeader } from '@/components/layout/page-header'
import { requireAuth } from '@/src/shared/auth'
import TransactionRecoveryClient from './client'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export default async function TransactionRecoveryPage() {
  const user = await requireAuth(['administrator', 'manager'])
  return (
    <div className="space-y-4">
      <PageHeader title="Transaction Recovery" eyebrow="Transaction Review"
        description="Find missing fuel sales in the stored DOMS Back Office Records, reconstruct them on hold and review them for normal country-specific fiscalization." />
      <TransactionRecoveryClient stationName={user.station.name} country={user.station.country} />
    </div>
  )
}
