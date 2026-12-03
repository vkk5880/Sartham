import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    dispatchGatewayPurge: async (options: any) => {
      dispatch(options);
      return (globalThis as any).__purgeResult ?? { delivered: false, skipped: true, attempts: 0, payload: options };
    },
  };
});

import { DELETE, GET, MAX_EXT_BODY_BYTES, PATCH, POST, PUT, resetExtPublicCreateRateLimiter, setExtPublicCreateRateLimiter } from '@/app/api/ext/[...slug]/route';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { parseExtListQueryParams, resolveTargetSelector, ExtQueryError } from '@/lib/schemas/extQueryExecutor';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import { registerStorageEngineDriver, tableStorageEngineDriver } from '@/lib/schemas/storageRegistry';

const BASE = 'http://cms.test';
let h: PayloadHarness;
let editorToken: string;
let superToken: string;
let memberToken: string;

type Handler = (req: Request, ctx: { params: Promise<{ slug?: string[] }> }) => Promise<Response>;
async function call(handler: Handler, path: string, init: RequestInit & { json?: unknown } = {}) {
  const url = new URL(path, BASE);
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const slug = url.pathname.replace(/^\/api\/ext\//, '').split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const res = await handler(new Request(url, { ...init, headers, body }), { params: Promise.resolve({ slug }) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
const auth = (token: string) => ({ authorization: `JWT ${token}` });

async function login(roles: string[]) {
  const user = await createUser(h.payload, roles);
  const res = await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } });
  return res.token as string;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const propertiesDef = {
  slug: 'properties',
  label: 'Properties',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'editor' },
  fields: [
    { name: 'title', type: 'text', required: true, validation: { unique: true } },
    { name: 'price', type: 'number', validation: { min: 0 } },
    { name: 'city', type: 'text' },
    { name: 'featured', type: 'boolean' },
  ],
};

beforeAll(async () => {
  h = await bootPayload('cms-m4-door2-');
  editorToken = await login(['editor']);
  superToken = await login(['superadmin']);
  memberToken = await login(['member']);
  await publishSchema(h.payload, { definition: propertiesDef });
  await publishSchema(h.payload, {
    definition: {
      slug: 'events',
      label: 'Events',
      storageEngine: 'table',
      rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'code', type: 'text', validation: { unique: true } },
        { name: 'ticket_price', type: 'number' },
      ],
    },
  });
}, 120_000);
afterAll(async () => {
  setQuiescing(false);
  await h?.cleanup();
});
beforeEach(() => {
  dispatch.mockClear();
  (globalThis as any).__purgeResult = undefined;
  resetExtPublicCreateRateLimiter();
});

