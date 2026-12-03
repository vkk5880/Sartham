'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** Admin-only backup manager. Talks to `/api/admin/backups` only and never shows or echoes secrets. */

export interface BackupArchiveRow {
  filename: string
  sizeBytes: number
  sha256: string
  createdAt: string
  driver: string
  restoreVerified: boolean
  remoteSynced: boolean
  recoveryScope?: string
}

export interface BackupJobRow {
  id: string | number
  kind: 'backup' | 'sync'
  status: string
  stage: string
  filename?: string
  error?: string
}

export interface BackupScheduleView {
  frequency: 'disabled' | 'hourly' | 'daily' | 'weekly'
  retention: { keepDaily: number; keepWeekly: number }
  storageDriverId: string
  target?: { driverId: string; bucket?: string; region?: string; prefix?: string; endpoint?: string; hasCredentials: boolean }
  hasCredentials: boolean
  credentialSource?: 'encrypted' | 'env' | 'none'
  nextDueAt?: string
}

export interface BackupStatsView {
  lastBackupAt: string | null
  archiveCount: number
  databaseSizeBytes: number | null
  uploadsSizeBytes: number
  driver: string
  storageTarget: string
}

export type BackupStatsSummary = BackupStatsView

export interface BackupManagerInitialData {
  stats: BackupStatsView
  schedule: BackupScheduleView
  availableStorageDrivers: string[]
  archives: BackupArchiveRow[]
  recentJobs: BackupJobRow[]
}

export interface BackupManagerClientProps {
  initial: BackupManagerInitialData
  apiUrl?: string
  archiveUrl?: string
  restoreUrl?: string
  pollIntervalMs?: number
  fetchImpl?: typeof fetch
}

const FREQUENCIES = ['disabled', 'hourly', 'daily', 'weekly'] as const
const ACTIVE = new Set(['queued', 'processing'])

