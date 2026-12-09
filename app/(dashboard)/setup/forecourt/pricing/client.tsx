'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'

import { STATUS_VARIANT } from '@/src/shared/status/ui'
import {
  FUEL_PRICE_ENCODING,
  fuelPriceInputError,
  normalizeFuelGradeId,
  previewFuelPrice,
  type FuelPricingProduct,
} from '@/src/modules/forecourt/domain/fuelProductPricing'

import { PageHeader } from '@/components/layout/page-header'
import CsrfBootstrap from '@/components/security/CsrfBootstrap'
import PssConfigurationVerification from '@/components/setup/PssConfigurationVerification'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorDetails } from '@/components/ui/error-details'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'

type ProductItem = FuelPricingProduct

function formatProductPrice(product: ProductItem, decimals: number) {
  return `${product.currency} ${product.unitPrice.toFixed(decimals)}/L`
}

function describeProductSync(data: { productSync?: Array<{ status: string }>; productSyncDeferred?: boolean }) {
  if (data.productSyncDeferred) {
    return 'Catalogue synchronization deferred. Refresh and use Sync active prices after confirming the active bank.'
  }
  const results = data.productSync ?? []
  if (!results.length) return ''
  const count = (status: string) => results.filter((item) => item.status === status).length
  return `Catalogue: ${count('synced')} synced, ${count('unchanged')} unchanged, ${count('pending')} pending, ${count('failed')} cloud failed, ${count('local_failed')} local update failed. ${results.some((item) => !['synced', 'unchanged'].includes(item.status)) ? 'Use Sync active prices to retry without resending a price change.' : ''}`
}

type EntryRow = {
  id: string
  productId: string
  price: string
}

type PendingPriceSet = {
  fcPriceSetId: string
  activationAt: string
  source?: string
  confirmedOnDoms?: boolean
  status?: string
  lastEventType?: string | null
  lastEventAt?: string | null
  data?: any
}

type PriceSetResponseData = {
  pending?: PendingPriceSet[]
  status?: any
  current?: any
  currentError?: string
  warnings?: string[]
  capabilities?: {
    supportsPendingQueue?: boolean
    priceSetStatusSubCode?: string
    currentPriceSetSubCode?: string
    pendingPriceSetSubCode?: string
    changePriceSetSubCode?: string
  }
}


type FuelPricePollStatus = {
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  status: 'never' | 'success' | 'error'
  fetched: number
  applied: number
  skipped: number
  lastError: string | null
}

type ApplyMode = 'now' | 'scheduled'

function formatPollTimestamp(value?: string | null) {
  if (!value) return 'Never'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
}

function makeRow(): EntryRow {
  return {
    id: `${Date.now()}-${Math.random()}`,
    productId: '',
    price: '',
  }
}

