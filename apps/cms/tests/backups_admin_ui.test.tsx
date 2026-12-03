// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness'

const state = vi.hoisted(() => ({ user: null as any, payload: null as any, renders: 0 }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;${to}` })
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))
// Test stand-in for the M2B shell with the same role contract. JWT login is avoided (jose and jsdom realms).
vi.mock('@/lib/admin/renderAdminCustomView', () => ({
  renderAdminCustomView: async (opts: any) => {
    const { redirect } = await import('next/navigation')
    if (!state.user) redirect('/admin/login')
    const roles: string[] = state.user.roles ?? []
    if (!roles.some((r) => opts.allowedRoles.includes(r))) return <div data-admin-forbidden="403" />
    state.renders += 1
    return <div className="cms-admin-surface">{await opts.render({ payload: state.payload, user: state.user, roles, params: {}, searchParams: {} })}</div>
  },
}))

import BackupsAdminPage from '@/app/(payload)/admin/custom/backups/page'
import { BackupManagerClient, type BackupManagerInitialData } from '@/components/backups/BackupManagerClient'
import { configureBackupSchedule } from '@/lib/backups/scheduleStore'
import { createFullBackupArchive } from '@/lib/backups/zipExporter'

let h: PayloadHarness
const users: Record<string, any> = {}

beforeAll(async () => {
  h = await bootPayload('cms-m4-backup-ui-')
  state.payload = h.payload
  for (const role of ['superadmin', 'editor', 'member']) users[role] = await createUser(h.payload, [role])
}, 120_000)
afterAll(async () => h?.cleanup())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const sha = 'ab'.repeat(32)
const base = (): BackupManagerInitialData => ({
  stats: { lastBackupAt: '2026-12-02T10:00:00.000Z', archiveCount: 2, databaseSizeBytes: 2048, uploadsSizeBytes: 4096, driver: 'sqlite', storageTarget: 'local' },
  schedule: { frequency: 'daily', retention: { keepDaily: 7, keepWeekly: 4 }, storageDriverId: 'local', hasCredentials: false, credentialSource: 'none' },
  availableStorageDrivers: ['local', 's3'],
  archives: [
    { filename: 'cms_backup_20261202_100000.zip', sizeBytes: 1000, sha256: sha, createdAt: '2026-12-02T10:00:00.000Z', driver: 'sqlite', restoreVerified: true, remoteSynced: false },
    { filename: 'cms_backup_20261201_100000.zip', sizeBytes: 900, sha256: sha, createdAt: '2026-12-01T10:00:00.000Z', driver: 'sqlite', restoreVerified: false, remoteSynced: false },
  ],
  recentJobs: [],
})

function mockFetch(handlers: Record<string, (init: RequestInit, url: string) => { status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fn = vi.fn(async (url: any, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    const method = (init.method ?? 'GET').toUpperCase()
    const key = Object.keys(handlers).find((k) => {
      const [m, prefix] = k.split(' ')
      return m === method && String(url).startsWith(prefix!)
    })
    const res = key ? handlers[key]!(init, String(url)) : { status: 404, body: {} }
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } })
  })
  return { fn: fn as unknown as typeof fetch, calls }
}

async function pick(trigger: HTMLElement, label: string) {
  fireEvent.click(trigger)
  const option = await screen.findByRole('option', { name: label })
  fireEvent.pointerMove(option)
  fireEvent.mouseMove(option)
  fireEvent.click(option)
}

describe('/admin/custom/backups page', () => {
  it('rejects editor and member with 403 and zero renders, and redirects anonymous callers', async () => {
    for (const role of ['editor', 'member']) {
      state.user = users[role]
      const before = state.renders
      const { container } = render(await BackupsAdminPage())
      expect(container.querySelector('[data-admin-forbidden="403"]')).not.toBeNull()
      expect(state.renders).toBe(before)
      cleanup()
    }
    state.user = null
    await expect(BackupsAdminPage()).rejects.toThrow(/NEXT_REDIRECT:\/admin\/login/)
  })

  it('passes no secrets, ciphertext, DATABASE_URI or absolute paths to client props', async () => {
    process.env.DATABASE_URI = 'postgres://u:dbpass@db/x'
    await configureBackupSchedule(h.payload, { storageDriverId: 's3', s3: { region: 'auto', bucket: 'bkt', prefix: 'site/' }, credentials: { accessKeyId: 'AKIAPAGE', secretAccessKey: 'page-secret' } })
    await createFullBackupArchive()
    state.user = users.superadmin
    const el = (await BackupsAdminPage()) as React.ReactElement<{ children: React.ReactElement<{ initial: unknown }> }>
    const props = JSON.stringify(el.props.children.props.initial)
    for (const bad of ['AKIAPAGE', 'page-secret', 'dbpass', 'v1:', h.dir, 'archivePath', 'accessKeyId', 'secretAccessKey']) expect(props, bad).not.toContain(bad)
    const { container } = render(el)
    expect(container.querySelector('.cms-admin-surface [aria-label="Backups"]')).not.toBeNull()
    expect(screen.getByTestId('credential-indicator').textContent).toBe('Configured (Encrypted)')
    expect((screen.getByLabelText('Access key ID') as HTMLInputElement).value).toBe('')
    delete process.env.DATABASE_URI
  })
})

describe('BackupManagerClient', () => {
  it('shows the scope badge, status cards and archive rows with truncated digests', () => {
    render(<BackupManagerClient initial={base()} fetchImpl={mockFetch({}).fn} />)
    expect(screen.getByTestId('scope-badge').textContent).toBe('Database + Local Uploads — Themes, plugins, and server env are not included')
    const cards = screen.getByTestId('status-cards').textContent ?? ''
    for (const text of ['Last backup', 'Database size', 'Uploads size', 'Driver', 'Storage target']) expect(cards).toContain(text)
    const row = document.querySelector('[data-archive="cms_backup_20261202_100000.zip"]') as HTMLElement
    expect(within(row).getByTitle(sha).textContent).toBe(`${sha.slice(0, 12)}…`)
    expect(within(row).getByText('Verified')).toBeTruthy()
    expect(within(row).getByText('Download').getAttribute('href')).toBe('/api/admin/backups/archive?file=cms_backup_20261202_100000.zip')
  })

  it('generates a backup, polls with aria-live stages and refreshes on completion', async () => {
    vi.useFakeTimers()
    let polls = 0
    const { fn, calls } = mockFetch({
      'POST /api/admin/backups': () => ({ status: 202, body: { ok: true, jobId: 41, status: 'queued' } }),
      'GET /api/admin/backups?jobId=41': () => {
        polls += 1
        return { status: 200, body: { job: { id: 41, kind: 'backup', status: polls < 2 ? 'processing' : 'completed', stage: 'snapshot_and_zip' } } }
      },
      'GET /api/admin/backups': () => ({ status: 200, body: { ...base(), archives: [] } }),
    })
    render(<BackupManagerClient initial={base()} fetchImpl={fn} pollIntervalMs={100} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate Backup Now' }))
    })
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ action: 'create' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(110)
    })
    expect(screen.getByTestId('backup-status').textContent).toBe('Backup processing: snapshot and zip')
    expect(screen.getByTestId('backup-status').getAttribute('aria-live')).toBe('polite')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(110)
    })
    expect(screen.getByTestId('backup-status').textContent).toBe('Backup completed.')
    expect(calls.some((c) => c.url === '/api/admin/backups' && (c.init.method ?? 'GET') === 'GET')).toBe(true)
    const pollsAtStop = polls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(polls).toBe(pollsAtStop)
  })

  it('stops polling on HTTP errors and clears timers on unmount', async () => {
    vi.useFakeTimers()
    let polls = 0
    const { fn } = mockFetch({
      'POST /api/admin/backups': () => ({ status: 202, body: { ok: true, jobId: 7 } }),
      'GET /api/admin/backups?jobId=7': () => {
        polls += 1
        return polls === 1 ? { status: 200, body: { job: { id: 7, kind: 'backup', status: 'processing', stage: 'restore_verify' } } } : { status: 500, body: {} }
      },
    })
    const view = render(<BackupManagerClient initial={base()} fetchImpl={fn} pollIntervalMs={50} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate Backup Now' }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120)
    })
    expect(screen.getByTestId('backup-status').textContent).toMatch(/Polling stopped \(HTTP 500\)/)
    const after = polls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(polls).toBe(after)

    polls = 0
    view.unmount()
    render(<BackupManagerClient initial={base()} fetchImpl={fn} pollIntervalMs={50} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate Backup Now' }))
    })
    cleanup()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(polls).toBe(0)
  })

  it('enables Sync to Cloud only for a verified archive and a remote target', async () => {
    const { fn, calls } = mockFetch({ 'POST /api/admin/backups': () => ({ status: 202, body: { ok: true, jobId: 9 } }) })
    render(<BackupManagerClient initial={base()} fetchImpl={fn} pollIntervalMs={60_000} />)
    const syncBtn = screen.getByRole('button', { name: 'Sync to Cloud' }) as HTMLButtonElement
    expect(syncBtn.disabled).toBe(true)
    const select = screen.getByLabelText('Archive to sync') as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['', 'cms_backup_20261202_100000.zip'])
    fireEvent.change(select, { target: { value: 'cms_backup_20261202_100000.zip' } })
    expect(syncBtn.disabled).toBe(true)
    await pick(screen.getByTestId('storage-target'), 's3')
    expect(syncBtn.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(syncBtn)
    })
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toEqual({ action: 'sync', filename: 'cms_backup_20261202_100000.zip', storageDriverId: 's3' })
  })

  it('needs a confirmation dialog to delete and disables delete for unverified or in-use archives', async () => {
    const { fn, calls } = mockFetch({
      'DELETE /api/admin/backups/archive': () => ({ status: 200, body: { ok: true, deleted: 'cms_backup_20261202_100000.zip' } }),
      'GET /api/admin/backups': () => ({ status: 200, body: base() }),
    })
    const initial = base()
    initial.archives.push({ filename: 'in-use.zip', sizeBytes: 1, sha256: sha, createdAt: '2026-11-30T10:00:00.000Z', driver: 'sqlite', restoreVerified: true, remoteSynced: false })
    initial.recentJobs = [{ id: 1, kind: 'sync', status: 'queued', stage: 'verified', filename: 'in-use.zip' }]
    render(<BackupManagerClient initial={initial} fetchImpl={fn} />)
    expect((screen.getByRole('button', { name: 'Delete cms_backup_20261201_100000.zip' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Delete in-use.zip' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Delete cms_backup_20261202_100000.zip' }))
    const dialog = await screen.findByRole('dialog')
    expect(calls.some((c) => c.init.method === 'DELETE')).toBe(false)
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete archive' }))
    })
    expect(calls.find((c) => c.init.method === 'DELETE')!.url).toBe('/api/admin/backups/archive?file=cms_backup_20261202_100000.zip')
  })

  it('configures storage, schedule and retention with blank credential inputs that are never echoed', async () => {
    const { fn, calls } = mockFetch({
      'POST /api/admin/backups': () => ({ status: 200, body: { ok: true, schedule: { ...base().schedule, storageDriverId: 's3', hasCredentials: true, credentialSource: 'encrypted' } } }),
    })
    const initial = base()
    initial.schedule = { ...initial.schedule, storageDriverId: 's3', hasCredentials: true, credentialSource: 'env', target: { driverId: 's3', bucket: 'b', region: 'auto', prefix: 'p/', hasCredentials: true } }
    render(<BackupManagerClient initial={initial} fetchImpl={fn} />)
    expect(screen.getByTestId('credential-indicator').textContent).toBe('Configured (Env)')
    expect((screen.getByLabelText('Secret access key') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Schedule'), { target: { value: 'weekly' } })
    fireEvent.change(screen.getByLabelText('Keep daily'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Access key ID'), { target: { value: 'AKIANEW' } })
    fireEvent.change(screen.getByLabelText('Secret access key'), { target: { value: 'new-secret' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    })
    const sent = JSON.parse(String(calls.at(-1)!.init.body))
    expect(sent).toMatchObject({ action: 'configure', storageDriverId: 's3', frequency: 'weekly', retention: { keepDaily: 5, keepWeekly: 4 }, credentials: { accessKeyId: 'AKIANEW', secretAccessKey: 'new-secret' } })
    await waitFor(() => expect((screen.getByLabelText('Secret access key') as HTMLInputElement).value).toBe(''))
    expect(document.body.textContent).not.toContain('new-secret')
    await pick(screen.getByTestId('storage-target'), 'local')
    expect(screen.queryByTestId('s3-fields')).toBeNull()
    expect(screen.queryByLabelText('Access key ID')).toBeNull()
  })

  it('imports nothing from the frontend plane or Payload', () => {
    for (const file of ['src/components/backups/BackupManagerClient.tsx', 'src/app/(payload)/admin/custom/backups/page.tsx']) {
      const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')
      expect(src, file).not.toMatch(/@\/app\/\(frontend\)|globals\.css|@\/themes\//)
    }
    expect(fs.readFileSync(path.resolve(__dirname, '../src/components/backups/BackupManagerClient.tsx'), 'utf8')).not.toMatch(/@payloadcms\//)
  })
})