describe('Door 2 jsonb', () => {
  it('validates and creates entries immediately after publish', async () => {
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'bad', price: -50, title: 'Bad one' } })).status).toBe(400);
    const ok = await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'villa', status: 'published', data: { title: 'Villa', price: 250000, city: 'Pune' } } });
    expect(ok.status).toBe(201);
    expect(ok.body.doc).toMatchObject({ slug: 'villa', status: 'published', data: { title: 'Villa', price: 250000 } });
    expect(ok.body.doc).not.toHaveProperty('aiBatchId');
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
  });

  it('returns 409 for duplicate unique fields and slugs, also concurrently', async () => {
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'villa-2', title: 'Villa' } })).status).toBe(409);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'villa', title: 'Other' } })).status).toBe(409);
    const results = await Promise.all(
      [1, 2, 3].map((i) => call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: `race-${i}`, title: 'Race' } })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it('PATCH replaces top-level fields, keeps omitted ones and maps collisions to 409', async () => {
    const created = await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'flat', title: 'Flat', price: 100, city: 'Goa' } });
    const id = created.body.doc.id;
    const patched = await call(PATCH, `/api/ext/properties/${id}?by=id`, { method: 'PATCH', headers: auth(editorToken), json: { price: 120 } });
    expect(patched.status).toBe(200);
    expect(patched.body.doc.data).toMatchObject({ title: 'Flat', price: 120, city: 'Goa' });
    expect((await call(PATCH, `/api/ext/properties/${id}?by=id`, { method: 'PATCH', headers: auth(editorToken), json: { title: 'Villa' } })).status).toBe(409);
    const put = await call(PUT, `/api/ext/properties/${id}?by=id`, { method: 'PUT', headers: auth(editorToken), json: { title: 'Flat' } });
    expect(put.body.doc.data).toEqual({ title: 'Flat' });
  });

  it('queries JSON fields quickly with zero DDL', async () => {
    const executed: string[] = [];
    const run = h.payload.db.drizzle.run.bind(h.payload.db.drizzle);
    h.payload.db.drizzle.run = (q: any) => {
      executed.push('run');
      return run(q);
    };
    const t0 = performance.now();
    const a = await call(GET, '/api/ext/properties?where[data.city][equals]=Pune');
    const b = await call(GET, '/api/ext/properties?where[city][equals]=Pune');
    const c = await call(GET, '/api/ext/properties?where[data.price][less_than]=300000');
    const avg = (performance.now() - t0) / 3;
    const lat: number[] = [];
    for (let i = 0; i < 20; i++) {
      const s0 = performance.now();
      await call(GET, '/api/ext/properties?where[data.city][equals]=Pune');
      lat.push(performance.now() - s0);
    }
    lat.sort((x, y) => x - y);
    console.info(JSON.stringify({ benchmark: 'door2_query', avgMs3Queries: Math.round(avg * 100) / 100, samples: lat.length, p50Ms: Math.round(lat[9]! * 100) / 100, p95Ms: Math.round(lat[18]! * 100) / 100, maxMs: Math.round(lat[19]! * 100) / 100, node: process.version }));
    h.payload.db.drizzle.run = run;
    expect(a.body.docs.map((d: any) => d.slug)).toEqual(['villa']);
    expect(b.body.docs.map((d: any) => d.slug)).toEqual(['villa']);
    expect(c.body.docs.map((d: any) => d.slug)).toEqual(['villa']);
    expect(executed).toEqual([]);
    expect(avg).toBeLessThan(25);
  });

  it('DELETE hard-deletes and releases unique keys; ?soft=true archives', async () => {
    const created = await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'gone', title: 'Gone' } });
    expect((await call(DELETE, `/api/ext/properties/${created.body.doc.id}?by=id`, { method: 'DELETE', headers: auth(editorToken) })).body.deleted).toBe(true);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'gone-again', title: 'Gone' } })).status).toBe(201);
    const soft = await call(DELETE, '/api/ext/properties/gone-again?by=slug&soft=true', { method: 'DELETE', headers: auth(editorToken) });
    expect(soft.body).toMatchObject({ deleted: false, doc: { status: 'archived' } });
  });
});

describe('Door 2 table', () => {
  it('writes ext_events with database unique constraints and blocks injection', async () => {
    const ok = await call(POST, '/api/ext/events', { method: 'POST', headers: auth(editorToken), json: { slug: 'launch-conf', status: 'published', title: 'Launch', code: 'L1', ticket_price: 99 } });
    expect(ok.status).toBe(201);
    expect(Number((await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "ext_events"')).rows[0]!.n)).toBe(1);
    expect((await call(POST, '/api/ext/events', { method: 'POST', headers: auth(editorToken), json: { slug: 'other', title: 'Other', code: 'L1' } })).status).toBe(409);
    expect((await call(GET, '/api/ext/events?where[ticket_price][greater_than]=50')).body.docs).toHaveLength(1);
    for (const q of ['select=title;DROP', 'where[title";--][equals]=x', 'sort=title;DROP TABLE users', 'where[title][like]=x']) {
      expect((await call(GET, `/api/ext/events?${q}`)).status, q).toBe(400);
    }
    const patched = await call(PATCH, '/api/ext/events/launch-conf?by=slug', { method: 'PATCH', headers: auth(editorToken), json: { ticket_price: 120 } });
    expect(patched.body.doc.data).toMatchObject({ title: 'Launch', ticket_price: 120 });
  });

  it('escapes LIKE wildcards in contains on both engines', async () => {
    await call(POST, '/api/ext/events', { method: 'POST', headers: auth(editorToken), json: { slug: 'pct', status: 'published', title: '100% off_now', code: 'P1' } });
    expect((await call(GET, '/api/ext/events?where[title][contains]=%25%20off_')).body.docs.map((d: any) => d.slug)).toEqual(['pct']);
    expect((await call(GET, '/api/ext/events?where[title][contains]=_')).body.docs.map((d: any) => d.slug)).toEqual(['pct']);
    await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'pct', status: 'published', title: '50% sale' } });
    expect((await call(GET, '/api/ext/properties?where[title][contains]=%25')).body.docs.map((d: any) => d.slug)).toEqual(['pct']);
  });
});

