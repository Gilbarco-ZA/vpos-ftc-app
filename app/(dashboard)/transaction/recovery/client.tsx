'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import CsrfBootstrap from '@/components/security/CsrfBootstrap'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { BorRecoveryFilter, BorRecoveryReviewData, BorReviewRow, UnindexedBorRow } from '@/src/modules/forecourt/domain/borRecoveryReview'

const endpoint = '/api/transactions/recovery'
const filters: Array<{ value: BorRecoveryFilter; label: string }> = [
  { value: 'attention', label: 'Needs review' },
  { value: 'held', label: 'Recovered on hold' },
  { value: 'released', label: 'Released to fiscalization' },
  { value: 'matched', label: 'Already matched' },
  { value: 'all', label: 'All evidence' },
]
const stateLabel = (state: BorReviewRow['state']) =>
  filters.find(filter => filter.value === state)?.label ?? state
const isError27 = (row: BorReviewRow) =>
  row.has_error27 || String(row.error_text ?? '').trim().toLowerCase() === 'fuelling data used error'
const keyFor = (row: BorReviewRow) => [row.bor_seq_no,row.source_hash,row.entry_no,row.detail_no].join(':')
const display = (value: string | number | null | undefined) => value == null || value === '' ? '—' : String(value)

type ReviewSelection =
  | { mode: 'inspect'; row: UnindexedBorRow }
  | { mode: 'view' | 'recover' | 'release'; row: BorReviewRow }

const emptyChecks = {
  financial: false,
  mapping: false,
  error27: false,
  fiscal: false,
  customer: false,
}

async function readResponse<T>(res: Response): Promise<T> {
  const payload = await res.json().catch(() => null)
  if (!res.ok || !payload || payload.success !== true) {
    const error = payload?.error
    const message = typeof error === 'string' ? error :
      typeof error?.message === 'string' ? error.message :
      typeof payload?.message === 'string' ? payload.message :
      'Request failed (HTTP ' + res.status + '). Refresh and try again.'
    throw new Error(message)
  }
  return payload.data as T
}

function CheckField({ checked, onChange, children, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; children: string; disabled?: boolean
}) {
  return (
    <label className="flex items-start gap-3 rounded-lg border border-[var(--border-default)] p-3 text-sm">
      <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-[var(--neon-cyan)]"
        checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      <span>{children}</span>
    </label>
  )
}

function Facts({ row }: { row: BorReviewRow }) {
  const fields = [
    ['Controller finish time', row.finish_local], ['Fuelling point', row.fp_id],
    ['Transaction sequence', String(row.trans_seq_no).padStart(4,'0')], ['BOR XML sequence', row.xml_sequence],
    ['Amount (station currency)', row.amount], ['Volume (L)', row.volume], ['Unit price', row.unit_price],
    ['Service mode', row.service_mode], ['Grade / option', row.grade_id + ' / ' + row.grade_option],
    ['Till type', row.till_type], ['Controller system', row.system_number], ['Controller station', row.controller_station_id],
    ['Controller error', row.error_text], ['Reconciliation outcome', row.outcome], ['Reason', row.reason],
    ['Canonical UUID', row.transaction_id], ['Transaction status', row.transaction_status], ['Fiscal reference', row.fiscalization_reference],
    ['Transport BOR sequence', row.bor_seq_no], ['Entry / detail', row.entry_no + ' / ' + row.detail_no],
    ['Source hash', row.source_hash],
    ['Last manual review', row.last_review_at], ['Reviewed by (user ID)', row.last_review_by],
    ['Review reason', row.last_review_reason], ['Fiscal release time', row.released_at],
    ['Released by (user ID)', row.released_by], ['External fiscal evidence', row.fiscal_evidence_reference],
    ['Fiscal review reason', row.release_reason],
  ] as const
  return (
    <dl className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-default)] p-3 sm:grid-cols-2">
      {fields.map(([label,value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-[var(--text-muted)]">{label}</dt>
          <dd className="break-words text-sm">{display(value)}</dd>
        </div>
      ))}
    </dl>
  )
}

