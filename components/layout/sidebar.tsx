'use client'

import type { UserRole } from '@/src/shared/types'
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { ChevronDown } from 'lucide-react'

import { getNavSections, isActiveRoute } from '@/components/layout/sidebar-navigation'

import CsrfBootstrap from '@/components/security/CsrfBootstrap'
import { CsrfHiddenInput } from '@/components/security/CsrfHiddenInput'
import { Button } from '@/components/ui/button'
import { RuntimeImage } from '@/components/ui/runtime-image'

export { getNavSections } from '@/components/layout/sidebar-navigation'

export type SidebarBranding = {
  stationDisplayName?: string | null
  logoPath?: string | null
}

export type SidebarProps = {
  role: UserRole
  stationCountry?: string | null
  tinCaptureOrder?: 'before_transaction' | 'after_transaction' | null
  branding?: SidebarBranding
}

type SidebarContentProps = SidebarProps & {
  collapsed: boolean
  showCollapseToggle?: boolean
  onToggleCollapsed?: () => void
  onNavigate?: () => void
  className?: string
}

export const SidebarContent = ({
  role,
  stationCountry,
  tinCaptureOrder,
  branding,
  collapsed,
  showCollapseToggle = true,
  onToggleCollapsed,
  onNavigate,
  className,
}: SidebarContentProps) => {
  const pathname = usePathname() ?? '/'
  const searchParams = useSearchParams()
  const sections = useMemo(
    () => getNavSections(role, stationCountry, tinCaptureOrder),
    [role, stationCountry, tinCaptureOrder],
  )
  const currentSearchParams = useMemo(
    () => new URLSearchParams(searchParams?.toString() || ''),
    [searchParams],
  )
  const [openSections, setOpenSections] = useState<Set<string>>(
    () => new Set(['Daily Operations']),
  )
  const [csrfToken, setCsrfToken] = useState('')
  const brandInitials = useMemo(() => {
    const source = String(branding?.stationDisplayName || 'VPOS FTC').trim()
    return (
      source
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() ?? '')
        .join('') || 'VF'
    )
  }, [branding?.stationDisplayName])

  return (
    <div className={className}>
      <div className="bg-[var(--surface-page)]/90 flex min-h-20 items-center border-b border-[var(--border-default)] px-4 shadow-[var(--shadow-glow-cyan)] backdrop-blur-xl">
        <div className="flex w-full items-start justify-between gap-3">
          <div className={collapsed ? 'sr-only' : 'animate-fade-in'}>
            <div className="flex items-center gap-3">
              <div className="relative flex h-11 w-11 items-center justify-center overflow-hidden rounded-xl border-2 border-[var(--neon-cyan)] bg-[var(--surface-muted)]">
                {branding?.logoPath ? (
                  <RuntimeImage
                    src={branding.logoPath}
                    alt={`${branding.stationDisplayName || 'Station'} logo`}
                    className="h-full w-full object-contain p-1.5"
                  />
                ) : (
                  <span className="text-xs font-semibold">{brandInitials}</span>
                )}
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
                  {branding?.stationDisplayName || 'VPOS FTC'}
                </div>
                <div className="text-sm font-semibold">Operations</div>
              </div>
            </div>
          </div>
          {showCollapseToggle ? (
            <button
              type="button"
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={onToggleCollapsed}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-default)]"
            >
              {collapsed ? '›' : '‹'}
            </button>
          ) : null}
        </div>
      </div>

      <nav className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-4">
        {sections.map((section, index) => {
          const key = section.label ?? `primary-${index}`
          const activeSection = section.items.some((item) =>
            isActiveRoute(pathname, currentSearchParams, item.href, item.exact, role),
          )
          const expanded =
            !section.label ||
            collapsed ||
            activeSection ||
            openSections.has(key)
          return (
            <div key={key} className="space-y-1">
              {section.label ? (
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((current) => {
                      const next = new Set(current)
                      if (next.has(key)) next.delete(key)
                      else next.add(key)
                      return next
                    })
                  }
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--text-muted)]"
                >
                  <span className={collapsed ? 'sr-only' : ''}>
                    {section.label}
                  </span>
                  {!collapsed ? (
                    <ChevronDown
                      className={`h-3.5 w-3.5 ${expanded ? '' : '-rotate-90'}`}
                    />
                  ) : null}
                </button>
              ) : null}
              {expanded ? (
                <div
                  className={
                    section.label && !collapsed
                      ? 'ml-2 space-y-0.5 border-l border-[var(--border-default)] pl-2'
                      : 'space-y-0.5'
                  }
                >
                  {section.items.map((item) => {
                    const active = isActiveRoute(
                      pathname,
                      currentSearchParams,
                      item.href,
                      item.exact,
                      role,
                    )
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={onNavigate}
                        className={`group relative flex items-center rounded-lg border px-3 py-2 text-[13px] font-medium ${active ? 'border-[var(--border-neon-cyan)] text-[var(--neon-cyan)]' : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'} ${collapsed ? 'justify-center px-2' : ''}`}
                        title={collapsed ? item.label : undefined}
                      >
                        <span className={collapsed ? 'sr-only' : ''}>
                          {item.label}
                        </span>
                        {collapsed ? (
                          <span aria-hidden>
                            {item.label.slice(0, 2).toUpperCase()}
                          </span>
                        ) : null}
                      </Link>
                    )
                  })}
                </div>
              ) : null}
            </div>
          )
        })}
      </nav>

      <div className="mt-auto border-t border-[var(--border-default)] px-3 py-4">
        <form method="post" action="/api/auth/logout">
          <CsrfBootstrap onToken={setCsrfToken} />
          <CsrfHiddenInput token={csrfToken} />
          <Button
            type="submit"
            variant="ghost"
            className="w-full justify-start"
            disabled={!csrfToken}
          >
            <span className={collapsed ? 'sr-only' : ''}>Sign out</span>
          </Button>
        </form>
      </div>
    </div>
  )
}

export const Sidebar = ({
  role,
  stationCountry,
  tinCaptureOrder,
  branding,
}: SidebarProps) => {
  const [collapsed, setCollapsed] = useState(false)
  return (
    <aside
      className={`sticky top-0 flex h-screen flex-col border-r border-[var(--border-default)] bg-[var(--surface-page)] transition-all ${collapsed ? 'w-[72px]' : 'w-64'}`}
    >
      <SidebarContent
        role={role}
        stationCountry={stationCountry}
        tinCaptureOrder={tinCaptureOrder}
        branding={branding}
        collapsed={collapsed}
        onToggleCollapsed={() => setCollapsed((prev) => !prev)}
        showCollapseToggle
        className="flex h-full flex-col"
      />
    </aside>
  )
}
