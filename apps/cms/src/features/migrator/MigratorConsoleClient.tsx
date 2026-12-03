'use client'

import * as React from 'react'
import { MigratorProgressEventSchema, MigratorSourceConfigSchema } from '@sartham/sdk/features/migrator'
import type { MigratorJobCheckpoint, MigratorProgressEvent, MigratorSourceConfig } from '@sartham/sdk/features/migrator'
import { MigratorDropzone, type MigratorUploadResult } from '@/components/kibo/Dropzone'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

export interface MigratorCustomSchemaOption {
  slug: string
  label: string
}

export interface MigratorJobSummaryDto {
  id: string | number
  status: string
  attempts?: number
  error?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  checkpoint?: MigratorJobCheckpoint | null
}

export interface MigratorConsoleClientProps {
  schemas: MigratorCustomSchemaOption[]
  initialJobs: MigratorJobSummaryDto[]
  defaultMaxUploadBytes?: number
}

const JOBS_ENDPOINT = '/api/migrator/jobs'
const WP_TYPE_PATTERN = /^[a-z0-9_-]+$/
const MAX_WARNING_LINES = 20
const ACTIVE_STATUSES = new Set(['queued', 'processing'])
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])

type SourceKind = 'wxr' | 'rest'
type StreamState = 'idle' | 'connecting' | 'open' | 'ended' | 'error'

interface CptRow {
  key: number
  wpType: string
  slug: string
}

interface SourceOptions {
  rows: CptRow[]
  downloadMedia: boolean
  createRedirects: boolean
}

interface UploadedFile {
  stagingPath: string
  filename: string
  bytes: number
}

const INITIAL_OPTIONS: SourceOptions = { rows: [], downloadMedia: true, createRedirects: true }

const fieldClass =
  'h-9 w-full min-w-0 rounded-md border border-[var(--admin-input)] bg-[var(--admin-background)] px-3 text-sm text-[var(--admin-foreground)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--admin-ring)] disabled:opacity-50'
const mutedClass = 'text-sm text-[var(--admin-muted-foreground)]'

function badgeVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'failed') return 'destructive'
  if (status === 'completed') return 'default'
  if (status === 'cancelled') return 'outline'
  return 'secondary'
}

function counter(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** Reads a server `error` string. The result is rendered as plain text only. */
async function readErrorText(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown }
    if (typeof data.error === 'string' && data.error.trim()) return data.error.slice(0, 500)
  } catch {
    // keep the generic message
  }
  return `The request failed (${res.status}).`
}

async function sendJson(method: 'POST', body: unknown): Promise<Response> {
  return fetch(JOBS_ENDPOINT, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type BuildResult = { ok: true; config: MigratorSourceConfig } | { ok: false; error: string }

function buildConfig(kind: SourceKind, options: SourceOptions, source: { stagingPath?: string; siteUrl?: string }): BuildResult {
  const entries: Array<[string, string]> = []
  const seen = new Set<string>()
  for (const row of options.rows) {
    const wpType = row.wpType.trim()
    if (wpType === '' && row.slug === '') continue
    if (!WP_TYPE_PATTERN.test(wpType)) {
      return { ok: false, error: `"${wpType}" is not a valid WordPress post type. Use lowercase letters, digits, "_" and "-".` }
    }
    if (row.slug === '') return { ok: false, error: `Choose a schema for the "${wpType}" post type.` }
    if (seen.has(wpType)) return { ok: false, error: `The "${wpType}" post type is mapped more than once.` }
    seen.add(wpType)
    entries.push([wpType, row.slug])
  }

  const candidate: Record<string, unknown> = { sourceType: kind }
  if (kind === 'wxr') {
    if (!source.stagingPath) return { ok: false, error: 'Upload a WXR .xml or .zip file first.' }
    candidate.stagingFilePath = source.stagingPath
  } else {
    const siteUrl = (source.siteUrl ?? '').trim()
    if (siteUrl === '') return { ok: false, error: 'Enter the WordPress site URL.' }
    candidate.siteUrl = siteUrl
  }
  if (entries.length > 0) candidate.cptMappings = Object.fromEntries(entries)
  candidate.downloadMedia = options.downloadMedia
  candidate.createRedirects = options.createRedirects

  const parsed = MigratorSourceConfigSchema.safeParse(candidate)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'The import settings are invalid.' }
  return { ok: true, config: parsed.data }
}

function toJobDto(raw: unknown): MigratorJobSummaryDto | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if ((typeof r.id !== 'string' && typeof r.id !== 'number') || typeof r.status !== 'string') return null
  const checkpoint = r.checkpointJson ?? r.checkpoint
  return {
    id: r.id,
    status: r.status,
    attempts: typeof r.attempts === 'number' ? r.attempts : undefined,
    error: typeof r.error === 'string' ? r.error : null,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : null,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    checkpoint: checkpoint && typeof checkpoint === 'object' ? (checkpoint as MigratorJobCheckpoint) : null,
  }
}