function formatActivationAt(value?: string | null) {
  if (!value) return '—'
  const trimmed = String(value).trim()
  if (!/^\d{14}$/.test(trimmed)) return trimmed
  const iso = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}T${trimmed.slice(8, 10)}:${trimmed.slice(10, 12)}:${trimmed.slice(12, 14)}`
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return trimmed
  return date.toLocaleString()
}

function describePendingStatus(
  item: PendingPriceSet,
  supportsPendingQueue: boolean,
) {
  const status = String(item.status ?? '').trim()
  if (status === 'confirmed_on_doms' || item.confirmedOnDoms) {
    return {
      label: 'Pending on DOMS',
      detail: 'Confirmed by controller',
      variant: STATUS_VARIANT.INFO,
    }
  }
  if (status === 'verification_unavailable') {
    return {
      label: 'Awaiting activation',
      detail:
        'Controller accepted the update, but this controller does not expose the pending queue for verification.',
      variant: STATUS_VARIANT.WARN,
    }
  }
  if (supportsPendingQueue) {
    return {
      label: 'Pending (local)',
      detail: 'Submitted locally pending controller confirmation',
      variant: STATUS_VARIANT.WARN,
    }
  }
  return {
    label: 'Local record only',
    detail:
      'Recorded locally because this controller does not expose the pending queue',
    variant: STATUS_VARIANT.WARN,
  }
}

function getCurrentPriceBank(data?: PriceSetResponseData | null) {
  const currentData =
    data?.current?.data ?? data?.current?.payload?.data ?? null
  if (!currentData) return null
  return {
    fcPriceSetId: currentData.FcPriceSetId ?? currentData.fcPriceSetId ?? '—',
    fcPriceGroupIds: Array.isArray(currentData.FcPriceGroupId)
      ? currentData.FcPriceGroupId
      : Array.isArray(currentData.fcPriceGroupIds)
        ? currentData.fcPriceGroupIds
        : [],
    fcGradeIds: Array.isArray(currentData.FcGradeId)
      ? currentData.FcGradeId
      : Array.isArray(currentData.fcGradeIds)
        ? currentData.fcGradeIds
        : [],
    fcPriceGroups: Array.isArray(currentData.FcPriceGroups)
      ? currentData.FcPriceGroups
      : Array.isArray(currentData.fcPriceGroups)
        ? currentData.fcPriceGroups
        : [],
  }
}

export default function ForecourtPricingClient() {
  const [csrfToken, setCsrfToken] = useState('')
  const [products, setProducts] = useState<ProductItem[]>([])
  const [unitPriceDecimals, setUnitPriceDecimals] = useState(2)
  const [isReconciling, setIsReconciling] = useState(false)
  const [rows, setRows] = useState<EntryRow[]>([makeRow()])
  const [applyMode, setApplyMode] = useState<ApplyMode>('now')
  const [effectiveAt, setEffectiveAt] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isSavingFuelPricePolling, setIsSavingFuelPricePolling] =
    useState(false)
  const [fuelPricePolling, setFuelPricePolling] = useState({
    enabled: false,
  })
  const [fuelPricePollStatus, setFuelPricePollStatus] =
    useState<FuelPricePollStatus>({
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      status: 'never',
      fetched: 0,
      applied: 0,
      skipped: 0,
      lastError: null,
    })
  const [isCheckingFuelPrices, setIsCheckingFuelPrices] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [priceStateError, setPriceStateError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitMessage, setSubmitMessage] = useState<string | null>(null)
  const [priceState, setPriceState] = useState<PriceSetResponseData | null>(
    null,
  )

  const loadProducts = useCallback(async () => {
    const res = await fetch('/api/setup/forecourt/pricing/products', { cache: 'no-store' })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body?.ok === false || body?.success === false) {
      throw new Error(
        body?.error?.message ?? body?.message ?? 'Unable to load products',
      )
    }
    setProducts(Array.isArray(body?.data?.products) ? body.data.products : [])
    setUnitPriceDecimals(Number(body?.data?.unitPriceDecimals ?? 2))
  }, [])

  const loadFuelPricePolling = useCallback(async () => {
    const res = await fetch(
      '/api/setup/forecourt/pricing/fuel-price-polling',
      { cache: 'no-store' },
    )
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body?.ok === false || body?.success === false) {
      throw new Error(
        body?.error?.message ??
          body?.message ??
          'Unable to load fuel price polling settings',
      )
    }
    setFuelPricePolling({
      enabled: body?.data?.enabled === true,
    })
    if (body?.data?.lastPoll) {
      setFuelPricePollStatus(body.data.lastPoll as FuelPricePollStatus)
    }
  }, [])

  const refreshPriceState = useCallback(async () => {
    setIsRefreshing(true)
    setPriceStateError(null)
    try {
      const res = await fetch('/api/pos/doms/getGradePrices', {
        cache: 'no-store',
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body?.success === false) {
        throw new Error(
          body?.error?.message ??
            body?.message ??
            'Unable to load DOMS price state',
        )
      }
      setPriceState((body?.data ?? null) as PriceSetResponseData | null)
    } catch (err) {
      setPriceState(null)
      setPriceStateError(
        err instanceof Error ? err.message : 'Unable to load DOMS price state',
      )
    } finally {
      setIsRefreshing(false)
    }
  }, [])

  const loadInitial = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    try {
      await Promise.all([
        loadProducts(),
        refreshPriceState(),
        loadFuelPricePolling(),
      ])
    } catch (err) {
      setError(err)
    } finally {
      setIsLoading(false)
    }
  }, [loadFuelPricePolling, loadProducts, refreshPriceState])

  useEffect(() => {
    queueMicrotask(() => {
      loadInitial()
    })
  }, [loadInitial])

  const updateRow = useCallback((id: string, patch: Partial<EntryRow>) => {
    setRows((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    )
  }, [])

  const removeRow = useCallback((id: string) => {
    setRows((prev) =>
      prev.length === 1 ? prev : prev.filter((row) => row.id !== id),
    )
  }, [])

  const addRow = useCallback(() => {
    setRows((prev) => [...prev, makeRow()])
  }, [])

  const pending = useMemo(() => priceState?.pending ?? [], [priceState])
  const currentBank = useMemo(
    () => getCurrentPriceBank(priceState),
    [priceState],
  )
  const warnings = useMemo(() => priceState?.warnings ?? [], [priceState])
  const supportsPendingQueue =
    priceState?.capabilities?.supportsPendingQueue !== false
  const hasPendingEntries = pending.length > 0
  const canSubmit = useMemo(() => {
    if (applyMode === 'scheduled' && !effectiveAt) return false
    const selected = rows.filter((row) => row.productId || row.price.trim())
    if (!selected.length || new Set(selected.map((row) => row.productId)).size !== selected.length) return false
    return selected.every((row) => {
      if (!products.some((product) => product.id === row.productId && product.gradeId)) return false
      return fuelPriceInputError(row.price.trim(), unitPriceDecimals) === null
    })
  }, [applyMode, effectiveAt, rows, products, unitPriceDecimals])

  const saveFuelPricePolling = useCallback(async () => {
    setSubmitError(null)
    setSubmitMessage(null)
    setIsSavingFuelPricePolling(true)
    try {
      const res = await fetch(
        '/api/setup/forecourt/pricing/fuel-price-polling',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({
            data: { enabled: fuelPricePolling.enabled },
            csrf_token: csrfToken,
          }),
        },
      )
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body?.ok === false || body?.success === false) {
        throw new Error(
          body?.error?.message ??
            body?.message ??
            'Failed to save fuel price polling settings',
        )
      }

      setFuelPricePolling({
        enabled: body?.data?.enabled === true,
      })
      setSubmitMessage(
        body?.data?.enabled
          ? 'Automatic fuel price checks enabled. Pricing will run on the shared polling cadence even when ATG capture is disabled.'
          : 'Automatic fuel price checks disabled.',
      )
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : 'Failed to save fuel price polling settings',
      )
    } finally {
      setIsSavingFuelPricePolling(false)
    }
  }, [csrfToken, fuelPricePolling.enabled])

  const checkFuelPricesNow = useCallback(async () => {
    setSubmitError(null)
    setSubmitMessage(null)
    setIsCheckingFuelPrices(true)

    try {
      const res = await fetch(
        '/api/setup/forecourt/pricing/fuel-price-polling',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({ csrf_token: csrfToken }),
        },
      )
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body?.ok === false || body?.success === false) {
        await loadFuelPricePolling().catch(() => {})
        throw new Error(
          body?.error?.message ??
            body?.message ??
            'Fuel price check through vpos-proxy failed',
        )
      }

      const result = body?.data?.result ?? {}
      if (body?.data?.lastPoll) {
        setFuelPricePollStatus(body.data.lastPoll as FuelPricePollStatus)
      }
      setSubmitMessage(
        `Cloud fuel price check succeeded: fetched ${Number(result.fetched ?? 0)}, applied ${Number(result.applied ?? 0)}, skipped ${Number(result.skipped ?? 0)}.`,
      )
      await Promise.all([refreshPriceState(), loadProducts()])
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : 'Fuel price check through vpos-proxy failed',
      )
    } finally {
      setIsCheckingFuelPrices(false)
    }
  }, [csrfToken, loadFuelPricePolling, refreshPriceState, loadProducts])

  const reconcilePrices = useCallback(async () => {
    setSubmitError(null)
    setSubmitMessage(null)
    setIsReconciling(true)
    try {
      const res = await fetch('/api/setup/forecourt/pricing/products', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({ action: 'reconcile', csrf_token: csrfToken }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body?.success !== true) throw new Error(body?.error?.message ?? 'Unable to synchronize active prices')
      setSubmitMessage(describeProductSync(body.data) || 'No mapped Fuel products to synchronize.')
      await Promise.all([refreshPriceState(), loadProducts()])
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Unable to synchronize active prices')
    } finally {
      setIsReconciling(false)
    }
  }, [csrfToken, refreshPriceState, loadProducts])

  const handleSubmit = useCallback(async () => {
    setSubmitError(null)
    setSubmitMessage(null)

    const entries = rows
      .filter((row) => row.productId && row.price.trim())
      .map((row) => ({
        productId: row.productId,
        price: row.price.trim(),
      }))

    if (!entries.length) {
      setSubmitError('Provide at least one product price.')
      return
    }
    if (applyMode === 'scheduled' && !effectiveAt) {
      setSubmitError(
        'Select an effective date and time for the scheduled update.',
      )
      return
    }

    setIsSubmitting(true)
    try {
      const applyNow = applyMode === 'now'
      const res = await fetch('/api/setup/forecourt/pricing/products', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({
          priceEncoding: FUEL_PRICE_ENCODING,
          applyNow,
          ...(applyNow ? {} : { effectiveAt }),
          entries,
          csrf_token: csrfToken,
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body?.success === false) {
        throw new Error(
          body?.error?.message ??
            body?.message ??
            'Failed to update DOMS prices',
        )
      }

      const data = body?.data ?? {}
      const submitWarnings = Array.isArray(data?.warnings)
        ? data.warnings.filter(Boolean)
        : []
      let baseMessage: string

      if (data?.applyNow) {
        baseMessage = data?.verifiedOnController
          ? 'Price update is active on DOMS and the active price bank was verified.'
          : 'DOMS accepted the immediate price update, but the active price bank could not be verified yet.'
      } else if (data?.scheduled) {
        baseMessage = `Queued on DOMS for ${formatActivationAt(data.scheduled.activationAt)}`
      } else if (data?.controllerAccepted) {
        baseMessage = `DOMS accepted the scheduled update for ${formatActivationAt(data?.activationAt)}.`
      } else {
        baseMessage = 'Price update sent to DOMS.'
      }

      setSubmitMessage([baseMessage, describeProductSync(data), ...submitWarnings].filter(Boolean).join(' '))
      if (data?.controllerAccepted) setRows([makeRow()])
      // Refresh failure after a confirmed mutation is not a failed mutation.
      const refreshResults = await Promise.allSettled([refreshPriceState(), loadProducts()])
      if (refreshResults[1].status === 'rejected') {
        setSubmitMessage((previous) => `${previous ?? ''} Catalogue refresh unavailable. Reload the page; do not resend the price change.`)
      }
    } catch (err) {
      setSubmitError(
        `${err instanceof Error ? err.message : 'Unable to confirm DOMS prices'}. Refresh the active price bank before retrying.`,
      )
      await Promise.allSettled([refreshPriceState(), loadProducts()])
    } finally {
      setIsSubmitting(false)
    }
  }, [applyMode, effectiveAt, refreshPriceState, loadProducts, rows, csrfToken])

  return (
    <div className="space-y-4">
      <CsrfBootstrap onToken={setCsrfToken} />

      <PageHeader
        title="Forecourt Pricing"
        description="Apply DOMS price changes immediately or schedule a future activation. Price changes are submitted as a complete DOMS price bank."
        actions={
          <>
            <Button asChild variant="secondary">
              <Link href="/setup/forecourt">Back to forecourt setup</Link>
            </Button>
            <Button
              variant="secondary"
              onClick={loadInitial}
              disabled={isLoading || isRefreshing}
            >
              Refresh
            </Button>
          </>
        }
      />

      <PssConfigurationVerification compact />
      <Card>
        <CardHeader>
          <CardTitle>Automatic fuel price updates</CardTitle>
          <CardDescription>
            Check the cloud fuel-price-change endpoint on the shared forecourt
            polling cadence. This setting does not create a separate worker or
            interval and can run even when ATG capture is disabled.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-start gap-3 rounded-lg border border-border p-3">
            <Checkbox
              checked={fuelPricePolling.enabled}
              onChange={(event) =>
                setFuelPricePolling({
                  enabled: event.target.checked,
                })
              }
            />
            <span>
              <span className="block text-sm font-medium text-[var(--text-primary)]">
                Enable automatic fuel price checks
              </span>
              <span className="block text-xs text-[var(--text-muted)]">
                Disabled by default. When enabled, cloud price changes are
                checked using the configured ATG interval as the shared cadence,
                even if automatic ATG capture itself is disabled.
              </span>
            </span>
          </label>

          <div className="grid gap-3 md:grid-cols-4">
            <div className="rounded-card border border-border p-3">
              <div className="text-xs text-[var(--text-muted)]">
                Last poll attempt
              </div>
              <div className="mt-1 text-sm font-medium">
                {formatPollTimestamp(fuelPricePollStatus.lastAttemptAt)}
              </div>
            </div>
            <div className="rounded-card border border-border p-3">
              <div className="text-xs text-[var(--text-muted)]">
                Last successful poll
              </div>
              <div className="mt-1 text-sm font-medium">
                {formatPollTimestamp(fuelPricePollStatus.lastSuccessAt)}
              </div>
            </div>
            <div className="rounded-card border border-border p-3">
              <div className="text-xs text-[var(--text-muted)]">
                Last result
              </div>
              <div className="mt-1">
                <Badge
                  variant={
                    fuelPricePollStatus.status === 'success'
                      ? STATUS_VARIANT.SUCCESS
                      : fuelPricePollStatus.status === 'error'
                        ? STATUS_VARIANT.WARN
                        : STATUS_VARIANT.INFO
                  }
                >
                  {fuelPricePollStatus.status}
                </Badge>
              </div>
            </div>
            <div className="rounded-card border border-border p-3">
              <div className="text-xs text-[var(--text-muted)]">
                Last fetch
              </div>
              <div className="mt-1 text-sm font-medium">
                {fuelPricePollStatus.fetched} fetched ·{' '}
                {fuelPricePollStatus.applied} applied ·{' '}
                {fuelPricePollStatus.skipped} skipped
              </div>
            </div>
          </div>

          {fuelPricePollStatus.lastError ? (
            <div className="rounded-card border border-rose-300/40 bg-rose-500/10 p-3 text-sm text-rose-700 dark:text-rose-200">
              Last fuel price poll error: {fuelPricePollStatus.lastError}
            </div>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={checkFuelPricesNow}
              disabled={isCheckingFuelPrices || !csrfToken}
            >
              {isCheckingFuelPrices
                ? 'Checking cloud prices…'
                : 'Check cloud prices now'}
            </Button>
            <Button
              variant="primary"
              onClick={saveFuelPricePolling}
              disabled={isSavingFuelPricePolling || !csrfToken}
            >
              {isSavingFuelPricePolling ? 'Saving…' : 'Save pricing polling'}
            </Button>
          </div>
        </CardContent>
      </Card>
      {isLoading ? (
        <Card>
          <CardContent className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </CardContent>
        </Card>
      ) : error ? (
        <ErrorDetails
          title="Unable to load forecourt pricing"
          message="Check DOMS connectivity and product setup, then retry."
          error={error}
        />
      ) : (
        <>
          <Card>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    DOMS price bank status
                  </div>
                  <p className="text-xs text-[var(--text-muted)]">
                    Review the active price bank and pending activations on the
                    controller.
                  </p>
                </div>
                <Badge
                  variant={
                    hasPendingEntries
                      ? STATUS_VARIANT.INFO
                      : supportsPendingQueue
                        ? STATUS_VARIANT.SUCCESS
                        : STATUS_VARIANT.WARN
                  }
                >
                  {hasPendingEntries
                    ? `${pending.length} pending`
                    : supportsPendingQueue
                      ? '0 pending'
                      : 'queue unsupported'}
                </Badge>
              </div>

              <div className="grid gap-3 md:grid-cols-3">
                <div className="rounded-card border border-border bg-surface-card p-3">
                  <div className="text-xs text-[var(--text-muted)]">
                    Current price set
                  </div>
                  <div className="text-lg font-semibold">
                    {currentBank?.fcPriceSetId ?? '—'}
                  </div>
                </div>
                <div className="rounded-card border border-border bg-surface-card p-3">
                  <div className="text-xs text-[var(--text-muted)]">
                    Price groups
                  </div>
                  <div className="text-lg font-semibold">
                    {currentBank?.fcPriceGroupIds.length ?? 0}
                  </div>
                </div>
                <div className="rounded-card border border-border bg-surface-card p-3">
                  <div className="text-xs text-[var(--text-muted)]">
                    Grades in bank
                  </div>
                  <div className="text-lg font-semibold">
                    {currentBank?.fcGradeIds.length ?? 0}
                  </div>
                </div>
              </div>

              {priceStateError ? (
                <div className="rounded-card border border-rose-300/40 bg-rose-500/10 p-3 text-xs text-rose-100">
                  Unable to load DOMS price state from the active forecourt
                  connection: {priceStateError}
                </div>
              ) : priceState?.currentError ? (
                <div className="rounded-card border border-amber-300/40 bg-amber-500/10 p-3 text-xs text-amber-100">
                  Unable to load the current active price bank:{' '}
                  {priceState.currentError}
                </div>
              ) : null}

              {warnings.map((warning, index) => (
                <div
                  key={`${warning}-${index}`}
                  className="rounded-card border border-amber-300/40 bg-amber-500/10 p-3 text-xs text-amber-100"
                >
                  {warning}
                </div>
              ))}

              {hasPendingEntries ? (
                <div className="space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-[0.12em] text-[var(--text-muted)]">
                    Pending activations
                  </div>
                  {pending.map((item) => {
                    const pendingStatus = describePendingStatus(
                      item,
                      supportsPendingQueue,
                    )
                    return (
                      <div
                        key={`${item.fcPriceSetId}-${item.activationAt}`}
                        className="rounded-card border border-border bg-surface-card p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="text-sm font-semibold text-[var(--text-primary)]">
                              Price set {item.fcPriceSetId}
                            </div>
                            <div className="text-xs text-[var(--text-muted)]">
                              Activates {formatActivationAt(item.activationAt)}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {pendingStatus.detail}
                            </div>
                          </div>
                          <Badge variant={pendingStatus.variant}>
                            {pendingStatus.label}
                          </Badge>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : supportsPendingQueue ? (
                <EmptyState
                  title="No pending price activations"
                  description="The DOMS controller is not currently holding any queued price sets."
                />
              ) : (
                <EmptyState
                  title="Pending queue not available"
                  description="This controller exposes only the active price set status. Immediate price changes can still be applied and verified from the active price bank."
                />
              )}
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-4">
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  Update product prices
                </div>
                <p className="text-xs text-[var(--text-muted)]">
                  Only active products in the imported Fuel category are shown.
                  Enter a raw whole-number DOMS price without a decimal point.
                  The configured unit-price precision determines the displayed price per litre.
                  Current catalogue prices and controller price-group prices are shown separately.
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button
                  variant={applyMode === 'now' ? 'primary' : 'secondary'}
                  onClick={() => setApplyMode('now')}
                >
                  Apply now
                </Button>
                <Button
                  variant={applyMode === 'scheduled' ? 'primary' : 'secondary'}
                  onClick={() => setApplyMode('scheduled')}
                >
                  Schedule
                </Button>
              </div>

              {applyMode === 'scheduled' ? (
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-[var(--text-primary)]">
                      Effective date and time
                    </span>
                    <Input
                      type="datetime-local"
                      value={effectiveAt}
                      onChange={(e) => setEffectiveAt(e.target.value)}
                    />
                  </label>
                  <div className="rounded-card border border-border bg-surface-card p-3 text-xs text-[var(--text-muted)]">
                    DOMS expects activation timestamps in controller time. The
                    selected local clock time is preserved when converting to
                    FC_DATE_AND_TIME.
                  </div>
                </div>
              ) : (
                <div className="rounded-card border border-border bg-surface-card p-3 text-xs text-[var(--text-muted)]">
                  The update will be sent with PriceSetActivationDateAndTime =
                  00000000000000. DOMS may still apply configured device delays
                  to pumps or price poles after the price bank becomes active.
                </div>
              )}

              {products.length === 0 ? (
                <EmptyState title="No Fuel products" description="Import PSS config.xml to create the Fuel category and grade mappings." />
              ) : null}

              <div className="space-y-3">
                {rows.map((row, index) => (
                  <div
                    key={row.id}
                    className="grid gap-3 rounded-card border border-border bg-surface-card p-3 md:grid-cols-[minmax(0,1fr)_180px_auto]"
                  >
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-[var(--text-primary)]">
                        Product {index + 1}
                      </span>
                      <Select
                        value={row.productId}
                        onChange={(e) =>
                          updateRow(row.id, { productId: e.target.value, price: '' })
                        }
                      >
                        <option value="">Select product</option>
                        {products.map((product) => (
                          <option
                            key={product.id}
                            value={product.id}
                            disabled={!product.gradeId}
                          >
                            {product.productName} ({product.productCode}) — {formatProductPrice(product, unitPriceDecimals)}{!product.gradeId ? ' — not mapped' : ''}
                          </option>
                        ))}
                      </Select>
                      {(() => {
                        const product = products.find((item) => item.id === row.productId)
                        if (!product) return null
                        const gradeIndex = currentBank?.fcGradeIds.findIndex((id: unknown) => normalizeFuelGradeId(id) === product.gradeId) ?? -1
                        return (
                          <div className="text-xs text-[var(--text-muted)]">
                            Catalogue: {formatProductPrice(product, unitPriceDecimals)} · Sync: {product.lastSyncStatus ?? 'unknown'}
                            <div>
                              {gradeIndex >= 0 && currentBank
                                ? currentBank.fcPriceGroupIds.map((id: unknown, index: number) => {
                                    const value = String(currentBank.fcPriceGroups[index]?.[gradeIndex] ?? '')
                                    return `Group ${String(id)}: ${/^\d{1,6}$/.test(value) ? (Number(value) / 10 ** unitPriceDecimals).toFixed(unitPriceDecimals) : 'unavailable'}`
                                  }).join(' · ')
                                : 'Controller price unavailable'}
                            </div>
                          </div>
                        )
                      })()}
                    </label>

                    <label className="space-y-1">
                      <span className="text-xs font-medium text-[var(--text-primary)]">
                        Raw DOMS price (all groups)
                      </span>
                      <Input
                        inputMode="numeric"
                        placeholder="20000"
                        value={row.price}
                        onChange={(e) => updateRow(row.id, { price: e.target.value })}
                      />
                      {(() => {
                        const value = row.price.trim()
                        if (!value) {
                          return <span className="block text-xs text-[var(--text-muted)]">Raw integer, maximum 999999.</span>
                        }
                        const error = fuelPriceInputError(value, unitPriceDecimals)
                        if (error) return <span role="alert" className="block text-xs text-rose-500">{error}</span>
                        const currency = products.find((item) => item.id === row.productId)?.currency ?? ''
                        return (
                          <span className="block text-xs text-[var(--text-muted)]">
                            New price: {currency} {previewFuelPrice(value, unitPriceDecimals)}/L
                          </span>
                        )
                      })()}
                    </label>

                    <div className="flex items-end">
                      <Button
                        variant="secondary"
                        onClick={() => removeRow(row.id)}
                        disabled={rows.length === 1}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={addRow}>
                  Add product
                </Button>
                <Button
                  variant="primary"
                  onClick={handleSubmit}
                  disabled={!canSubmit || isSubmitting || isReconciling || !csrfToken || isRefreshing}
                >
                  {isSubmitting
                    ? applyMode === 'now'
                      ? 'Applying…'
                      : 'Scheduling…'
                    : applyMode === 'now'
                      ? 'Apply on DOMS'
                      : 'Schedule on DOMS'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={reconcilePrices}
                  disabled={isSubmitting || isReconciling || !csrfToken || isRefreshing || !products.some((product) => product.gradeId)}
                >
                  {isReconciling ? 'Synchronizing…' : 'Sync active prices'}
                </Button>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                Verified immediate updates save the local product price and attempt cloud sync.
                For scheduled activations or failed sync, use Sync active prices after activation.
                It reads DOMS without submitting another price change. Catalogue price uses group 01
                when present, otherwise the first group, matching PSS import.
              </p>

              {submitError ? (
                <div className="rounded-card border border-rose-300/40 bg-rose-500/10 p-3 text-sm text-rose-100">
                  {submitError}
                </div>
              ) : null}

              {submitMessage ? (
                <div className="rounded-card border border-emerald-300/40 bg-emerald-500/10 p-3 text-sm text-emerald-100">
                  {submitMessage}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
