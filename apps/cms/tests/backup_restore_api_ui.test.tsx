// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness'

const state = vi.hoisted(() => ({ user: null as any, payload: null as any }))

// Test stand-in for session resolution only (JWT login is avoided: jose and jsdom realms). The role contract is the real one.
vi.mock('@/lib/admin/requireAdminRole', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin/requireAdminRole')>()
  return {
    ...actual,
    requireAdminRole: async (allowed: readonly string[]) => {
      if (!state.user) throw new actual.AdminAuthError(401, 'Authentication required.')
      const roles = actual.normalizeUserRoles(state.user)
      if (!roles.some((r) => allowed.includes(r))) throw new actual.AdminAuthError(403, 'Forbidden.')
      return { payload: state.payload, user: state.user, roles }
    },
  }
})
// The real engine runs by default. The spy only lets a test hold or fail one call.
vi.mock('@/lib/backups/liveRestorer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backups/liveRestorer')>()
  return { ...actual, executeLiveBackupRestore: vi.fn(actual.executeLiveBackupRestore) }
})

import { POST, dynamic, resetAdminBackupRestoreRateLimits } from '@/app/(payload)/api/admin/backups/restore/route'
import { BackupManagerClient, type BackupManagerInitialData } from '@/components/backups/BackupManagerClient'
import { LiveRestoreError, executeLiveBackupRestore } from '@/lib/backups/liveRestorer'
import { enqueueBackupSyncJob } from '@/lib/backups/scheduler'
import { registerBackupStorageDriver } from '@/lib/backups/storageRegistry'
import { createFullBackupArchive, updateTrustedBackupArchive } from '@/lib/backups/zipExporter'
import { clearActiveDiskReservations } from '@/lib/backups/diskPreflight'
import { setQuiescing } from '@/lib/lifecycle/quiesce'

const ORIGIN = 'http://localhost:3000'
const URL_ = `${ORIGIN}/api/admin/backups/restore`
const NO_STORE = 'private, no-store'
let h: PayloadHarness
const users: Record<string, any> = {}
const spy = vi.mocked(executeLiveBackupRestore)

function req(opts: { body?: unknown; raw?: string; origin?: string | null; bearer?: boolean; type?: string | null } = {}) {
  const headers = new Headers({ host: 'localhost:3000' })
  if (opts.bearer) headers.set('authorization', 'JWT abc')
  else headers.set('cookie', 'payload-token=abc')
  if (opts.origin !== null) headers.set('origin', opts.origin ?? ORIGIN)
  if (opts.type !== null) headers.set('content-type', opts.type ?? 'application/json')
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))
  return new Request(URL_, { method: 'POST', headers, body })
}

async function sendRaw(r: Request) {
  const res = await POST(r)
  expect(res.headers.get('cache-control')).toBe(NO_STORE)
  return { status: res.status, headers: res.headers, body: (await res.json()) as any }
}

beforeAll(async () => {
  h = await bootPayload('cms-m4-restore-api-')
  state.payload = h.payload
  for (const role of ['superadmin', 'editor', 'member']) users[role] = await createUser(h.payload, [role])
  registerBackupStorageDriver({ id: 'fake-remote', validateConfig: (c) => c, uploadArchive: async () => ({ remoteKey: 'k', sizeBytes: 1 }), listBackups: async () => [], pruneExpired: async () => ({ deleted: [], kept: [] }) })
}, 120_000)
afterAll(async () => {
  setQuiescing(false)
  await h?.cleanup()
})
beforeEach(() => {
  resetAdminBackupRestoreRateLimits()
  clearActiveDiskReservations()
  state.user = users.superadmin
})
afterEach(() => {
  cleanup()
  setQuiescing(false)
  spy.mockClear()
})

const send = sendRaw
const NAME = 'cms_backup_20261202_100000.zip'
const good = (extra: Record<string, unknown> = {}) => ({ filename: NAME, confirmFilename: NAME, ...extra })

