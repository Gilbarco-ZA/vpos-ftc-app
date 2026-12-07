import { requireAuth } from '@/src/shared/auth'

import ForecourtSetupClient from './client'

export const dynamic = 'force-dynamic'

const ForecourtSetupPage = async () => {
  const user = await requireAuth(['administrator', 'manager'])

  return (
    <div className="space-y-4">
      <ForecourtSetupClient canAdminister={user.role === 'administrator'} />
    </div>
  )
}

export default ForecourtSetupPage