function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return 'n/a'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(1)} ${units[i]}`
}

const formatDate = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'Never')

export function BackupManagerClient({ initial, apiUrl = '/api/admin/backups', archiveUrl = '/api/admin/backups/archive', restoreUrl = '/api/admin/backups/restore', pollIntervalMs = 2000, fetchImpl }: BackupManagerClientProps) {
  const doFetch = React.useMemo(() => fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)), [fetchImpl])
  const [data, setData] = React.useState(initial)
  const [announcement, setAnnouncement] = React.useState('')
  const [activeJobId, setActiveJobId] = React.useState<string | number | null>(null)
  const [selected, setSelected] = React.useState<string>('')
  const [confirmDelete, setConfirmDelete] = React.useState<string | null>(null)
  const [restoreTarget, setRestoreTarget] = React.useState<BackupArchiveRow | null>(null)
  const [restoreConfirm, setRestoreConfirm] = React.useState('')
  const [restoreSnapshot, setRestoreSnapshot] = React.useState(true)
  const [restoring, setRestoring] = React.useState(false)
  const [restoreError, setRestoreError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [driverId, setDriverId] = React.useState(initial.schedule.storageDriverId || 'local')
  const [frequency, setFrequency] = React.useState(initial.schedule.frequency)
  const [keepDaily, setKeepDaily] = React.useState(String(initial.schedule.retention.keepDaily))
  const [keepWeekly, setKeepWeekly] = React.useState(String(initial.schedule.retention.keepWeekly))
  const [s3, setS3] = React.useState({ bucket: initial.schedule.target?.bucket ?? '', region: initial.schedule.target?.region ?? '', prefix: initial.schedule.target?.prefix ?? '', endpoint: initial.schedule.target?.endpoint ?? '' })
  const [secret, setSecret] = React.useState({ accessKeyId: '', secretAccessKey: '', json: '' })
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = React.useRef(true)
  const ids = React.useId()

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const refresh = React.useCallback(async () => {
    const res = await doFetch(apiUrl, { credentials: 'same-origin' })
    if (!res.ok || !mounted.current) return
    const body = (await res.json()) as BackupManagerInitialData
    setData(body)
  }, [apiUrl, doFetch])

  const poll = React.useCallback(
    (jobId: string | number) => {
      const tick = async () => {
        timer.current = null
        if (!mounted.current) return
        let res: Response
        try {
          res = await doFetch(`${apiUrl}?jobId=${encodeURIComponent(String(jobId))}`, { credentials: 'same-origin' })
        } catch {
          setAnnouncement('Lost contact with the server. Polling stopped.')
          setActiveJobId(null)
          return
        }
        if (!mounted.current) return
        if (!res.ok) {
          setAnnouncement(`Polling stopped (HTTP ${res.status}).`)
          setActiveJobId(null)
          return
        }
        const { job } = (await res.json()) as { job: BackupJobRow }
        if (!mounted.current) return
        if (job.status === 'completed') {
          setAnnouncement('Backup completed.')
          setActiveJobId(null)
          await refresh()
          return
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          setAnnouncement(`Backup ${job.status}${job.error ? `: ${job.error}` : '.'}`)
          setActiveJobId(null)
          return
        }
        setAnnouncement(`Backup ${job.status}: ${job.stage.replace(/_/g, ' ')}`)
        timer.current = setTimeout(() => void tick(), pollIntervalMs)
      }
      timer.current = setTimeout(() => void tick(), pollIntervalMs)
    },
    [apiUrl, doFetch, pollIntervalMs, refresh],
  )

  const post = async (body: unknown): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> => {
    setBusy(true)
    try {
      const res = await doFetch(apiUrl, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (!res.ok) setAnnouncement(String(json.error ?? `Request failed (HTTP ${res.status}).`))
      return { ok: res.ok, status: res.status, json }
    } finally {
      setBusy(false)
    }
  }

  const generate = async () => {
    const res = await post({ action: 'create' })
    if (res.status === 202 && res.json.jobId !== undefined) {
      setActiveJobId(res.json.jobId as string | number)
      setAnnouncement('Backup queued.')
      poll(res.json.jobId as string | number)
    }
  }

  const sync = async () => {
    if (!selected) return
    const res = await post({ action: 'sync', filename: selected, storageDriverId: driverId })
    if (res.status === 202 && res.json.jobId !== undefined) {
      setActiveJobId(res.json.jobId as string | number)
      setAnnouncement('Sync queued.')
      poll(res.json.jobId as string | number)
    }
  }

  const remove = async (filename: string) => {
    setBusy(true)
    try {
      const res = await doFetch(`${archiveUrl}?file=${encodeURIComponent(filename)}`, { method: 'DELETE', credentials: 'same-origin' })
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
      setAnnouncement(res.ok ? `Deleted ${filename}.` : String(json.error ?? `Delete failed (HTTP ${res.status}).`))
      if (res.ok) await refresh()
    } finally {
      setBusy(false)
      setConfirmDelete(null)
    }
  }

  const closeRestore = () => {
    setRestoreTarget(null)
    setRestoreConfirm('')
    setRestoreSnapshot(true)
    setRestoreError('')
  }

  const openRestore = (archive: BackupArchiveRow) => {
    setRestoreConfirm('')
    setRestoreSnapshot(true)
    setRestoreError('')
    setRestoreTarget(archive)
  }

  const restore = async () => {
    if (!restoreTarget || restoreConfirm !== restoreTarget.filename || restoring) return
    const filename = restoreTarget.filename
    setRestoring(true)
    setRestoreError('')
    setAnnouncement(`Restoring ${filename}. Do not close this page.`)
    try {
      const res = await doFetch(restoreUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename, confirmFilename: restoreConfirm, createPreRestoreSnapshot: restoreSnapshot }),
      })
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        const message = `Restore failed (${String(json.error ?? `HTTP ${res.status}`)})${typeof json.message === 'string' ? `: ${json.message}` : '.'}`
        setRestoreError(message)
        setAnnouncement(message)
        return
      }
      const snapshot = typeof json.safetySnapshotPath === 'string' ? ` Safety snapshot: ${json.safetySnapshotPath}.` : ''
      setAnnouncement(`Restored ${filename}.${snapshot}`)
      closeRestore()
      try {
        await refresh()
      } catch {
        // The server may be re-opening its database. The next manual reload shows the restored state.
      }
    } catch {
      const message = 'Restore failed: lost contact with the server.'
      setRestoreError(message)
      setAnnouncement(message)
    } finally {
      setRestoring(false)
    }
  }

  const saveSettings = async () => {
    const body: Record<string, unknown> = {
      action: 'configure',
      storageDriverId: driverId,
      frequency,
      retention: { keepDaily: Number(keepDaily), keepWeekly: Number(keepWeekly) },
    }
    if (driverId === 's3') {
      body.s3 = Object.fromEntries(Object.entries(s3).filter(([, v]) => v.trim() !== ''))
      if (secret.accessKeyId.trim() || secret.secretAccessKey.trim()) body.credentials = { accessKeyId: secret.accessKeyId, secretAccessKey: secret.secretAccessKey }
    } else if (driverId !== 'local' && secret.json.trim()) {
      try {
        body.credentials = JSON.parse(secret.json) as Record<string, string>
      } catch {
        setAnnouncement('Driver credentials must be valid JSON.')
        return
      }
    }
    const res = await post(body)
    setSecret({ accessKeyId: '', secretAccessKey: '', json: '' })
    if (res.ok) {
      setData((d) => ({ ...d, schedule: res.json.schedule as BackupScheduleView }))
      setAnnouncement('Backup settings saved.')
    }
  }

  const inUse = new Set(data.recentJobs.filter((j) => ACTIVE.has(j.status) && j.filename).map((j) => j.filename as string))
  const verified = data.archives.filter((a) => a.restoreVerified)
  const credentialIndicator =
    data.schedule.storageDriverId === driverId && data.schedule.hasCredentials
      ? data.schedule.credentialSource === 'env'
        ? 'Configured (Env)'
        : 'Configured (Encrypted)'
      : 'Not configured'

  return (
    <section className="cms-admin-surface flex flex-col gap-6" aria-label="Backups">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Backups</h1>
        <Badge variant="secondary" data-testid="scope-badge">
          Database + Local Uploads — Themes, plugins, and server env are not included
        </Badge>
      </header>

      <div className="grid gap-3 sm:grid-cols-5" data-testid="status-cards">
        <Card className="p-3">
          <p className="text-xs text-muted-foreground">Last backup</p>
          <p>{formatDate(data.stats.lastBackupAt)}</p>
        </Card>
        <Card className="p-3">
          <p className="text-xs text-muted-foreground">Database size</p>
          <p>{formatBytes(data.stats.databaseSizeBytes)}</p>
        </Card>
        <Card className="p-3">
          <p className="text-xs text-muted-foreground">Uploads size</p>
          <p>{formatBytes(data.stats.uploadsSizeBytes)}</p>
        </Card>
        <Card className="p-3">
          <p className="text-xs text-muted-foreground">Driver</p>
          <p>{data.stats.driver}</p>
        </Card>
        <Card className="p-3">
          <p className="text-xs text-muted-foreground">Storage target</p>
          <p>{data.schedule.storageDriverId}</p>
        </Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={() => void generate()} disabled={busy || activeJobId !== null}>
          Generate Backup Now
        </Button>
        <select aria-label="Archive to sync" className="rounded-md border border-border bg-background px-2 py-1 text-sm" value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="">Select a verified archive</option>
          {verified.map((a) => (
            <option key={a.filename} value={a.filename}>
              {a.filename}
            </option>
          ))}
        </select>
        <Button type="button" variant="outline" onClick={() => void sync()} disabled={busy || !selected || driverId === 'local' || activeJobId !== null}>
          Sync to Cloud
        </Button>
      </div>
      <p aria-live="polite" role="status" data-testid="backup-status" className="text-sm">
        {announcement}
      </p>

      <table className="w-full text-sm">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Size</th>
            <th scope="col">SHA-256</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {data.archives.map((a) => {
            const deletable = a.restoreVerified && !inUse.has(a.filename)
            return (
              <tr key={a.filename} data-archive={a.filename}>
                <td>{formatDate(a.createdAt)}</td>
                <td>{formatBytes(a.sizeBytes)}</td>
                <td>
                  <code title={a.sha256}>{a.sha256.slice(0, 12)}…</code>
                </td>
                <td className="flex gap-1">
                  <Badge variant={a.restoreVerified ? 'default' : 'outline'}>{a.restoreVerified ? 'Verified' : 'Unverified'}</Badge>
                  <Badge variant={a.remoteSynced ? 'default' : 'outline'}>{a.remoteSynced ? 'Synced' : 'Local only'}</Badge>
                </td>
                <td className="flex gap-1">
                  <a href={`${archiveUrl}?file=${encodeURIComponent(a.filename)}`} download>
                    Download
                  </a>
                  <Button type="button" size="sm" variant="ghost" aria-label={`Restore ${a.filename}`} disabled={!a.restoreVerified || inUse.has(a.filename) || busy || restoring} onClick={() => openRestore(a)}>
                    Restore
                  </Button>
                  <Button type="button" size="sm" variant="ghost" aria-label={`Delete ${a.filename}`} disabled={!deletable || busy} onClick={() => setConfirmDelete(a.filename)}>
                    Delete
                  </Button>
                </td>
              </tr>
            )
          })}
          {data.archives.length === 0 ? (
            <tr>
              <td colSpan={5}>No archives yet.</td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <section aria-label="Backup settings" className="flex flex-col gap-3">
        <h2 className="font-medium">Settings</h2>
        <div className="flex flex-col gap-1">
          <span id={`${ids}-target`} className="text-sm">
            Storage Target
          </span>
          <Select items={data.availableStorageDrivers.map((d) => ({ value: d, label: d }))} value={driverId} onValueChange={(v) => v && setDriverId(v as string)}>
            <SelectTrigger aria-labelledby={`${ids}-target`} data-testid="storage-target" className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {data.availableStorageDrivers.map((d) => (
                <SelectItem key={d} value={d}>
                  {d}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <label className="flex flex-col gap-1 text-sm">
          Schedule
          <select aria-label="Schedule" className="w-56 rounded-md border border-border bg-background px-2 py-1" value={frequency} onChange={(e) => setFrequency(e.target.value as (typeof FREQUENCIES)[number])}>
            {FREQUENCIES.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <div className="flex gap-3">
          <label className="flex flex-col gap-1 text-sm">
            Keep daily
            <Input aria-label="Keep daily" type="number" min={1} max={365} value={keepDaily} onChange={(e) => setKeepDaily(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Keep weekly
            <Input aria-label="Keep weekly" type="number" min={0} max={104} value={keepWeekly} onChange={(e) => setKeepWeekly(e.target.value)} />
          </label>
        </div>
        {driverId === 's3' ? (
          <div className="grid gap-2 sm:grid-cols-2" data-testid="s3-fields">
            {(['bucket', 'region', 'prefix', 'endpoint'] as const).map((k) => (
              <label key={k} className="flex flex-col gap-1 text-sm">
                {k[0]!.toUpperCase() + k.slice(1)}
                <Input aria-label={`S3 ${k}`} value={s3[k]} onChange={(e) => setS3({ ...s3, [k]: e.target.value })} />
              </label>
            ))}
            <label className="flex flex-col gap-1 text-sm">
              Access key ID
              <Input aria-label="Access key ID" autoComplete="off" value={secret.accessKeyId} placeholder={credentialIndicator} onChange={(e) => setSecret({ ...secret, accessKeyId: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Secret access key
              <Input aria-label="Secret access key" type="password" autoComplete="new-password" value={secret.secretAccessKey} placeholder={credentialIndicator} onChange={(e) => setSecret({ ...secret, secretAccessKey: e.target.value })} />
            </label>
          </div>
        ) : null}
        {driverId !== 'local' && driverId !== 's3' ? (
          <label className="flex flex-col gap-1 text-sm">
            Driver credentials (JSON)
            <textarea aria-label="Driver credentials" className="rounded-md border border-border bg-background p-2" value={secret.json} placeholder={credentialIndicator} onChange={(e) => setSecret({ ...secret, json: e.target.value })} />
          </label>
        ) : null}
        {driverId !== 'local' ? (
          <p className="text-xs" data-testid="credential-indicator">
            {credentialIndicator}
          </p>
        ) : null}
        <div>
          <Button type="button" variant="outline" onClick={() => void saveSettings()} disabled={busy}>
            Save settings
          </Button>
        </div>
      </section>

      <Dialog open={restoreTarget !== null} onOpenChange={(o) => (!o && !restoring ? closeRestore() : undefined)}>
        <DialogContent className="cms-admin-surface">
          <DialogHeader>
            <DialogTitle>Restore archive?</DialogTitle>
            <DialogDescription>
              This replaces the live database and uploads with the contents of {restoreTarget?.filename}. Changes made after this backup are lost.
            </DialogDescription>
          </DialogHeader>
          <dl className="flex flex-col gap-1 text-sm" data-testid="restore-details">
            <div>
              <dt className="inline font-medium">Recovery scope: </dt>
              <dd className="inline">{restoreTarget?.recoveryScope ?? 'db_and_local_uploads'}</dd>
            </div>
            <div>
              <dt className="inline font-medium">Restore verified: </dt>
              <dd className="inline">{restoreTarget?.restoreVerified ? 'Verified' : 'Unverified'}</dd>
            </div>
          </dl>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={restoreSnapshot} disabled={restoring} onChange={(e) => setRestoreSnapshot(e.target.checked)} />
            Create a pre-restore safety snapshot
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Type {restoreTarget?.filename} to confirm
            <Input aria-label="Confirm archive filename" autoComplete="off" value={restoreConfirm} disabled={restoring} onChange={(e) => setRestoreConfirm(e.target.value)} />
          </label>
          <p role="alert" aria-live="assertive" data-testid="restore-error" className="text-sm">
            {restoreError}
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={restoring} onClick={closeRestore}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" disabled={restoring || !restoreTarget || restoreConfirm !== restoreTarget.filename} onClick={() => void restore()}>
              {restoring ? 'Restoring…' : 'Restore archive'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmDelete !== null} onOpenChange={(o) => (!o ? setConfirmDelete(null) : undefined)}>
        <DialogContent className="cms-admin-surface">
          <DialogHeader>
            <DialogTitle>Delete archive?</DialogTitle>
            <DialogDescription>{confirmDelete} will be removed from this server. Remote copies are not touched.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmDelete(null)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" onClick={() => confirmDelete && void remove(confirmDelete)}>
              Delete archive
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