describe('POST /api/admin/backups/restore guards', () => {
  it('exports dynamic force-dynamic', () => {
    expect(dynamic).toBe('force-dynamic')
  })

  it('answers 401 for anonymous and 403 for editor and member', async () => {
    state.user = null
    expect((await send(req({ body: good() }))).status).toBe(401)
    for (const role of ['editor', 'member']) {
      state.user = users[role]
      expect((await send(req({ body: good() }))).status, role).toBe(403)
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('answers 403 for foreign and missing Origin on cookie auth, before parsing the body', async () => {
    expect((await send(req({ body: good(), origin: 'https://evil.example' }))).status).toBe(403)
    expect((await send(req({ body: good(), origin: null }))).status).toBe(403)
    expect((await send(req({ raw: '{not json', origin: 'https://evil.example' }))).status).toBe(403)
    expect(spy).not.toHaveBeenCalled()
  })

  it('answers 415 for non-JSON, 413 over 16 KB and 400 for malformed JSON', async () => {
    expect((await send(req({ raw: 'x', type: 'text/plain' }))).status).toBe(415)
    expect((await send(req({ raw: JSON.stringify({ filename: NAME, pad: 'a'.repeat(17 * 1024) }) }))).status).toBe(413)
    expect((await send(req({ raw: '{not json' }))).status).toBe(400)
    expect(spy).not.toHaveBeenCalled()
  })

  it('answers 400 for a mismatched or missing confirmation and for traversal or malformed names', async () => {
    const send = async (r: Request) => {
      resetAdminBackupRestoreRateLimits()
      return sendRaw(r)
    }
    const bad = await send(req({ body: { filename: NAME, confirmFilename: 'cms_backup_other.zip' } }))
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ ok: false, error: 'confirmation_mismatch' })
    expect((await send(req({ body: { filename: NAME } }))).status).toBe(400)
    expect((await send(req({ body: { filename: NAME, confirmRestore: 'restore' } }))).status).toBe(400)
    expect((await send(req({ body: { filename: NAME, confirmFilename: 'x.zip', confirmRestore: 'RESTORE' } }))).status).toBe(400)
    for (const name of ['../../etc/passwd', '..%2Fx.zip', 'a/b.zip', 'a\\b.zip', 'x.txt', '..zip', 'a..b/../c.zip']) {
      expect((await send(req({ body: { filename: name, confirmFilename: name } }))).status, name).toBe(400)
    }
    expect((await send(req({ body: { ...good(), extra: 1 } }))).status).toBe(400)
    expect((await send(req({ body: { filename: NAME, archiveName: 'other.zip', confirmFilename: NAME } }))).status).toBe(400)
    expect(spy).not.toHaveBeenCalled()
  })

  it('answers 404 for a name that is not in the trusted catalog', async () => {
    const res = await send(req({ body: good() }))
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: 'archive_not_found' })
    expect(JSON.stringify(res.body)).not.toContain(h.dir)
  })

  it('answers 429 with Retry-After after 5 requests in a window', async () => {
    const codes: number[] = []
    let retry: string | null = null
    for (let i = 0; i < 6; i++) {
      const res = await send(req({ body: { filename: NAME } }))
      codes.push(res.status)
      if (res.status === 429) retry = res.headers.get('retry-after')
    }
    expect(codes.slice(0, 5).every((c) => c === 400)).toBe(true)
    expect(codes[5]).toBe(429)
    expect(Number(retry)).toBeGreaterThan(0)
  })

  it('answers 503 while quiescing and while another restore runs', async () => {
    setQuiescing(true)
    const q = await send(req({ body: good() }))
    expect(q.status).toBe(503)
    expect(q.headers.get('retry-after')).toBeTruthy()
    setQuiescing(false)

    let release!: () => void
    spy.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(new LiveRestoreError(500, 'restore_failed', 'The restore failed.')) }))
    const first = send(req({ body: good() }))
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    expect((await send(req({ body: good() }))).status).toBe(503)
    release()
    expect((await first).status).toBe(500)
    expect((await send(req({ body: good() }))).status).toBe(404)
  })

  it('maps engine errors to their status and code and hides unexpected details', async () => {
    spy.mockRejectedValueOnce(new LiveRestoreError(503, 'insufficient_disk_space', 'There is not enough free disk space to restore.'))
    const a = await send(req({ body: good() }))
    expect(a.status).toBe(503)
    expect(a.body).toMatchObject({ ok: false, error: 'insufficient_disk_space' })
    spy.mockRejectedValueOnce(new Error(`boom at ${h.dir} postgres://u:secret@db/x`))
    const b = await send(req({ body: good() }))
    expect(b.status).toBe(500)
    const text = JSON.stringify(b.body)
    expect(text).not.toContain(h.dir)
    expect(text).not.toContain('secret')
    expect(text).not.toContain('stack')
  })

  it('answers 409 when an active job references the archive', async () => {
    const { record } = await createFullBackupArchive()
    await updateTrustedBackupArchive(record.filename, { restoreVerified: true })
    await enqueueBackupSyncJob(h.payload, { filename: record.filename, storageDriverId: 'fake-remote', requestedBy: 'test' })
    const res = await send(req({ body: { filename: record.filename, confirmFilename: record.filename } }))
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: 'archive_in_use' })
    expect(spy).not.toHaveBeenCalled()
  })

  // Runs last: the real restore swaps the harness database file.
  it('runs the real engine for a superadmin and returns both response shapes with a relative snapshot path', async () => {
    const { record } = await createFullBackupArchive({ now: new Date('2026-12-03T10:00:00Z') })
    await updateTrustedBackupArchive(record.filename, { restoreVerified: true })
    const res = await send(req({ bearer: true, origin: null, body: { archiveName: record.filename, confirmRestore: 'RESTORE' } }))
    expect(res.status).toBe(200)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0]).toMatchObject({ filename: record.filename, createPreRestoreSnapshot: true, allowUnverified: false, actorId: users.superadmin.id })
    expect(res.body).toMatchObject({ ok: true, archiveName: record.filename, result: { restored: true, archiveFilename: record.filename, driver: 'sqlite' } })
    expect(res.body.safetySnapshotPath).toMatch(/^snapshots\/pre-restore-[A-Za-z0-9._-]+\.zip$/)
    expect(res.body.result.safetySnapshotPath).toBe(res.body.safetySnapshotPath)
    expect(typeof res.body.restoredMediaCount).toBe('number')
    expect(typeof res.body.durationMs).toBe('number')
    expect(JSON.stringify(res.body)).not.toContain(h.dir)
  }, 30_000)
})