describe('RBAC and anonymous reads', () => {
  it('fails closed with 403 on every verb for missing or malformed rbacRules', async () => {
    const created = await h.payload.create({ collection: '_custom_schemas', data: { slug: 'broken', label: 'Broken', status: 'published', rbacRules: { read: 'public' }, fields: [] }, overrideAccess: true, context: { viaSchemaLifecycle: true } }).catch(() => null);
    if (!created) {
      await executeRawSql(h.payload, `INSERT INTO "custom_schemas" ("slug","label","storage_engine","owner_kind","fields","rbac_rules","status","schema_version") VALUES ('broken','Broken','jsonb','user','[]','{"read":"public"}','published',1)`);
    }
    for (const [handler, method, path] of [[GET, 'GET', '/api/ext/broken'], [POST, 'POST', '/api/ext/broken'], [PATCH, 'PATCH', '/api/ext/broken/x'], [DELETE, 'DELETE', '/api/ext/broken/x']] as const) {
      const res = await call(handler, path, { method, headers: auth(superToken), ...(method === 'POST' || method === 'PATCH' ? { json: { slug: 'x' } } : {}) });
      expect(res.status, method).toBe(403);
    }
  });

  it('requires published schema and entry for anonymous reads, with no Set-Cookie and no-store', async () => {
    await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'drafty', title: 'Drafty' } });
    const list = await call(GET, '/api/ext/properties?where[status][equals]=draft');
    expect(list.body.docs).toEqual([]);
    expect(list.headers.get('set-cookie')).toBeNull();
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect((await call(GET, '/api/ext/properties/drafty')).status).toBe(404);
    expect((await call(GET, '/api/ext/properties/villa')).status).toBe(200);
    const editorList = await call(GET, '/api/ext/properties?where[status][equals]=draft', { headers: auth(editorToken) });
    expect(editorList.body.docs.map((d: any) => d.slug)).toContain('drafty');
    expect(editorList.headers.get('cache-control')).toBe('private, no-store');
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(memberToken), json: { slug: 'm', title: 'M' } })).status).toBe(403);
  });

  it('allows explicit public create with the 1 MB cap and 30/60s rate limit', async () => {
    await publishSchema(h.payload, {
      definition: { slug: 'leads', label: 'Leads', rbacRules: { read: 'editor', create: 'public', update: 'editor', delete: 'editor' }, fields: [{ name: 'email', type: 'text', required: true, validation: { format: 'email' } }] },
    });
    expect((await call(POST, '/api/ext/leads', { method: 'POST', json: { slug: 'lead-1', email: 'nope' } })).status).toBe(400);
    const ok = await call(POST, '/api/ext/leads', { method: 'POST', json: { slug: 'lead-1', email: 'a@b.co' } });
    expect(ok.status).toBe(201);
    expect(ok.body.doc.status).toBe('draft');
    expect((await call(POST, '/api/ext/leads', { method: 'POST', json: { slug: 'lead-2', email: 'a@b.co', status: 'published' } })).status).toBe(400);
    expect((await call(POST, '/api/ext/leads', { method: 'POST', body: JSON.stringify({ slug: 'big', email: 'x'.repeat(MAX_EXT_BODY_BYTES) }), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    setExtPublicCreateRateLimiter({ max: 3, windowMs: 60_000 });
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 4; i++) {
      const r = await call(POST, '/api/ext/leads', { method: 'POST', json: { slug: `burst-${i}`, email: 'a@b.co' } });
      statuses.push(r.status);
      if (r.status === 429) retryAfter = r.headers.get('retry-after');
    }
    expect(statuses).toEqual([201, 201, 201, 429]);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    expect((await call(GET, '/api/ext/leads')).status).toBe(401);
  });
});

describe('request shape', () => {
  it('rejects server-owned fields, bad status transitions and bad selectors', async () => {
    for (const json of [{ slug: 's1', title: 'T1', id: 5 }, { slug: 's2', title: 'T2', createdAt: 'x' }, { slug: 's3', title: 'T3', aiBatchId: 'b' }, { slug: 's4', title: 'T4', schemaSlug: 'x' }, { slug: 's5', title: 'T5', status: 'live' }]) {
      expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json })).status, JSON.stringify(json)).toBe(400);
    }
    await call(DELETE, '/api/ext/properties/villa?soft=true', { method: 'DELETE', headers: auth(editorToken) });
    expect((await call(PATCH, '/api/ext/properties/villa', { method: 'PATCH', headers: auth(editorToken), json: { status: 'published' } })).status).toBe(400);
    expect((await call(GET, '/api/ext/properties/villa?by=name', { headers: auth(editorToken) })).status).toBe(400);
    expect((await call(GET, '/api/ext/properties/villa?select=aiBatchId', { headers: auth(editorToken) })).status).toBe(400);
    expect((await call(GET, '/api/ext/properties/villa?select=__proto__', { headers: auth(editorToken) })).status).toBe(400);
    expect((await call(GET, '/api/ext/properties/%E0%A4%A', { headers: auth(editorToken) })).status).toBe(400);
    expect((await call(POST, '/api/ext/properties/villa', { method: 'POST', headers: auth(editorToken), json: {} })).status).toBe(405);
    expect((await call(GET, '/api/ext/missing')).status).toBe(404);
    expect((await call(GET, '/api/ext/a/b/c')).status).toBe(404);
    expect(resolveTargetSelector('42', null)).toMatchObject({ by: 'id' });
    expect(resolveTargetSelector('my-slug', null)).toMatchObject({ by: 'slug' });
    expect(resolveTargetSelector('123e4567-e89b-12d3-a456-426614174000', null).by).toBe('id');
    expect(() => resolveTargetSelector('../x', null)).toThrow(ExtQueryError);
  });

  it('returns 404 for archived schemas and fails closed for unregistered engines', async () => {
    await publishSchema(h.payload, { definition: { slug: 'old-stuff', label: 'Old', rbacRules: propertiesDef.rbacRules, fields: [] } });
    await executeRawSql(h.payload, `UPDATE "custom_schemas" SET "status" = 'archived' WHERE "slug" = 'old-stuff'`);
    expect((await call(GET, '/api/ext/old-stuff', { headers: auth(editorToken) })).status).toBe(404);
    registerStorageEngineDriver({ ...tableStorageEngineDriver, id: 'temp-engine', requiresDdl: false, provision: async () => [], evolve: async () => [], archive: async () => [] });
    await publishSchema(h.payload, { definition: { slug: 'temp-thing', label: 'Temp', storageEngine: 'temp-engine', rbacRules: propertiesDef.rbacRules, fields: [] } });
    const { resetStorageEngineRegistry } = await import('@/lib/schemas/storageRegistry');
    resetStorageEngineRegistry();
    expect((await call(GET, '/api/ext/temp-thing', { headers: auth(editorToken) })).status).toBe(409);
  });
});

