import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path) => readFileSync(path, 'utf8')

test('PSS verification compares grades with PSS-managed FTC products only', () => {
  const counts = read(
    'src/modules/setup/application/getSetupForecourtCounts.ts',
  )
  const verifier = read('components/setup/PssConfigurationVerification.tsx')

  assert.match(counts, /PSS_XML_KEYS\.ID_MAP/)
  assert.match(counts, /productDbIdByGradeId/)
  assert.match(counts, /pssProducts:/)
  assert.match(counts, /id::text = ANY\(\$2::text\[\]\)/)
  assert.match(counts, /product_class_code[\s\S]*FUEL/)

  assert.match(verifier, /pssManagedProductCount/)
  assert.match(verifier, /pss\.grades === pssManagedProductCount/)
  assert.match(verifier, /FTC PSS-managed/)
  assert.match(verifier, /POS-only products are excluded from this check/)
  assert.doesNotMatch(verifier, /pss\.grades === counts\.products/)
})

test('forecourt verification uses a station-scoped read-only management projection', () => {
  const verifier = read('components/setup/PssConfigurationVerification.tsx')
  const route = read('app/api/setup/forecourt/verification/route.ts')
  const adminRoute = read('app/api/admin/forecourt/reconciliation/route.ts')
  const page = read('app/(dashboard)/setup/forecourt/page.tsx')
  const client = read('app/(dashboard)/setup/forecourt/client.tsx')
  const setup = read('app/(dashboard)/admin/setup/page.tsx')

  assert.match(verifier, /fetch\('\/api\/setup\/forecourt\/verification'/)
  assert.doesNotMatch(verifier, /fetch\('\/api\/admin\/forecourt\/reconciliation'/)
  assert.match(route, /roles: \['administrator', 'manager'\]/)
  assert.match(route, /getDomsConfigurationReconciliation\(user\.stationId\)/)
  assert.match(route, /return ok\(\{/)
  assert.match(route, /unresolvedBlockingIssueCount: result\.summary\.unresolvedBlockingIssueCount/)
  assert.doesNotMatch(route, /export const (POST|PUT|PATCH|DELETE)|\.\.\.result|result\.(doms|ftc|remediation)/)
  assert.match(adminRoute, /roles: \['administrator'\]/)
  assert.match(page, /canAdminister=\{user\.role === 'administrator'\}/)
  assert.match(client, /<PssConfigurationVerification canAdminister=\{canAdminister\}/)
  assert.match(setup, /<PssConfigurationVerification compact canAdminister/)
  assert.match(verifier, /canAdminister \? \([\s\S]*?<Link href="\/admin\/setup"/)
  assert.match(verifier, /canAdminister \? \([\s\S]*?<Link href="\/admin\/forecourt"/)
  assert.match(verifier, /!loading &&\s*!error &&\s*pss &&\s*reconciliation &&/)
  assert.doesNotMatch(verifier, /new Error\(\s*\w+Body\?\.error/)
})