export default function TransactionRecoveryClient({ stationName,country }: { stationName: string; country: string }) {
  const [csrfToken,setCsrfToken] = useState('')
  const [data,setData] = useState<BorRecoveryReviewData | null>(null)
  const [query,setQuery] = useState('')
  const [appliedQuery,setAppliedQuery] = useState('')
  const [filter,setFilter] = useState<BorRecoveryFilter>('attention')
  const [page,setPage] = useState(1)
  const [refresh,setRefresh] = useState(0)
  const [loading,setLoading] = useState(true)
  const [loadError,setLoadError] = useState('')
  const [notice,setNotice] = useState<{ variant:'success'|'warn'|'info'; message:string } | null>(null)
  const [selection,setSelection] = useState<ReviewSelection | null>(null)
  const [reviewReason,setReviewReason] = useState('')
  const [fiscalReference,setFiscalReference] = useState('')
  const [checks,setChecks] = useState(emptyChecks)
  const [actionError,setActionError] = useState('')
  const [busy,setBusy] = useState(false)
  const actionInFlight = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      setLoading(true)
      setLoadError('')
      try {
        const params = new URLSearchParams({ state:filter,q:appliedQuery,page:String(page) })
        const res = await fetch(endpoint+'?'+params.toString(), {
          cache:'no-store',credentials:'same-origin',signal:controller.signal,
        })
        const next = await readResponse<BorRecoveryReviewData>(res)
        if (!controller.signal.aborted) setData(next)
      } catch (error) {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof Error ? error.message : 'Unable to load recovery evidence')
          setData(null)
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  },[filter,appliedQuery,page,refresh])

  const open = (next: ReviewSelection) => {
    setSelection(next)
    setReviewReason('')
    setFiscalReference('')
    setChecks({...emptyChecks})
    setActionError('')
  }
  const check = (name: keyof typeof emptyChecks,value:boolean) =>
    setChecks(previous => ({...previous,[name]:value}))
  const search = (event: FormEvent) => {
    event.preventDefault()
    setAppliedQuery(query.trim())
    setPage(1)
    setRefresh(value => value+1)
  }

  const requiresError27 = (selection?.mode === 'recover' || selection?.mode === 'release') && isError27(selection.row)
  const isRelease = selection?.mode === 'release'
  const isRecover = selection?.mode === 'recover'
  const valid = Boolean(selection && selection.mode !== 'view' && csrfToken && reviewReason.trim() &&
    (!(isRecover || isRelease) || (checks.financial && checks.mapping)) &&
    (!requiresError27 || checks.error27) &&
    (!isRelease || (checks.fiscal && checks.customer && fiscalReference.trim())))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!selection || !valid || actionInFlight.current || selection.mode === 'view') return
    actionInFlight.current = true
    setBusy(true)
    setActionError('')
    setNotice(null)
    try {
      const release = selection.mode === 'release'
      const payload = selection.mode === 'release' ? {
        transactionId: selection.row.transaction_id,
        confirmRelease:'RELEASE_BOR_TO_COUNTRY_FISCALIZATION',
        fiscalEvidenceReference:fiscalReference.trim(), reviewReason:reviewReason.trim(),
        noPriorFiscalizationVerified:checks.fiscal, financialEvidenceVerified:checks.financial,
        historicalMappingAndTaxVerified:checks.mapping, customerAndInventoryReviewed:checks.customer,
        error27Corroborated:checks.error27,
      } : {
        action:selection.mode, borSeqNo:selection.row.bor_seq_no, sourceHash:selection.row.source_hash,
        ...(selection.mode === 'recover' ? { entryNo:selection.row.entry_no,detailNo:selection.row.detail_no } : {}),
        confirmAction:selection.mode === 'recover' ? 'RECOVER_BOR_ON_HOLD' : 'INSPECT_STORED_BOR',
        reviewReason:reviewReason.trim(),financialEvidenceVerified:checks.financial,
        historicalMappingVerified:checks.mapping,error27Corroborated:checks.error27,
      }
      const res = await fetch(release ? endpoint+'/release' : endpoint,{
        method:'POST',credentials:'same-origin',
        headers:{'Content-Type':'application/json','x-csrf-token':csrfToken},
        body:JSON.stringify(payload),
      })
      const result = await readResponse<{
        alreadyReleased?:boolean;status?:string;
        results?:Array<{outcome:string;reason?:string;transactionId?:string}>
      }>(res)
      if (release) {
        setNotice({variant:'success',message:result.alreadyReleased ?
          'This sale was already released. Current status: '+display(result.status) :
          'Sale released to the normal country-specific fiscal workflow. Fiscal acceptance is not yet confirmed.'})
        setFilter('released')
      } else {
        const items = result.results ?? []
        const unresolved = items.filter(item => ['review','conflict','mapping_required'].includes(item.outcome))
        if (unresolved.length) {
          setNotice({variant:'warn',message:unresolved.map(item => item.reason || item.outcome).join('; ')})
          setFilter('attention')
        } else if (items.some(item => item.outcome === 'recovered')) {
          setNotice({variant:'success',message:'Recovered transaction is saved on hold. Complete fiscal evidence review before release.'})
          setFilter('held')
        } else {
          setNotice({variant:'info',message:items.length ?
            'Inspection complete. Existing transactions matched; no duplicate sale was created.' :
            'Record was already indexed. No additional sale was created.'})
          setFilter(selection.mode === 'inspect' ? 'all' : 'matched')
        }
      }
      setPage(1)
      setQuery('')
      setAppliedQuery('')
      setSelection(null)
      setRefresh(value => value+1)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Unable to complete the review')
    } finally {
      actionInFlight.current = false
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <CsrfBootstrap onToken={setCsrfToken} />
      <Card className="space-y-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><p className="font-semibold">{stationName}</p><p className="text-xs text-[var(--text-muted)]">Fiscal country: {country}</p></div>
          <Badge variant={data?.configurationReady ? 'success' : 'neutral'}>
            {data == null ? 'Checking configuration' : data.configurationReady ? 'Recovery configuration present' : 'Controller identity / mode configuration required'}
          </Badge>
        </div>
        <p className="text-sm text-[var(--text-muted)]">Recover only stored evidence. Reconstruction does not fiscalize or clear a controller record. Release is a separate reviewed action.</p>
        {data && <p className="text-xs text-[var(--text-muted)]">Automatic canonical import: {data.automaticImportEnabled ? 'enabled' : 'disabled'}. Manual recovery of one selected detail is available independently of automatic import.</p>}
      </Card>

      {data && !data.configurationReady && <Alert variant="warn" dismissible={false} title="Recovery configuration required">
        Ask an administrator to verify the configured controller system number, controller station ID and supervised/unsupervised service modes. Inspection remains available; reconstruction still requires valid configuration and unique nozzle mapping.
      </Alert>}
      {notice && <Alert variant={notice.variant} onDismiss={() => setNotice(null)}>{notice.message}</Alert>}
      {loadError && <Alert variant="error" title="Unable to load transaction recovery" dismissible={false}>{loadError}</Alert>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {filters.filter(item => item.value !== 'all').map(item => (
          <Card key={item.value} className="space-y-2 p-4">
            <p className="text-xs text-[var(--text-muted)]">{item.label}</p>
            <p className="text-2xl font-semibold tabular-nums">{data ? String(data.counts[item.value as keyof typeof data.counts]) : '—'}</p>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => {setFilter(item.value);setPage(1)}}>View evidence</Button>
          </Card>
        ))}
      </div>
      <p className="text-xs text-[var(--text-muted)]">Counts are BOR evidence details, not necessarily distinct sales. Repeated BOR evidence is reconciled against one physical transaction identity.</p>

      <form onSubmit={search} className="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-card)] p-4">
        <label className="min-w-[200px] flex-1 text-sm">
          Search evidence
          <Input value={query} maxLength={100} onChange={event => setQuery(event.target.value)} placeholder="BOR sequence, pump, finish date, transaction UUID or error" className="mt-1" />
        </label>
        <label className="min-w-[180px] text-sm">
          Status
          <Select value={filter} onChange={event => {setFilter(event.target.value as BorRecoveryFilter);setPage(1)}} className="mt-1">
            {filters.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </Select>
        </label>
        <Button type="submit" variant="primary" disabled={busy}>Search</Button>
        <Button type="button" disabled={loading || busy} onClick={() => setRefresh(value => value+1)}>Refresh</Button>
      </form>
      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">BOR fuel sale evidence</h3><span className="text-xs text-[var(--text-muted)]">{loading ? 'Loading…' : 'Page '+page}</span></div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader><TableRow>
              <TableHead>Finish (controller local)</TableHead><TableHead>FP / Seq</TableHead><TableHead>BOR</TableHead>
              <TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Volume (L)</TableHead>
              <TableHead>Status / error</TableHead><TableHead>Action</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {data?.rows.map(row => (
                <TableRow key={keyFor(row)}>
                  <TableCell className="whitespace-nowrap">{row.finish_local}</TableCell>
                  <TableCell>{row.fp_id} / {String(row.trans_seq_no).padStart(4,'0')}</TableCell>
                  <TableCell>{row.xml_sequence}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.amount}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.volume}</TableCell>
                  <TableCell className="min-w-[190px] space-y-1">
                    <Badge variant={row.state==='attention' ? 'warn' : row.state==='held' ? 'info' : 'neutral'}>{stateLabel(row.state)}</Badge>
                    {row.transaction_status && <p className="text-xs">{row.transaction_status}</p>}
                    {row.error_text && row.error_text.toLowerCase() !== 'no error' && <p className="text-xs text-[var(--text-muted)]">{row.error_text}</p>}
                  </TableCell>
                  <TableCell><div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="ghost" disabled={loading || busy} onClick={() => open({mode:'view',row})}>Details</Button>
                    {row.state==='attention' && <Button type="button" size="sm" disabled={loading || busy || !csrfToken} onClick={() => open({mode:'recover',row})}>Review / recover</Button>}
                    {row.state==='held' && row.transaction_id && <Button type="button" size="sm" variant="primary" disabled={loading || busy || !csrfToken} onClick={() => open({mode:'release',row})}>Review / release</Button>}
                  </div></TableCell>
                </TableRow>
              ))}
              {!loading && data?.rows.length===0 && <TableRow><TableCell colSpan={7} className="py-8 text-center text-[var(--text-muted)]">No BOR evidence matches these filters.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Button size="sm" disabled={page<=1 || loading || busy} onClick={() => setPage(value=>value-1)}>Previous</Button>
          <span className="text-xs text-[var(--text-muted)]">{data?.rows.length ?? 0} evidence rows on this page</span>
          <Button size="sm" disabled={!data?.hasMore || loading || busy} onClick={() => setPage(value=>value+1)}>Next</Button>
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">Stored BOR records awaiting indexing ({data?.unindexedCount ?? '—'})</h3>
        <p className="text-sm text-[var(--text-muted)]">Inspect a stored format-05 record that has no indexed sale evidence yet. This only stages evidence or matches existing sales. Showing up to 20 matching records; search by transport sequence or source hash to locate others.</p>
        {data?.unindexedRows.map(row => (
          <div key={row.bor_seq_no+':'+row.source_hash} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-default)] p-3">
            <div className="min-w-0 space-y-1 text-sm">
              <p className="font-medium">BOR {row.bor_seq_no} · {row.processing_status}</p>
              <p className="text-xs break-all text-[var(--text-muted)]">{row.source_hash}</p>
              <p className="text-xs text-[var(--text-muted)]">Collected: {row.collected_at} · Attempts: {row.process_attempts}</p>
              {row.processing_error && <p className="text-xs break-words">{row.processing_error}</p>}
            </div>
            <Button size="sm" disabled={loading || busy || !csrfToken} onClick={() => open({mode:'inspect',row})}>Inspect stored record</Button>
          </div>
        ))}
        {!loading && data?.unindexedRows.length===0 && <p className="text-sm text-[var(--text-muted)]">No unindexed records match this search.</p>}
      </Card>

      <Dialog open={selection!==null} onOpenChange={value => {if(!value && !actionInFlight.current)setSelection(null)}}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          {selection && <form className="space-y-4" onSubmit={submit}>
            <DialogHeader>
              <DialogTitle>{selection.mode==='inspect' ? 'Inspect stored BOR record' : selection.mode==='recover' ? 'Review and recover sale' : selection.mode==='release' ? 'Review and release to fiscalization' : 'BOR evidence details'}</DialogTitle>
              <DialogDescription>{selection.mode==='release' ?
                'This approval makes the sale eligible for the station’s normal fiscal workflow. Verify the external fiscal service before proceeding.' :
                selection.mode==='recover' ? 'Re-read the original BOR evidence and create at most one canonical sale on hold. No fiscal submission occurs.' :
                selection.mode==='inspect' ? 'Parse this stored XML and stage missing-sale evidence without creating transactions.' : 'Read-only evidence and current canonical status.'}</DialogDescription>
            </DialogHeader>
            {selection.mode==='inspect' ? <div className="space-y-2 text-sm">
              <p>BOR sequence: {selection.row.bor_seq_no}</p><p className="break-all">Source hash: {selection.row.source_hash}</p>
              <p>Processing status: {selection.row.processing_status}</p>
            </div> : <Facts row={selection.row} />}
            {selection.mode!=='view' && <>
              {actionError && <Alert variant="error" dismissible={false}>{actionError}</Alert>}
              {(isRecover || isRelease) && <>
                <CheckField checked={checks.financial} disabled={busy} onChange={value=>check('financial',value)}>
                  I verified the original sale amount and volume against available controller, dispenser and financial evidence.
                </CheckField>
                <CheckField checked={checks.mapping} disabled={busy} onChange={value=>check('mapping',value)}>
                  I verified the historical product, pump, nozzle, service mode and applicable tax mapping.
                </CheckField>
              </>}
              {requiresError27 && <CheckField checked={checks.error27} disabled={busy} onChange={value=>check('error27',value)}>
                Error 27: I corroborated final dispenser/totalizer readings and financial values independently of the cached fuelling data.
              </CheckField>}
              {isRelease && <>
                <Alert variant="warn" dismissible={false}>A missing local fiscal event does not prove the external service never issued an invoice. Do not release until prior submissions and receipts have been reconciled.</Alert>
                <CheckField checked={checks.fiscal} disabled={busy} onChange={value=>check('fiscal',value)}>
                  I checked the country fiscal service, including uncertain submissions, and verified that this sale has not already been fiscalized.
                </CheckField>
                <CheckField checked={checks.customer} disabled={busy} onChange={value=>check('customer',value)}>
                  I reviewed the original customer / tax identity, historical-sale rules and inventory implications.
                </CheckField>
                <label className="block text-sm">External fiscal reconciliation reference
                  <Input className="mt-1" value={fiscalReference} disabled={busy} required maxLength={500} onChange={event=>setFiscalReference(event.target.value)} placeholder="Case, receipt search or reconciliation reference" />
                </label>
              </>}
              <label className="block text-sm">Review reason and supporting evidence
                <Textarea className="mt-1" value={reviewReason} disabled={busy} required maxLength={1000} rows={3} onChange={event=>setReviewReason(event.target.value)} placeholder="Record what was checked and why the action is justified." />
              </label>
              {!csrfToken && <p className="text-xs text-[var(--text-muted)]">Waiting for the authenticated security token. Refresh if it remains unavailable.</p>}
            </>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={()=>setSelection(null)}>{selection.mode==='view' ? 'Close' : 'Cancel'}</Button>
              {selection.mode!=='view' && <Button type="submit" variant="primary" disabled={!valid || busy}>
                {busy ? 'Processing…' : selection.mode==='release' ? 'Approve fiscal release' : selection.mode==='recover' ? 'Recover on hold' : 'Inspect / stage evidence'}
              </Button>}
            </DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
    </div>
  )
}