describe('CSRF, quiesce and purge', () => {
  it('requires same-origin for cookie writes and accepts Bearer/JWT without Origin', async () => {
    const cookie = { cookie: `payload-token=${editorToken}` };
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: cookie, json: { slug: 'c1', title: 'C1' } })).status).toBe(403);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: { ...cookie, origin: 'https://evil.example' }, json: { slug: 'c2', title: 'C2' } })).status).toBe(403);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: { ...cookie, origin: BASE, 'sec-fetch-site': 'cross-site' }, json: { slug: 'c3', title: 'C3' } })).status).toBe(403);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: { ...cookie, origin: BASE }, json: { slug: 'c4', title: 'C4' } })).status).toBe(201);
    expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: { authorization: `Bearer ${editorToken}` }, json: { slug: 'c5', title: 'C5' } })).status).toBe(201);
  });

  it('returns 503 while quiescing', async () => {
    setQuiescing(true);
    try {
      expect((await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'q1', title: 'Q1' } })).status).toBe(503);
    } finally {
      setQuiescing(false);
    }
  });

  it('purges old and new URLs plus the listing, with version_bump on rename, and reports purge failures', async () => {
    const created = await call(POST, '/api/ext/properties', { method: 'POST', headers: auth(editorToken), json: { slug: 'p-old', status: 'published', title: 'Purge' } });
    expect(dispatch.mock.calls[0][0]).toMatchObject({ mode: 'url', paths: ['/properties', '/properties/p-old'] });
    dispatch.mockClear();
    (globalThis as any).__purgeResult = { delivered: false, skipped: false, attempts: 3, reason: 'HTTP 502' };
    const renamed = await call(PATCH, `/api/ext/properties/${created.body.doc.id}?by=id`, { method: 'PATCH', headers: auth(editorToken), json: { slug: 'p-new' } });
    expect(renamed.status).toBe(200);
    expect(renamed.headers.get('x-gateway-purge-error')).toContain('HTTP 502');
    expect(dispatch.mock.calls.map(([o]) => o.mode)).toEqual(['url', 'version_bump']);
    expect(dispatch.mock.calls[0][0].paths).toEqual(['/properties', '/properties/p-old', '/properties/p-new']);
    expect((await call(GET, '/api/ext/properties/p-new', { headers: auth(editorToken) })).status).toBe(200);
  });
});

