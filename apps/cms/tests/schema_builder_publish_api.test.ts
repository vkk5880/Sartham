import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const state = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => state.headers }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

const purge = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: async (input: unknown) => {
    purge(input);
    return { ok: true, mode: 'version_bump' };
  },
}));

import { POST } from '@/app/(payload)/api/admin/schemas/publish/route';
import { POST as EXT_POST } from '@/app/api/ext/[...slug]/route';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { introspectTableExists } from '@/lib/schemas/migrationRunner';
import { schemaCompiler } from '@/lib/schemas/validator';

const ORIGIN = 'http://localhost:3000';
let h: PayloadHarness;
const tokens: Record<string, string> = {};

const jobs = (extra: Record<string, unknown> = {}) => ({
  slug: 'job-listings',
  label: 'Job Postings',
  storageEngine: 'jsonb',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
  fields: [{ name: 'jobTitle', type: 'text', required: true }],
  ...extra,
});

function request(body: unknown, opts: { token?: string; cookie?: boolean; origin?: string | null; contentType?: string } = {}) {
  const headers = new Headers({ host: 'localhost:3000' });
  if (opts.token && !opts.cookie) headers.set('authorization', `JWT ${opts.token}`);
  if (opts.token && opts.cookie) headers.set('cookie', `payload-token=${opts.token}`);
  if (opts.origin !== null) headers.set('origin', opts.origin ?? ORIGIN);
  headers.set('content-type', opts.contentType ?? 'application/json');
  state.headers = headers;
  return new Request(`${ORIGIN}/api/admin/schemas/publish`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

async function send(body: unknown, opts: Parameters<typeof request>[1] = {}) {
  const res = await POST(request(body, opts));
  return { status: res.status, headers: res.headers, body: await res.json() };
}

beforeAll(async () => {
  h = await bootPayload('cms-m4-publish-');
  for (const role of ['superadmin', 'editor', 'member']) {
    const user = await createUser(h.payload, [role]);
    tokens[role] = (await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } })).token as string;
  }
}, 120_000);
afterAll(async () => {
  setQuiescing(false);
  await h?.cleanup();
});
beforeEach(() => purge.mockClear());

describe('POST /api/admin/schemas/publish guards', () => {
  it('rejects unauthenticated, editor and member callers', async () => {
    expect((await send({ schema: jobs() })).status).toBe(401);
    expect((await send({ schema: jobs() }, { token: tokens.editor })).status).toBe(403);
    expect((await send({ schema: jobs() }, { token: tokens.member })).status).toBe(403);
  });

  it('enforces same-origin for cookies and accepts header tokens without Origin', async () => {
    expect((await send({ schema: jobs({ slug: 'cookie-x' }) }, { token: tokens.superadmin, cookie: true, origin: 'https://evil.example' })).status).toBe(403);
    const ok = await send({ schema: jobs({ slug: 'header-ok' }) }, { token: tokens.superadmin, origin: null });
    expect(ok.status).toBe(201);
  });

  it('rejects bad content types, oversized, malformed and invalid bodies', async () => {
    const su = { token: tokens.superadmin };
    expect((await send({ schema: jobs() }, { ...su, contentType: 'text/plain' })).status).toBe(415);
    expect((await send('x'.repeat(1024 * 1024 + 10), su)).status).toBe(413);
    expect((await send('{nope', su)).status).toBe(400);
    const invalid = await send({ schema: { slug: 'Bad Slug', label: '', rbacRules: {}, fields: [] } }, su);
    expect(invalid.status).toBe(400);
    expect(Array.isArray(invalid.body.issues)).toBe(true);
  });

  it('returns 503 while quiescing without writing', async () => {
    setQuiescing(true);
    try {
      expect((await send({ schema: jobs({ slug: 'quiet-one' }) }, { token: tokens.superadmin })).status).toBe(503);
    } finally {
      setQuiescing(false);
    }
    expect((await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'quiet-one' } }, overrideAccess: true })).totalDocs).toBe(0);
  });
});

