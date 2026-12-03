import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const state = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => state.headers }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

import { GET, POST, resetAdminBackupRateLimits } from '@/app/(payload)/api/admin/backups/route';
import { DELETE as ARCHIVE_DELETE, GET as ARCHIVE_GET } from '@/app/(payload)/api/admin/backups/archive/route';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { clearActiveDiskReservations, getBackupArchivesDir } from '@/lib/backups/diskPreflight';
import { registerBackupStorageDriver } from '@/lib/backups/storageRegistry';
import { createFullBackupArchive, updateTrustedBackupArchive } from '@/lib/backups/zipExporter';

const ORIGIN = 'http://localhost:3000';
let h: PayloadHarness;
const tokens: Record<string, string> = {};

function request(method: string, url: string, opts: { token?: string; cookie?: boolean; origin?: string | null; body?: unknown } = {}) {
  const headers = new Headers({ host: 'localhost:3000' });
  if (opts.token && !opts.cookie) headers.set('authorization', `JWT ${opts.token}`);
  if (opts.token && opts.cookie) headers.set('cookie', `payload-token=${opts.token}`);
  if (opts.origin) headers.set('origin', opts.origin);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  state.headers = headers;
  return new Request(`${ORIGIN}${url}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

async function read(res: Response) {
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

const su = () => ({ token: tokens.superadmin });

beforeAll(async () => {
  h = await bootPayload('cms-m4-backup-api-');
  for (const role of ['superadmin', 'editor', 'member']) {
    const u = await createUser(h.payload, [role]);
    tokens[role] = (await h.payload.login({ collection: 'users', data: { email: u.email, password: 'Passw0rd!long-enough' } })).token as string;
  }
  registerBackupStorageDriver({ id: 'fake-remote', validateConfig: (c) => c, uploadArchive: async () => ({ remoteKey: 'k', sizeBytes: 1 }), listBackups: async () => [], pruneExpired: async () => ({ deleted: [], kept: [] }) });
}, 120_000);
afterAll(async () => {
  setQuiescing(false);
  await h?.cleanup();
});
beforeEach(() => {
  resetAdminBackupRateLimits();
  clearActiveDiskReservations();
});

describe('access', () => {
  it('requires superadmin on every method with private no-store', async () => {
    const cases: Array<[(r: Request) => Promise<Response>, string, string, unknown?]> = [
      [GET, 'GET', '/api/admin/backups'],
      [POST, 'POST', '/api/admin/backups', { action: 'create' }],
      [ARCHIVE_GET, 'GET', '/api/admin/backups/archive?file=a.zip'],
      [ARCHIVE_DELETE, 'DELETE', '/api/admin/backups/archive?file=a.zip'],
    ];
    for (const [handler, method, url, body] of cases) {
      const anon = await read(await handler(request(method, url, { body })));
      expect(anon.status, `${method} ${url}`).toBe(401);
      expect(anon.headers.get('cache-control')).toBe('private, no-store');
      for (const role of ['editor', 'member']) {
        const res = await read(await handler(request(method, url, { token: tokens[role], body })));
        expect(res.status, `${role} ${method} ${url}`).toBe(403);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
      }
    }
  });

  it('enforces same-origin for cookie POST and DELETE and accepts JWT without Origin', async () => {
    expect((await POST(request('POST', '/api/admin/backups', { token: tokens.superadmin, cookie: true, origin: 'https://evil.example', body: { action: 'create' } }))).status).toBe(403);
    expect((await ARCHIVE_DELETE(request('DELETE', '/api/admin/backups/archive?file=a.zip', { token: tokens.superadmin, cookie: true, origin: 'https://evil.example' }))).status).toBe(403);
    expect((await POST(request('POST', '/api/admin/backups', { token: tokens.superadmin, cookie: true, origin: ORIGIN, body: { action: 'create' } }))).status).toBe(202);
    expect((await POST(request('POST', '/api/admin/backups', { ...su(), body: { action: 'create' } }))).status).toBe(202);
  });

  it('rate-limits POST to 10 per 60 seconds per admin', async () => {
    const statuses: number[] = [];
    let retry: string | null = null;
    for (let i = 0; i < 11; i++) {
      const res = await POST(request('POST', '/api/admin/backups', { ...su(), body: { action: 'create' } }));
      statuses.push(res.status);
      if (res.status === 429) retry = res.headers.get('retry-after');
    }
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(Number(retry)).toBeGreaterThan(0);
  });
});

describe('actions', () => {
  it('enqueues create jobs without running them inline and returns 503 while quiescing', async () => {
    const res = await read(await POST(request('POST', '/api/admin/backups', { ...su(), body: { action: 'create' } })));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, status: 'queued', job: { kind: 'backup', status: 'queued' } });
    expect(fs.existsSync(getBackupArchivesDir()) ? fs.readdirSync(getBackupArchivesDir()).filter((f) => f.endsWith('.zip')) : []).toEqual([]);
    const status = await read(await GET(request('GET', `/api/admin/backups?jobId=${res.body.jobId}`, su())));
    expect(status.body.job.id).toBe(res.body.jobId);
    expect((await GET(request('GET', '/api/admin/backups?jobId=999999', su()))).status).toBe(404);
    setQuiescing(true);
    expect((await POST(request('POST', '/api/admin/backups', { ...su(), body: { action: 'create' } }))).status).toBe(503);
    setQuiescing(false);
  });

  it('validates sync requests and never picks an archive implicitly', async () => {
    const { record } = await createFullBackupArchive();
    const send = (body: unknown) => POST(request('POST', '/api/admin/backups', { ...su(), body }));
    expect((await send({ action: 'sync', storageDriverId: 'fake-remote' })).status).toBe(400);
    expect((await send({ action: 'sync', filename: '../x.zip', storageDriverId: 'fake-remote' })).status).toBe(400);
    expect((await send({ action: 'sync', filename: record.filename, storageDriverId: 'local' })).status).toBe(400);
    expect((await send({ action: 'sync', filename: record.filename, storageDriverId: 'not-there' })).status).toBe(400);
    expect((await send({ action: 'sync', filename: `${record.filename}.partial`, storageDriverId: 'fake-remote' })).status).toBe(409);
    expect((await send({ action: 'sync', filename: 'uncatalogued.zip', storageDriverId: 'fake-remote' })).status).toBe(409);
    expect((await send({ action: 'sync', filename: record.filename, storageDriverId: 'fake-remote' })).status).toBe(409);
    await updateTrustedBackupArchive(record.filename, { restoreVerified: true });
    const ok = await read(await send({ action: 'sync', filename: record.filename, storageDriverId: 'fake-remote' }));
    expect(ok.status).toBe(202);
    expect(ok.body.job.kind).toBe('sync');
  });

  it('configures local, s3 and custom drivers, rejects unregistered ones and never returns secrets', async () => {
    const send = (body: unknown) => POST(request('POST', '/api/admin/backups', { ...su(), body }));
    expect((await send({ action: 'configure', storageDriverId: 'nope' })).status).toBe(400);
    const local = await read(await send({ action: 'configure', storageDriverId: 'local', frequency: 'daily', retention: { keepDaily: 3, keepWeekly: 1 } }));
    expect(local.body.schedule).toMatchObject({ storageDriverId: 'local', frequency: 'daily' });
    const s3 = await read(await send({ action: 'configure', storageDriverId: 's3', s3: { region: 'auto', bucket: 'b-1', prefix: 'site/' }, credentials: { accessKeyId: 'AKIASECRET', secretAccessKey: 'very-secret' } }));
    expect(s3.status).toBe(200);
    expect(s3.body.schedule).toMatchObject({ storageDriverId: 's3', hasCredentials: true });
    expect(JSON.stringify(s3.body)).not.toMatch(/AKIASECRET|very-secret|v1:/);
    const custom = await read(await send({ action: 'configure', storageDriverId: 'fake-remote', driverConfig: { bucket: 'x' }, credentials: { token: 'tok-secret' } }));
    expect(custom.body.schedule.storageDriverId).toBe('fake-remote');
    expect(JSON.stringify(custom.body)).not.toContain('tok-secret');
    await send({ action: 'configure', storageDriverId: 'local' });
  });

  it('lists stats, schedule, drivers, archives and jobs without absolute paths or secrets', async () => {
    const res = await read(await GET(request('GET', '/api/admin/backups', su())));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(expect.arrayContaining(['stats', 'schedule', 'availableStorageDrivers', 'archives', 'recentJobs']));
    expect(res.body.availableStorageDrivers).toEqual(expect.arrayContaining(['local', 's3', 'fake-remote']));
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(h.dir);
    expect(text).not.toMatch(/archivePath|accessKeyId|secretAccessKey|v1:[A-Za-z0-9_-]+:/);
  });
});

describe('archive route', () => {
  it('streams catalogued archives and rejects traversal and unknown files', async () => {
    const { record } = await createFullBackupArchive();
    const spy = vi.spyOn(fs, 'readFileSync');
    const res = await ARCHIVE_GET(request('GET', `/api/admin/backups/archive?file=${record.filename}`, su()));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${record.filename}"`);
    expect(res.headers.get('content-length')).toBe(String(record.sizeBytes));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(fs.readFileSync(record.archivePath))).toBe(true);
    expect(spy.mock.calls.filter(([p]) => String(p) === record.archivePath)).toHaveLength(1);
    spy.mockRestore();
    expect((await ARCHIVE_GET(request('GET', '/api/admin/backups/archive?file=../../etc/passwd', su()))).status).toBe(400);
    fs.writeFileSync(path.join(getBackupArchivesDir(), 'rogue.zip'), 'x');
    expect((await ARCHIVE_GET(request('GET', '/api/admin/backups/archive?file=rogue.zip', su()))).status).toBe(404);
  });

  it('refuses to delete partial or in-use archives and deletes others with their catalog entry', async () => {
    const { record } = await createFullBackupArchive();
    expect((await ARCHIVE_DELETE(request('DELETE', `/api/admin/backups/archive?file=${record.filename}.partial`, su()))).status).toBe(409);
    await updateTrustedBackupArchive(record.filename, { restoreVerified: true });
    await POST(request('POST', '/api/admin/backups', { ...su(), body: { action: 'sync', filename: record.filename, storageDriverId: 'fake-remote' } }));
    expect((await ARCHIVE_DELETE(request('DELETE', `/api/admin/backups/archive?file=${record.filename}`, su()))).status).toBe(409);
    await h.payload.update({ collection: 'jobs', where: { status: { in: ['queued', 'processing'] } }, data: { status: 'cancelled' }, overrideAccess: true });
    const del = await read(await ARCHIVE_DELETE(request('DELETE', `/api/admin/backups/archive?file=${record.filename}`, su())));
    expect(del).toMatchObject({ status: 200, body: { ok: true, deleted: record.filename } });
    expect(fs.existsSync(record.archivePath)).toBe(false);
    expect((await ARCHIVE_GET(request('GET', `/api/admin/backups/archive?file=${record.filename}`, su()))).status).toBe(404);
  });

  it('has a restore route', () => {
    expect(fs.existsSync(path.resolve(__dirname, '../src/app/(payload)/api/admin/backups/restore/route.ts'))).toBe(true);
  });
});