describe('Feature: v1-m4, Property 11: the query allowlist rejects everything outside it', () => {
  it('accepts only declared or system fields, allowed operators and at most 20 predicates', () => {
    const schema = { fields: [{ name: 'title', type: 'text', liveSlotPublic: false }, { name: 'price', type: 'number', liveSlotPublic: false }] };
    const r = rng(11);
    const fields = ['title', 'price', 'id', 'slug', 'status', 'createdAt', 'updatedAt', 'aiBatchId', '__proto__', 'constructor', 'unknown', 'data.title', 'title;--'];
    const ops = ['equals', 'greater_than', 'less_than', 'contains', 'like', 'in', 'not_equals', 'exists'];
    const allowedFields = new Set(['title', 'price', 'id', 'slug', 'status', 'createdAt', 'updatedAt', 'data.title']);
    const allowedOps = new Set(['equals', 'greater_than', 'less_than', 'contains']);
    for (let i = 0; i < 200; i++) {
      const n = 1 + Math.floor(r() * 24);
      const params = new URLSearchParams();
      let expectOk = n <= 20;
      for (let j = 0; j < n; j++) {
        const field = fields[Math.floor(r() * fields.length)] as string;
        const op = ops[Math.floor(r() * ops.length)] as string;
        const value = field.includes('price') && op !== 'contains' ? '5' : field === 'status' && op !== 'contains' ? 'draft' : 'v';
        params.append(`where[${field}][${op}]`, value);
        if (!allowedFields.has(field) || !allowedOps.has(op)) expectOk = false;
      }
      let ok = true;
      try {
        parseExtListQueryParams(params, schema);
      } catch (e) {
        expect(e).toBeInstanceOf(ExtQueryError);
        expect((e as ExtQueryError).status).toBe(400);
        ok = false;
      }
      expect(ok).toBe(expectOk);
    }
    expect(() => parseExtListQueryParams(new URLSearchParams('limit=101'), schema)).toThrow(ExtQueryError);
    expect(() => parseExtListQueryParams(new URLSearchParams('page=0'), schema)).toThrow(ExtQueryError);
  });
});