describe('publishing', () => {
  it('publishes jobs with zero DDL, one purge and a working Door 2 in under 100 ms p95', async () => {
    schemaCompiler.compile({ id: 'jobs-old', slug: 'job-listings', fields: [] });
    const res = await send({ schema: jobs({ status: 'draft' }) }, { token: tokens.superadmin });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.body).toMatchObject({ ok: true, schema: { slug: 'job-listings', status: 'published' }, storage: { engine: 'jsonb', statements: [] }, door2Url: '/api/ext/job-listings', door3Url: '/admin/custom/ext/job-listings' });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge.mock.calls[0][0]).toMatchObject({ mode: 'version_bump', reason: 'schema_published' });
    expect(schemaCompiler.size).toBe(0);
    const ext = await EXT_POST(
      new Request('http://localhost:3000/api/ext/job-listings', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `JWT ${tokens.superadmin}` }, body: JSON.stringify({ slug: 'senior-eng', jobTitle: 'Senior Engineer' }) }),
      { params: Promise.resolve({ slug: ['job-listings'] }) },
    );
    expect(ext.status).toBe(201);

    const durations: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const r = await send({ schema: jobs({ slug: `bench-${i}` }) }, { token: tokens.superadmin });
      durations.push(performance.now() - t0);
      expect(r.status).toBe(201);
    }
    durations.sort((a, b) => a - b);
    const publishP95 = durations[Math.floor(durations.length * 0.95) - 1] as number;
    console.info(JSON.stringify({ benchmark: 'jsonb_publish', samples: durations.length, p50Ms: Math.round(durations[10]! * 100) / 100, p95Ms: Math.round(publishP95 * 100) / 100, maxMs: Math.round(durations[durations.length - 1]! * 100) / 100, node: process.version }));
    expect(publishP95).toBeLessThan(100);
  });

  it('updates with the matching version and refuses a stale one with currentSchemaVersion', async () => {
    const current = (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'job-listings' } }, overrideAccess: true })).docs[0];
    const updated = await send({ schema: jobs({ fields: [{ name: 'jobTitle', type: 'text', required: true }, { name: 'salary', type: 'number' }] }), expectedSchemaVersion: current.schemaVersion }, { token: tokens.superadmin });
    expect(updated.status).toBe(200);
    expect(updated.body.schema.schemaVersion).toBeGreaterThan(current.schemaVersion);
    const stale = await send({ schema: jobs({ label: 'Stale' }), expectedSchemaVersion: current.schemaVersion }, { token: tokens.superadmin });
    expect(stale.status).toBe(409);
    expect(stale.body.currentSchemaVersion).toBe(updated.body.schema.schemaVersion);
    const after = (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'job-listings' } }, overrideAccess: true })).docs[0];
    expect(after.label).toBe('Job Postings');
  });

  it('creates ext_events for a table schema and refuses engine changes and reserved or plugin slugs', async () => {
    const res = await send({ schema: jobs({ slug: 'events', storageEngine: 'table', fields: [{ name: 'title', type: 'text' }] }) }, { token: tokens.superadmin });
    expect(res.status).toBe(201);
    expect(await introspectTableExists(h.payload, 'ext_events')).toBe(true);
    expect((await send({ schema: jobs({ slug: 'events', storageEngine: 'jsonb', fields: [{ name: 'title', type: 'text' }] }) }, { token: tokens.superadmin })).status).toBe(409);
    expect((await send({ schema: jobs({ slug: 'posts' }) }, { token: tokens.superadmin })).status).toBe(409);
    expect((await send({ schema: jobs({ slug: 'jobs' }) }, { token: tokens.superadmin })).status).toBe(409);
    fs.mkdirSync(path.join(h.dir, 'plugins', 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'plugins', 'analytics', 'manifest.json'), JSON.stringify({ id: 'analytics' }));
    expect((await send({ schema: jobs({ slug: 'analytics' }) }, { token: tokens.superadmin })).status).toBe(409);
  });
});