const sha = 'ab'.repeat(32)
const base = (): BackupManagerInitialData => ({
  stats: { lastBackupAt: '2026-12-02T10:00:00.000Z', archiveCount: 2, databaseSizeBytes: 2048, uploadsSizeBytes: 4096, driver: 'sqlite', storageTarget: 'local' },
  schedule: { frequency: 'daily', retention: { keepDaily: 7, keepWeekly: 4 }, storageDriverId: 'local', hasCredentials: false, credentialSource: 'none' },
  availableStorageDrivers: ['local', 's3'],
  archives: [
    { filename: NAME, sizeBytes: 1000, sha256: sha, createdAt: '2026-12-02T10:00:00.000Z', driver: 'sqlite', restoreVerified: true, remoteSynced: false },
    { filename: 'cms_backup_20261201_100000.zip', sizeBytes: 900, sha256: sha, createdAt: '2026-12-01T10:00:00.000Z', driver: 'sqlite', restoreVerified: false, remoteSynced: false },
  ],
  recentJobs: [],
})

function mockFetch(restore: (init: RequestInit) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fn = vi.fn(async (url: any, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    const res = String(url).startsWith('/api/admin/backups/restore') ? restore(init) : { status: 200, body: base() }
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } })
  })
  return { fn: fn as unknown as typeof fetch, calls }
}

