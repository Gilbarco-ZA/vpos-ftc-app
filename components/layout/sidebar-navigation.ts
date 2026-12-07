import type { UserRole } from '@/src/shared/types'

import { isTanzaniaCountry } from '@/src/shared/config/country'

type NavItem = { label: string; href: string; exact?: boolean }
type NavSection = { label?: string; items: NavItem[] }
type NavEntry = NavItem & {
  roles: readonly UserRole[]
  country?: 'kenya' | 'tanzania'
  beforeTransaction?: boolean
}
type NavDefinition = { label?: string; items: NavEntry[] }

const ALL_ROLES = ['administrator', 'manager', 'tenant', 'field_engineer'] as const
const OPERATORS = ['administrator', 'manager', 'tenant'] as const
const MANAGEMENT = ['administrator', 'manager'] as const
const TECHNICAL = ['administrator', 'manager', 'field_engineer'] as const
const ADMIN = ['administrator'] as const

// Presentation policy only: page and API authorization remain authoritative.
// Field engineer transaction list views currently reject that role in their
// nested requireAuth guards. Keep the accessible Receipts page instead.
const NAVIGATION: NavDefinition[] = [
  { items: [{ label: 'Dashboard', href: '/dashboard', roles: ALL_ROLES }] },
  {
    label: 'Daily Operations',
    items: [
      { label: 'POS', href: '/pos', roles: OPERATORS },
      {
        label: 'TIN Allocation',
        href: '/tin-allocation',
        roles: OPERATORS,
        beforeTransaction: true,
      },
      { label: 'Transactions', href: '/transactions', roles: OPERATORS },
      { label: 'Receipts', href: '/receipts', roles: ALL_ROLES },
      { label: 'Reports', href: '/reports', roles: TECHNICAL },
      {
        label: 'Daily Totals',
        href: '/tanzania/daily-totals',
        roles: MANAGEMENT,
        country: 'tanzania',
      },
      { label: 'Customers', href: '/customers', roles: OPERATORS },
      { label: 'Product Stock', href: '/stock', roles: MANAGEMENT },
    ],
  },
  {
    label: 'Transaction Review',
    items: [
      { label: 'Fiscal Inbox', href: '/transaction/fiscal-inbox', roles: ADMIN },
      { label: 'Transaction Recovery', href: '/transaction/recovery', roles: MANAGEMENT },
    ],
  },
  {
    label: 'Forecourt Operations',
    items: [
      { label: 'Pumps', href: '/pumps', roles: MANAGEMENT },
      { label: 'Tanks', href: '/tanks', roles: TECHNICAL },
      { label: 'Tank Levels', href: '/tank-levels', roles: MANAGEMENT },
      { label: 'Forecourt Monitor', href: '/admin/forecourt', roles: ADMIN },
      { label: 'Device Status', href: '/admin/device-setup', roles: ADMIN },
      { label: 'Print Jobs', href: '/admin/print-jobs', roles: ADMIN },
      { label: 'Diagnostics', href: '/admin/diagnostics', roles: ADMIN },
    ],
  },
  {
    label: 'Fiscal Services',
    items: [
      {
        label: 'Kenya Fiscal',
        href: '/admin/kenya-fiscal',
        roles: ADMIN,
        country: 'kenya',
      },
      {
        label: 'Tanzania Fiscal',
        href: '/admin/tanzania-fiscal',
        roles: ADMIN,
        country: 'tanzania',
      },
      { label: 'Proxy Settings', href: '/admin/proxy-settings', roles: ADMIN },
    ],
  },
  {
    label: 'Administration',
    items: [
      { label: 'Users', href: '/admin/users', roles: ADMIN },
      { label: 'Runtime Control', href: '/admin/control', roles: ADMIN },
      { label: 'Maintenance', href: '/admin/maintenance', roles: ADMIN },
    ],
  },
  {
    label: 'Setup & Configuration',
    items: [
      { label: 'Setup Wizard', href: '/admin/setup', roles: ADMIN },
      {
        label: 'Forecourt Setup',
        href: '/setup/forecourt',
        roles: MANAGEMENT,
        exact: true,
      },
      {
        label: 'Forecourt Pricing',
        href: '/setup/forecourt/pricing',
        roles: MANAGEMENT,
      },
      { label: 'Products', href: '/admin/products', roles: ADMIN, exact: true },
      {
        label: 'Product Categories',
        href: '/admin/products/categories',
        roles: ADMIN,
      },
      { label: 'Pump Settings', href: '/settings/pumps', roles: MANAGEMENT },
      { label: 'Pump Mode', href: '/admin/settings/pump-mode', roles: ADMIN },
      { label: 'Tank Settings', href: '/settings/tanks', roles: TECHNICAL },
      { label: 'Tank Grades', href: '/settings/tank-grades', roles: MANAGEMENT },
      {
        label: 'Station Settings',
        href: '/admin/settings',
        roles: ADMIN,
        exact: true,
      },
      {
        label: 'Station Config',
        href: '/admin/config',
        roles: ADMIN,
        exact: true,
      },
      { label: 'Printers', href: '/admin/config/printers', roles: ADMIN },
      { label: 'Country Datasets', href: '/admin/datasets', roles: ADMIN },
      { label: 'Languages', href: '/admin/languages', roles: ADMIN },
      { label: 'Branding', href: '/admin/branding', roles: ADMIN },
    ],
  },
]

export const getNavSections = (
  role: UserRole,
  stationCountry?: string | null,
  tinCaptureOrder?: 'before_transaction' | 'after_transaction' | null,
): NavSection[] => {
  const isKenya = ['KE', 'KEN', 'KENYA'].includes(
    String(stationCountry ?? '').trim().toUpperCase(),
  )
  const isTanzania = isTanzaniaCountry(stationCountry)

  return NAVIGATION.map(({ label, items }) => ({
    label,
    items: items
      .filter(
        (item) =>
          item.roles.includes(role) &&
          (!item.country ||
            (item.country === 'kenya' ? isKenya : isTanzania)) &&
          (!item.beforeTransaction || tinCaptureOrder === 'before_transaction'),
      )
      .map(({ label, href, exact }) => ({ label, href, exact })),
  })).filter((section) => section.items.length > 0)
}

export const isActiveRoute = (
  pathname: string,
  currentSearchParams: URLSearchParams,
  href: string,
  exact = false,
  role?: UserRole,
) => {
  // Old receipt viewer links still resolve; highlight the canonical Receipts item.
  if (
    role !== 'tenant' &&
    pathname === '/transactions' &&
    currentSearchParams.get('status') === 'fiscalized' &&
    currentSearchParams.get('view') === 'receipt'
  ) {
    return href === '/receipts'
  }

  return exact || href === '/dashboard'
    ? pathname === href
    : pathname === href || pathname.startsWith(`${href}/`)
}