function progressFromJob(job: MigratorJobSummaryDto): MigratorProgressEvent {
  const cp = job.checkpoint
  return {
    jobId: String(job.id),
    status: job.status as MigratorProgressEvent['status'],
    processedCount: counter(cp?.processedCount),
    skippedCount: counter(cp?.skippedCount),
    mediaCount: counter(cp?.mediaCount),
    redirectCount: counter(cp?.redirectCount),
    message: job.error ?? undefined,
    updatedAt: job.updatedAt ?? '',
  }
}

interface SourceOptionsFieldsProps {
  kind: SourceKind
  schemas: MigratorCustomSchemaOption[]
  value: SourceOptions
  onChange: (next: SourceOptions) => void
  disabled: boolean
  nextKey: () => number
}

function SourceOptionsFields({ kind, schemas, value, onChange, disabled, nextKey }: SourceOptionsFieldsProps) {
  const updateRow = (key: number, patch: Partial<CptRow>) =>
    onChange({ ...value, rows: value.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)) })

  return (
    <div className="grid gap-4" data-testid={`migrator-options-${kind}`}>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium text-[var(--admin-foreground)]">Custom post types (optional)</legend>
        <p className={mutedClass}>Map a WordPress post type to one of your published custom schemas. Unmapped types are skipped.</p>
        {value.rows.map((row, index) => (
          <div key={row.key} className="flex flex-wrap items-center gap-2" data-testid={`migrator-cpt-row-${kind}-${index}`}>
            <Input
              aria-label="WordPress post type"
              placeholder="job_listing"
              value={row.wpType}
              disabled={disabled}
              data-testid={`migrator-cpt-type-${kind}-${index}`}
              className="w-48"
              onChange={(event) => updateRow(row.key, { wpType: event.target.value })}
            />
            <select
              aria-label="Custom schema"
              className={cn(fieldClass, 'w-56')}
              value={row.slug}
              disabled={disabled}
              data-testid={`migrator-cpt-schema-${kind}-${index}`}
              onChange={(event) => updateRow(row.key, { slug: event.target.value })}
            >
              <option value="">Select a schema</option>
              {schemas.map((schema) => (
                <option key={schema.slug} value={schema.slug}>
                  {schema.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              data-testid={`migrator-cpt-remove-${kind}-${index}`}
              onClick={() => onChange({ ...value, rows: value.rows.filter((r) => r.key !== row.key) })}
            >
              Remove
            </Button>
          </div>
        ))}
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled}
            data-testid={`migrator-cpt-add-${kind}`}
            onClick={() => onChange({ ...value, rows: [...value.rows, { key: nextKey(), wpType: '', slug: '' }] })}
          >
            Add mapping
          </Button>
        </div>
      </fieldset>

      <div className="flex flex-wrap gap-6">
        <label className="flex items-center gap-2 text-sm text-[var(--admin-foreground)]">
          <Switch
            checked={value.downloadMedia}
            disabled={disabled}
            aria-label="Download media"
            data-testid={`migrator-download-media-${kind}`}
            onCheckedChange={(checked: boolean) => onChange({ ...value, downloadMedia: checked })}
          />
          Download media
        </label>
        <label className="flex items-center gap-2 text-sm text-[var(--admin-foreground)]">
          <Switch
            checked={value.createRedirects}
            disabled={disabled}
            aria-label="Create 301 redirects"
            data-testid={`migrator-create-redirects-${kind}`}
            onCheckedChange={(checked: boolean) => onChange({ ...value, createRedirects: checked })}
          />
          Create 301 redirects
        </label>
      </div>
    </div>
  )
}

export function MigratorConsoleClient({ schemas, initialJobs, defaultMaxUploadBytes }: MigratorConsoleClientProps) {
  const [jobs, setJobs] = React.useState<MigratorJobSummaryDto[]>(initialJobs)
  const [jobsError, setJobsError] = React.useState<string | null>(null)
  const [upload, setUpload] = React.useState<UploadedFile | null>(null)
  const [uploadError, setUploadError] = React.useState<string | null>(null)
  const [wxrOptions, setWxrOptions] = React.useState<SourceOptions>(INITIAL_OPTIONS)
  const [restOptions, setRestOptions] = React.useState<SourceOptions>(INITIAL_OPTIONS)
  const [siteUrl, setSiteUrl] = React.useState('')
  const [formError, setFormError] = React.useState<{ kind: SourceKind; message: string } | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [selectedJobId, setSelectedJobId] = React.useState<string | null>(null)
  const [streamKey, setStreamKey] = React.useState(0)
  const [streamEntry, setStreamEntry] = React.useState<{ key: string; state: StreamState } | null>(null)
  const [progress, setProgress] = React.useState<MigratorProgressEvent | null>(null)
  const [warnings, setWarnings] = React.useState<string[]>([])
  const currentStreamKey = selectedJobId ? `${selectedJobId}:${streamKey}` : null
  // Derived: a stream with no frame/open/error seen yet is 'connecting'; switching job or retrying resets it.
  const streamState: StreamState =
    currentStreamKey === null ? 'idle' : streamEntry && streamEntry.key === currentStreamKey ? streamEntry.state : 'connecting'

  const rowKey = React.useRef(0)
  const mounted = React.useRef(true)
  const busyRef = React.useRef(false)
  const nextKey = React.useCallback(() => (rowKey.current += 1), [])

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refreshJobs = React.useCallback(async () => {
    try {
      const res = await fetch(JOBS_ENDPOINT, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) {
        const message = await readErrorText(res)
        if (mounted.current) setJobsError(message)
        return
      }
      const data = (await res.json()) as { jobs?: unknown }
      const list = Array.isArray(data.jobs) ? data.jobs.map(toJobDto).filter((j): j is MigratorJobSummaryDto => j !== null) : []
      if (mounted.current) {
        setJobs(list)
        setJobsError(null)
      }
    } catch {
      if (mounted.current) setJobsError('Could not load the recent jobs.')
    }
  }, [])

  React.useEffect(() => {
    // Defer so no state is set synchronously inside the effect body.
    const timer = setTimeout(() => void refreshJobs(), 0)
    return () => clearTimeout(timer)
  }, [refreshJobs])

  // Live progress over SSE for the selected job.
  React.useEffect(() => {
    if (!selectedJobId) return undefined
    let closed = false
    const key = `${selectedJobId}:${streamKey}`
    const setStreamState = (next: StreamState) => setStreamEntry({ key, state: next })
    const source = new EventSource(`${JOBS_ENDPOINT}/${encodeURIComponent(selectedJobId)}/events`)

    const onOpen = () => {
      if (!closed) setStreamEntry((entry) => (entry && entry.key === key ? entry : { key, state: 'open' }))
    }
    const onProgress = (event: Event) => {
      if (closed) return
      let parsed: ReturnType<typeof MigratorProgressEventSchema.safeParse>
      try {
        parsed = MigratorProgressEventSchema.safeParse(JSON.parse(String((event as MessageEvent).data)))
      } catch {
        return
      }
      if (!parsed.success) return
      const frame = parsed.data
      setStreamState('open')
      setProgress(frame)
      const message = frame.message
      if (message) {
        setWarnings((current) => (current.includes(message) ? current : [...current, message].slice(-MAX_WARNING_LINES)))
      }
    }
    const onEnd = () => {
      if (closed) return
      closed = true
      source.close()
      setStreamState('ended')
      void refreshJobs()
    }
    const onError = () => {
      if (closed) return
      closed = true
      source.close()
      setStreamState('error')
    }

    source.addEventListener('open', onOpen)
    source.addEventListener('progress', onProgress)
    source.addEventListener('end', onEnd)
    source.addEventListener('error', onError)
    return () => {
      closed = true
      source.removeEventListener('open', onOpen)
      source.removeEventListener('progress', onProgress)
      source.removeEventListener('end', onEnd)
      source.removeEventListener('error', onError)
      source.close()
    }
  }, [selectedJobId, streamKey, refreshJobs])

  const attachJob = React.useCallback((jobId: string) => {
    setProgress(null)
    setWarnings([])
    setSelectedJobId(jobId)
    setStreamKey((key) => key + 1)
  }, [])

  const run = React.useCallback(async (task: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setActionError(null)
    setNotice(null)
    try {
      await task()
    } catch {
      if (mounted.current) setActionError('The request could not be sent. Check your connection and try again.')
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }, [])

  const start = (kind: SourceKind) => {
    setFormError(null)
    const options = kind === 'wxr' ? wxrOptions : restOptions
    const built = buildConfig(kind, options, { stagingPath: upload?.stagingPath, siteUrl })
    if (!built.ok) {
      setFormError({ kind, message: built.error })
      return
    }
    void run(async () => {
      const res = await sendJson('POST', { action: 'start', config: built.config, executeNow: true })
      if (!res.ok) {
        setActionError(await readErrorText(res))
        return
      }
      const data = (await res.json()) as { jobId?: unknown; status?: unknown }
      if ((typeof data.jobId !== 'string' && typeof data.jobId !== 'number') || String(data.jobId) === '') {
        setActionError('The server did not return a job id.')
        return
      }
      if (kind === 'wxr') setUpload(null)
      setNotice('Import started.')
      attachJob(String(data.jobId))
      await refreshJobs()
    })
  }

  const cancelJob = (jobId: string) =>
    void run(async () => {
      const res = await fetch(`${JOBS_ENDPOINT}?id=${encodeURIComponent(jobId)}`, { method: 'DELETE', credentials: 'same-origin' })
      if (!res.ok) {
        setActionError(await readErrorText(res))
        return
      }
      setNotice('Import cancelled.')
      await refreshJobs()
    })

  const resumeJob = (jobId: string) =>
    void run(async () => {
      const raw = jobs.find((job) => String(job.id) === jobId)?.id ?? jobId
      const res = await sendJson('POST', { action: 'resume', jobId: raw, executeNow: true })
      if (!res.ok) {
        setActionError(await readErrorText(res))
        return
      }
      setNotice('Import resumed.')
      attachJob(jobId)
      await refreshJobs()
    })

  const selectedJob = selectedJobId ? jobs.find((job) => String(job.id) === selectedJobId) : undefined
  const view: MigratorProgressEvent | null =
    progress && progress.jobId === selectedJobId ? progress : selectedJob ? progressFromJob(selectedJob) : null
  const status = view?.status ?? selectedJob?.status ?? null
  const canCancel = selectedJobId !== null && status !== null && ACTIVE_STATUSES.has(status)
  const canResume = selectedJobId !== null && status === 'failed'

  return (
    <div className="cms-admin-surface grid gap-6" data-testid="migrator-console" data-migrator-console>
      <Card className="border-[var(--admin-border)] bg-[var(--admin-card)] text-[var(--admin-card-foreground)]">
        <CardHeader>
          <CardTitle>Import from WordPress</CardTitle>
          <CardDescription>Upload a WXR export or pull from a live site. Imports run in the background and can be resumed.</CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="wxr">
            <TabsList>
              <TabsTrigger value="wxr" data-testid="migrator-tab-wxr">
                WXR XML / ZIP
              </TabsTrigger>
              <TabsTrigger value="rest" data-testid="migrator-tab-rest">
                Live WP REST API
              </TabsTrigger>
            </TabsList>

            <TabsContent value="wxr" className="grid gap-4 pt-4" data-testid="migrator-panel-wxr">
              <div data-testid="migrator-dropzone">
                <MigratorDropzone
                  disabled={busy}
                  maxBytes={defaultMaxUploadBytes}
                  onUploadComplete={(res: MigratorUploadResult) => {
                    setUploadError(null)
                    setFormError(null)
                    setUpload({ stagingPath: res.stagingPath, filename: res.filename, bytes: res.bytes })
                  }}
                  onError={(message: string) => setUploadError(message)}
                />
              </div>
              {uploadError ? (
                <p role="alert" className="text-sm text-[var(--admin-destructive)]" data-testid="migrator-upload-error">
                  {uploadError}
                </p>
              ) : null}
              {upload ? (
                <p className={mutedClass} data-testid="migrator-upload-summary">
                  Ready to import: {upload.filename} ({upload.bytes} bytes)
                </p>
              ) : null}
              <SourceOptionsFields kind="wxr" schemas={schemas} value={wxrOptions} onChange={setWxrOptions} disabled={busy} nextKey={nextKey} />
              {formError?.kind === 'wxr' ? (
                <p role="alert" className="text-sm text-[var(--admin-destructive)]" data-testid="migrator-form-error">
                  {formError.message}
                </p>
              ) : null}
              <div>
                <Button type="button" disabled={busy || !upload} data-testid="migrator-start-wxr" onClick={() => start('wxr')}>
                  Start import
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="rest" className="grid gap-4 pt-4" data-testid="migrator-panel-rest">
              <div className="grid gap-1">
                <label htmlFor="migrator-site-url" className="text-sm font-medium text-[var(--admin-foreground)]">
                  WordPress site URL
                </label>
                <Input
                  id="migrator-site-url"
                  type="url"
                  inputMode="url"
                  placeholder="https://example.com"
                  value={siteUrl}
                  disabled={busy}
                  data-testid="migrator-site-url"
                  onChange={(event) => setSiteUrl(event.target.value)}
                />
                <p className={mutedClass}>Posts and pages are read from the public /wp-json/wp/v2 endpoints.</p>
              </div>
              <SourceOptionsFields kind="rest" schemas={schemas} value={restOptions} onChange={setRestOptions} disabled={busy} nextKey={nextKey} />
              {formError?.kind === 'rest' ? (
                <p role="alert" className="text-sm text-[var(--admin-destructive)]" data-testid="migrator-form-error">
                  {formError.message}
                </p>
              ) : null}
              <div>
                <Button type="button" disabled={busy} data-testid="migrator-start-rest" onClick={() => start('rest')}>
                  Start import
                </Button>
              </div>
            </TabsContent>
          </Tabs>
          {actionError ? (
            <p role="alert" className="mt-4 text-sm text-[var(--admin-destructive)]" data-testid="migrator-action-error">
              {actionError}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className={cn('mt-4', mutedClass)} data-testid="migrator-notice">
              {notice}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card className="border-[var(--admin-border)] bg-[var(--admin-card)] text-[var(--admin-card-foreground)]">
        <CardHeader>
          <CardTitle>Progress</CardTitle>
          <CardDescription>{selectedJobId ? `Job ${selectedJobId}` : 'Start an import or select a job below.'}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {selectedJobId ? (
            <div aria-live="polite" className="grid gap-3" data-testid="migrator-progress" data-job-id={selectedJobId}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={badgeVariant(status ?? 'queued')} data-testid="migrator-status">
                  {status ?? 'queued'}
                </Badge>
                <span className={mutedClass} data-testid="migrator-stream-state" data-state={streamState}>
                  {streamState === 'connecting' ? 'Connecting…' : streamState === 'open' ? 'Live' : streamState === 'ended' ? 'Finished' : streamState === 'error' ? 'Connection lost. Retry to resume live updates.' : ''}
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {(
                  [
                    ['processed', 'Processed', view?.processedCount ?? 0],
                    ['skipped', 'Skipped', view?.skippedCount ?? 0],
                    ['media', 'Media', view?.mediaCount ?? 0],
                    ['redirects', '301 redirects', view?.redirectCount ?? 0],
                  ] as const
                ).map(([id, label, count]) => (
                  <div key={id} className="rounded-md border border-[var(--admin-border)] p-3">
                    <dt className={mutedClass}>{label}</dt>
                    <dd className="text-xl font-semibold text-[var(--admin-foreground)]" data-testid={`migrator-count-${id}`}>
                      {count}
                    </dd>
                  </div>
                ))}
              </dl>
              {view?.message ? (
                <p className="text-sm text-[var(--admin-foreground)]" data-testid="migrator-progress-message">
                  {view.message}
                </p>
              ) : null}
              {warnings.length > 0 ? (
                <ul className="list-disc pl-5 text-sm text-[var(--admin-muted-foreground)]" data-testid="migrator-warnings">
                  {warnings.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {canCancel ? (
                  <Button type="button" variant="destructive" size="sm" disabled={busy} data-testid="migrator-cancel" onClick={() => cancelJob(selectedJobId)}>
                    Cancel import
                  </Button>
                ) : null}
                {canResume ? (
                  <Button type="button" size="sm" disabled={busy} data-testid="migrator-resume" onClick={() => resumeJob(selectedJobId)}>
                    Resume import
                  </Button>
                ) : null}
                {streamState === 'error' && !TERMINAL_STATUSES.has(status ?? '') ? (
                  <Button type="button" variant="outline" size="sm" data-testid="migrator-reconnect" onClick={() => setStreamKey((key) => key + 1)}>
                    Retry live updates
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="border-[var(--admin-border)] bg-[var(--admin-card)] text-[var(--admin-card-foreground)]">
        <CardHeader>
          <CardTitle>Recent jobs</CardTitle>
          <CardDescription>Select a job to watch its progress.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div>
            <Button type="button" variant="outline" size="sm" data-testid="migrator-jobs-refresh" onClick={() => void refreshJobs()}>
              Refresh
            </Button>
          </div>
          {jobsError ? (
            <p role="alert" className="text-sm text-[var(--admin-destructive)]" data-testid="migrator-jobs-error">
              {jobsError}
            </p>
          ) : null}
          {jobs.length === 0 ? (
            <p className={mutedClass} data-testid="migrator-jobs-empty">
              No import jobs yet.
            </p>
          ) : (
            <ul className="grid gap-2" data-testid="migrator-jobs-list">
              {jobs.map((job) => {
                const id = String(job.id)
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className={cn(
                        'flex w-full items-center justify-between gap-3 rounded-md border border-[var(--admin-border)] px-3 py-2 text-left text-sm text-[var(--admin-foreground)] hover:bg-[var(--admin-muted)]',
                        id === selectedJobId && 'ring-2 ring-[var(--admin-ring)]',
                      )}
                      aria-pressed={id === selectedJobId}
                      data-testid={`migrator-job-${id}`}
                      onClick={() => attachJob(id)}
                    >
                      <span>
                        Job {id}
                        {job.createdAt ? <span className={mutedClass}> · {job.createdAt}</span> : null}
                      </span>
                      <Badge variant={badgeVariant(job.status)}>{job.status}</Badge>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