describe('BackupManagerClient restore modal', () => {
  it('keeps the V1 controls and shows a Restore button per archive, disabled for unverified ones', () => {
    render(<BackupManagerClient initial={base()} fetchImpl={mockFetch(() => ({ status: 200, body: {} })).fn} />)
    for (const name of ['Generate Backup Now', 'Sync to Cloud', 'Save settings', `Delete ${NAME}`]) expect(screen.getByRole('button', { name })).toBeTruthy()
    expect((screen.getByRole('button', { name: `Restore ${NAME}` }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: 'Restore cms_backup_20261201_100000.zip' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens the dialog, keeps submit disabled until the exact filename is typed, then posts the payload', async () => {
    const { fn, calls } = mockFetch(() => ({ status: 200, body: { ok: true, archiveName: NAME, safetySnapshotPath: 'snapshots/pre-restore-x.zip', restoredMediaCount: 3, durationMs: 5, result: {} } }))
    render(<BackupManagerClient initial={base()} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: `Restore ${NAME}` }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByTestId('restore-details').textContent).toContain('db_and_local_uploads')
    expect(within(dialog).getByTestId('restore-details').textContent).toContain('Verified')
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    const submit = within(dialog).getByRole('button', { name: 'Restore archive' }) as HTMLButtonElement
    const input = within(dialog).getByLabelText('Confirm archive filename')
    expect(submit.disabled).toBe(true)
    fireEvent.change(input, { target: { value: NAME.slice(0, -1) } })
    expect(submit.disabled).toBe(true)
    fireEvent.change(input, { target: { value: NAME } })
    expect(submit.disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('checkbox'))
    await act(async () => {
      fireEvent.click(submit)
    })
    const call = calls.find((c) => c.url === '/api/admin/backups/restore')!
    expect(call.init.method).toBe('POST')
    expect(JSON.parse(String(call.init.body))).toEqual({ filename: NAME, confirmFilename: NAME, createPreRestoreSnapshot: false })
    expect(screen.getByTestId('backup-status').textContent).toBe(`Restored ${NAME}. Safety snapshot: snapshots/pre-restore-x.zip.`)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('defaults the snapshot toggle to on in the payload', async () => {
    const { fn, calls } = mockFetch(() => ({ status: 200, body: { ok: true } }))
    render(<BackupManagerClient initial={base()} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: `Restore ${NAME}` }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Confirm archive filename'), { target: { value: NAME } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Restore archive' }))
    })
    expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/restore'))!.init.body)).createPreRestoreSnapshot).toBe(true)
  })

  it('shows the server error code in the dialog and the status region and keeps the dialog open', async () => {
    const { fn } = mockFetch(() => ({ status: 409, body: { ok: false, error: 'archive_in_use', message: 'The archive is referenced by an active backup job.' } }))
    render(<BackupManagerClient initial={base()} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: `Restore ${NAME}` }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Confirm archive filename'), { target: { value: NAME } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Restore archive' }))
    })
    expect(screen.getByTestId('restore-error').textContent).toContain('archive_in_use')
    expect(screen.getByTestId('backup-status').textContent).toContain('archive_in_use')
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('does not post when Cancel is clicked and resets the typed text on reopen', async () => {
    const { fn, calls } = mockFetch(() => ({ status: 200, body: { ok: true } }))
    render(<BackupManagerClient initial={base()} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: `Restore ${NAME}` }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Confirm archive filename'), { target: { value: NAME } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(calls.some((c) => c.url.endsWith('/restore'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: `Restore ${NAME}` }))
    dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('Confirm archive filename') as HTMLInputElement).value).toBe('')
  })
})

describe.skipIf(!process.env.RUN_BENCHMARKS)('restore route timing', () => {
  it('rejects a bad confirmation in under 50 ms', async () => {
    const t = performance.now()
    await send(req({ body: { filename: NAME, confirmFilename: 'x.zip' } }))
    expect(performance.now() - t).toBeLessThan(50)
  })
})
