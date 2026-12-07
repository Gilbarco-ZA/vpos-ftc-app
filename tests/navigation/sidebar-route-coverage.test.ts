import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import { getNavSections, isActiveRoute } from '../../components/layout/sidebar-navigation'

const appDir = path.resolve('app')

const collectPageRoutes = async (
  directory: string,
  segments: string[] = [],
): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true })
  const routes: string[] = []

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nextSegments =
        entry.name.startsWith('(') && entry.name.endsWith(')')
          ? segments
          : [...segments, entry.name]
      routes.push(
        ...(await collectPageRoutes(
          path.join(directory, entry.name),
          nextSegments,
        )),
      )
      continue
    }

    if (entry.name !== 'page.tsx') continue
    if (segments.some((segment) => segment.startsWith('['))) continue
    routes.push(`/${segments.join('/')}` || '/')
  }

  return routes
}

test('administrator navigation covers canonical static dashboard pages', async () => {
  const routes = await collectPageRoutes(appDir)
  const linkedRoutes = new Set(
    ['KE', 'TZ', 'ZA'].flatMap((country) =>
      getNavSections('administrator', country, 'before_transaction')
        .flatMap((section) => section.items.map((item) => item.href)),
    ),
  )
  const nonDashboardRoutes = new Set([
    '/',
    '/login',
    '/logout',
    '/setup',
    '/startup',
    // Compatibility redirect to the existing receipt viewer, not a distinct page.
    '/manager/receipt',
  ])
  const missingRoutes = routes
    .filter((route) => !nonDashboardRoutes.has(route))
    .filter((route) => !linkedRoutes.has(route))
    .sort()

  assert.deepEqual(missingRoutes, [])
})

const rolePaths = (role: Parameters<typeof getNavSections>[0]) =>
  getNavSections(role, 'ZA', 'after_transaction').flatMap((section) =>
    section.items.map((item) => item.href),
  )

test('tenant, manager and field engineer see only their applicable pages', () => {
  assert.deepEqual(rolePaths('tenant'), [
    '/dashboard', '/pos', '/transactions', '/receipts', '/customers',
  ])
  assert.deepEqual(rolePaths('manager'), [
    '/dashboard', '/pos', '/transactions', '/receipts', '/reports',
    '/customers', '/stock', '/transaction/recovery', '/pumps', '/tanks', '/tank-levels',
    '/setup/forecourt', '/setup/forecourt/pricing', '/settings/pumps',
    '/settings/tanks', '/settings/tank-grades',
  ])
  assert.deepEqual(rolePaths('field_engineer'), [
    '/dashboard', '/receipts', '/reports', '/tanks', '/settings/tanks',
  ])
  assert.ok(rolePaths('administrator').includes('/admin/users'))
  assert.ok(rolePaths('administrator').includes('/transaction/fiscal-inbox'))
  assert.ok(rolePaths('administrator').includes('/transaction/recovery'))
})

test('canonical navigation is unique, role scoped and country/configuration aware', () => {
  for (const role of ['administrator', 'manager', 'tenant', 'field_engineer'] as const) {
    for (const country of ['KE', 'TZ', 'ZA', null]) {
      for (const order of ['before_transaction', 'after_transaction'] as const) {
        const sections = getNavSections(role, country, order)
        const hrefs = sections.flatMap((section) => section.items.map((item) => item.href))
        assert.equal(new Set(hrefs).size, hrefs.length)
        assert.ok(sections.every((section) => section.items.length > 0))
        assert.ok(hrefs.includes('/receipts'))
        assert.equal(hrefs.includes('/transactions'), role !== 'field_engineer')
        assert.equal(hrefs.includes('/transaction/recovery'), role === 'administrator' || role === 'manager')
        assert.equal(hrefs.some((href) => href.startsWith('/admin/')), role === 'administrator')
        assert.equal(hrefs.includes('/manager/receipt'), false)
        assert.ok(hrefs.every((href) => !href.includes('?')))
        assert.equal(hrefs.includes('/admin/kenya-fiscal'), role === 'administrator' && country === 'KE')
        assert.equal(hrefs.includes('/admin/tanzania-fiscal'), role === 'administrator' && country === 'TZ')
        assert.equal(hrefs.includes('/tanzania/daily-totals'), (role === 'administrator' || role === 'manager') && country === 'TZ')
        assert.equal(hrefs.includes('/tin-allocation'), role !== 'field_engineer' && order === 'before_transaction')
      }
    }
  }
})

test('only the canonical matching sidebar item is active', () => {
  const items = getNavSections('administrator').flatMap((section) => section.items)
  const active = (pathname: string, query = '') =>
    items.filter((item) => isActiveRoute(pathname, new URLSearchParams(query), item.href, item.exact, 'administrator')).map((item) => item.href)

  assert.deepEqual(active('/transaction/recovery'), ['/transaction/recovery'])
  assert.deepEqual(active('/transactions'), ['/transactions'])
  assert.deepEqual(active('/transactions', 'status=non-fiscalized'), ['/transactions'])
  assert.deepEqual(active('/transactions', 'status=fiscalized'), ['/transactions'])
  assert.deepEqual(active('/transactions', 'status=fiscalized&view=receipt'), ['/receipts'])
  assert.deepEqual(active('/receipts'), ['/receipts'])
  assert.deepEqual(active('/admin/products/categories'), ['/admin/products/categories'])
  assert.deepEqual(active('/admin/settings/pump-mode'), ['/admin/settings/pump-mode'])
  assert.deepEqual(active('/admin/config/printers'), ['/admin/config/printers'])
  assert.deepEqual(active('/setup/forecourt/pricing'), ['/setup/forecourt/pricing'])
  assert.deepEqual(active('/settings/pumps/1'), ['/settings/pumps'])
  assert.equal(isActiveRoute('/transactions', new URLSearchParams('status=fiscalized&view=receipt'), '/transactions', false, 'tenant'), true)
})
