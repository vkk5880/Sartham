/**
 * V2-M7 integration (5.1 c): locales through the real publish route and the real `/api/ext` route handlers on a
 * SQLite Payload. Schemas are published the way the schema builder publishes them (route body with
 * defaultLocale/supportedLocales), then driven through Door 2 on both storage engines. The raw storage, the
 * unique ledger, the purge batch and the LiveSlot read are checked underneath, and the two engines must agree.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ headers: new Headers() }));
const dispatch = vi.hoisted(() => vi.fn());

vi.mock('next/headers', () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    dispatchGatewayPurge: async (options: unknown) => {
      dispatch(options);
      return { delivered: false, skipped: true, attempts: 0, payload: options };
    },
  };
});

import { DELETE, GET, PATCH, POST, PUT, resetExtPublicCreateRateLimiter } from '@/app/api/ext/[...slug]/route';
import { POST as publishRoute } from '@/app/(payload)/api/admin/schemas/publish/route';
import { resolveCustomEntryLiveSlots } from '@/lib/schemas/liveSlotResolver';
import { executeRawSql, introspectTableColumns } from '@/lib/schemas/migrationRunner';
import { findSchemaBySlug } from '@/lib/schemas/schemaLifecycle';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const BASE = 'http://cms.test';
const PASSWORD = 'Passw0rd!long-enough';
let h: PayloadHarness;
let editorToken = '';
let adminToken = '';

type Handler = (req: Request, ctx: { params: Promise<{ slug?: string[] }> }) => Promise<Response>;
interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

async function call(handler: Handler, path: string, init: RequestInit & { json?: unknown } = {}): Promise<Reply> {
  const url = new URL(path, BASE);
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const slug = url.pathname.replace(/^\/api\/ext\//, '').split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  const res = await handler(new Request(url, { ...init, headers, body }), { params: Promise.resolve({ slug }) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

const editor = (extra: Record<string, string> = {}) => ({ authorization: `JWT ${editorToken}`, ...extra });

async function publish(schema: Record<string, unknown>): Promise<Reply> {
  state.headers = new Headers({ authorization: `JWT ${adminToken}` });
  const res = await publishRoute(
    new Request(`${BASE}/api/admin/schemas/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `JWT ${adminToken}` },
      body: JSON.stringify({ schema }),
    }),
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const rbac = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };
const localizedFields = [
  { name: 'title', type: 'text', required: true, localized: true, liveSlotPublic: true, validation: { unique: true } },
  { name: 'summary', type: 'text', localized: true },
  { name: 'sku', type: 'text', validation: { unique: true } },
  { name: 'price', type: 'number' },
];

const slugsOf = (r: Reply) => r.body.docs.map((d: any) => d.slug);
const scrub = (value: any): any => {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !['id', 'createdAt', 'updatedAt'].includes(k)).map(([k, v]) => [k, scrub(v)]));
  }
  return value;
};

const transcripts: Record<string, Record<string, unknown>> = { jsonb: {}, table: {} };

beforeAll(async () => {
  h = await bootPayload('cms-v2m7-loc-');
  const admin = await createUser(h.payload, ['superadmin']);
  const ed = await createUser(h.payload, ['editor']);
  adminToken = (await h.payload.login({ collection: 'users', data: { email: admin.email, password: PASSWORD } })).token as string;
  editorToken = (await h.payload.login({ collection: 'users', data: { email: ed.email, password: PASSWORD } })).token as string;
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

beforeEach(() => {
  dispatch.mockClear();
  resetExtPublicCreateRateLimiter();
});

describe.each([
  ['articles', 'jsonb'],
  ['notes', 'table'],
] as const)('publish route -> Door 2 on %s (%s engine)', (slug, engine) => {
  const url = (q = '') => `/api/ext/${slug}${q}`;
  const record = (label: string, reply: Reply) => {
    transcripts[engine]![label] = {
      status: reply.status,
      locale: reply.headers.get('x-resolved-locale'),
      vary: reply.headers.get('vary'),
      body: scrub(reply.body),
    };
  };
  let firstId: number | string;

  it('publishes locale settings from the builder body, canonicalized, and stores them', async () => {
    const res = await publish({ slug, label: slug, singularLabel: 'Entry', storageEngine: engine, rbacRules: rbac, fields: localizedFields, defaultLocale: 'en', supportedLocales: ['en', 'fr', 'pt-br'] });
    expect(res.status).toBe(201);
    expect(res.body.schema.defaultLocale).toBe('en');
    expect(res.body.schema.supportedLocales).toEqual(['en', 'fr', 'pt-BR']);
    expect(res.body.schema.fields.find((f: any) => f.name === 'title').localized).toBe(true);
    expect(res.body.schema.fields.find((f: any) => f.name === 'price').localized).toBeUndefined();
    expect(res.body.door2Url).toBe(`/api/ext/${slug}`);
    const stored = await findSchemaBySlug(h.payload, slug);
    expect(stored?.defaultLocale).toBe('en');
    expect(stored?.supportedLocales).toEqual(['en', 'fr', 'pt-BR']);
    const columns = engine === 'table' ? await introspectTableColumns(h.payload, `ext_${slug}`) : [];
    if (engine === 'table') expect(columns).toContain('_translations');
  });

  it('rejects invalid locale settings with a 400 and stores nothing', async () => {
    for (const bad of [
      { defaultLocale: 'de', supportedLocales: ['en', 'fr'] },
      { defaultLocale: 'en', supportedLocales: ['en', 'EN'] },
      { defaultLocale: '../x', supportedLocales: ['en'] },
    ]) {
      const res = await publish({ slug: `${slug}_bad`, label: 'Bad', storageEngine: engine, rbacRules: rbac, fields: localizedFields, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await findSchemaBySlug(h.payload, `${slug}_bad`)).toBeNull();
    const relation = await publish({ slug: `${slug}_rel`, label: 'Rel', storageEngine: engine, rbacRules: rbac, fields: [{ name: 'author', type: 'relationship', relationTo: 'users', localized: true }], defaultLocale: 'en', supportedLocales: ['en', 'fr'] });
    expect(relation.status).toBe(400);
  });

  it('creates in the default locale only, ignoring Accept-Language on writes', async () => {
    const created = await call(POST, url(), { method: 'POST', headers: editor({ 'accept-language': 'fr' }), json: { slug: 'a-1', status: 'published', title: 'Hello', summary: 'World', sku: 'S1', price: 10 } });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-resolved-locale')).toBe('en');
    expect(created.body.doc.data).toMatchObject({ title: 'Hello', summary: 'World', sku: 'S1', price: 10 });
    firstId = created.body.doc.id;
    record('create', created);
    for (const q of ['?locale=fr', '?locale=pt-br', '?locale=de', '?locale=all', '?locale=../etc', '?fallback=false']) {
      const bad = await call(POST, url(q), { method: 'POST', headers: editor(), json: { slug: 'bad', title: 'Bad' } });
      expect(bad.status, q).toBe(400);
    }
    expect((await call(GET, url('/bad'))).status).toBe(404);
  });

  it('writes translations only for non-default locales and keeps default values in the base store', async () => {
    const fr = await call(PATCH, `/api/ext/${slug}/${firstId}?by=id&locale=fr`, { method: 'PATCH', headers: editor(), json: { title: 'Bonjour' } });
    expect(fr.status).toBe(200);
    expect(fr.headers.get('x-resolved-locale')).toBe('fr');
    const pt = await call(PATCH, `/api/ext/${slug}/a-1?by=slug&locale=pt-br`, { method: 'PATCH', headers: editor(), json: { title: 'Olá', summary: 'Mundo' } });
    expect(pt.status).toBe(200);
    expect(pt.headers.get('x-resolved-locale')).toBe('pt-BR');
    record('patch-pt', pt);
    // Accept-Language on a write is ignored: this PATCH lands in the default locale
    const ignored = await call(PATCH, `/api/ext/${slug}/a-1?by=slug`, { method: 'PATCH', headers: editor({ 'accept-language': 'fr' }), json: { price: 11 } });
    expect(ignored.status).toBe(200);
    expect(ignored.headers.get('x-resolved-locale')).toBe('en');

    const raw =
      engine === 'jsonb'
        ? (await executeRawSql(h.payload, 'SELECT "translations" AS t, "data" AS d FROM "custom_entries" WHERE "schema_slug" = ? AND "slug" = ?', [slug, 'a-1'])).rows[0]!
        : (await executeRawSql(h.payload, 'SELECT "_translations" AS t, "title" AS d, "price" AS p FROM "ext_notes" WHERE "slug" = ?', ['a-1'])).rows[0]!;
    expect(JSON.parse(String(raw.t))).toEqual({ fr: { title: 'Bonjour' }, 'pt-BR': { title: 'Olá', summary: 'Mundo' } });
    expect(String(raw.d)).toContain('Hello');
    expect(String(raw.d)).not.toContain('Bonjour');
    if (engine === 'jsonb') expect(JSON.parse(String(raw.d))).toMatchObject({ title: 'Hello', summary: 'World', price: 11 });
    else expect(Number(raw.p)).toBe(11);
  });

  it('keeps the default-locale value readable through the LiveSlot resolver after a translation write', async () => {
    const table = engine === 'table' ? `ext_${slug}` : slug;
    const values = await resolveCustomEntryLiveSlots(h.payload, [`${table}:title:a-1`, `${table}:title:${firstId}`]);
    expect(values).toEqual({ [`${table}:title:a-1`]: 'Hello', [`${table}:title:${firstId}`]: 'Hello' });
  });

  it('reads by ?locale, Accept-Language and the default, with the headers on every GET', async () => {
    const one = async (q: string, headers: Record<string, string> = {}) => call(GET, url(`/a-1${q}`), { headers });
    expect((await one('?locale=fr')).body.doc.data).toMatchObject({ title: 'Bonjour', summary: 'World', sku: 'S1', price: 11 });
    expect((await one('?locale=pt-br')).body.doc.data).toMatchObject({ title: 'Olá', summary: 'Mundo' });
    expect((await one('')).body.doc.data.title).toBe('Hello');
    expect((await one('?locale=en')).body.doc.data.title).toBe('Hello');
    const accept = await one('', { 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.5' });
    expect(accept.body.doc.data.title).toBe('Bonjour');
    expect(accept.headers.get('x-resolved-locale')).toBe('fr');
    expect(accept.headers.get('vary')).toContain('Accept-Language');
    const prefix = await one('', { 'accept-language': 'pt;q=0.8, de' });
    expect(prefix.body.doc.data.title).toBe('Olá');
    expect(prefix.headers.get('x-resolved-locale')).toBe('pt-BR');
    const query = await one('?locale=en', { 'accept-language': 'fr' });
    expect(query.body.doc.data.title).toBe('Hello');
    expect((await one('', { 'accept-language': 'de, ja' })).body.doc.data.title).toBe('Hello');
    expect((await one('', { 'accept-language': ';;;q=,,*' })).headers.get('x-resolved-locale')).toBe('en');
    for (const q of ['?locale=de', '?locale=../etc', '?locale=', '?locale=fr;x']) expect((await one(q)).status, q).toBe(400);
    const list = await call(GET, url('?locale=fr'));
    expect(list.body.docs[0].data.title).toBe('Bonjour');
    expect(list.headers.get('x-resolved-locale')).toBe('fr');
    expect(list.headers.get('vary')).toContain('Accept-Language');
    record('get-fr', await one('?locale=fr'));
    record('get-accept', accept);
  });

  it('answers ?locale=all with the default values plus the filtered translations, on GET only', async () => {
    const all = await call(GET, url('/a-1?locale=all'));
    expect(all.status).toBe(200);
    expect(all.body.doc.data).toMatchObject({ title: 'Hello', summary: 'World' });
    expect(all.body.doc.translations).toEqual({ fr: { title: 'Bonjour' }, 'pt-BR': { title: 'Olá', summary: 'Mundo' } });
    const selected = await call(GET, url('/a-1?locale=all&select=title,sku'));
    expect(selected.body.doc.translations).toEqual({ fr: { title: 'Bonjour' }, 'pt-BR': { title: 'Olá' } });
    expect(Object.keys(selected.body.doc.data).sort()).toEqual(['sku', 'title']);
    expect((await call(GET, url('?locale=all'))).body.docs[0].translations).toHaveProperty('fr');
    expect((await call(PATCH, url('/a-1?by=slug&locale=all'), { method: 'PATCH', headers: editor(), json: { title: 'X' } })).status).toBe(400);
    expect((await call(PUT, url('/a-1?by=slug&locale=all'), { method: 'PUT', headers: editor(), json: { title: 'X' } })).status).toBe(400);
    expect((await call(DELETE, url('/a-1?by=slug&locale=all'), { method: 'DELETE', headers: editor() })).status).toBe(400);
    record('get-all', all);
  });

  it('applies where and sort to the effective value of the resolved locale', async () => {
    for (const [s, title, fr] of [['zebra', 'Zebra', null], ['apple', 'Apple', 'Zeta'], ['mango', 'Mango', 'Alpha']] as const) {
      expect((await call(POST, url(), { method: 'POST', headers: editor(), json: { slug: s, status: 'published', title, sku: `sku-${s}` } })).status).toBe(201);
      if (fr) expect((await call(PATCH, `/api/ext/${slug}/${s}?by=slug&locale=fr`, { method: 'PATCH', headers: editor(), json: { title: fr } })).status).toBe(200);
    }
    const q = async (query: string, headers: Record<string, string> = {}) => slugsOf(await call(GET, url(query), { headers }));
    expect(await q('?locale=fr&where[title][equals]=Bonjour')).toEqual(['a-1']);
    expect(await q('?locale=en&where[title][equals]=Bonjour')).toEqual([]);
    expect(await q('?where[title][equals]=Hello')).toEqual(['a-1']);
    expect(await q('?locale=fr&where[title][equals]=Hello')).toEqual([]);
    expect(await q('?locale=fr&where[title][equals]=Zebra')).toEqual(['zebra']);
    expect(await q('?locale=fr&fallback=false&where[title][equals]=Zebra')).toEqual([]);
    expect(await q('?locale=pt-br&where[title][equals]=Ol%C3%A1')).toEqual(['a-1']);
    expect(await q('?sort=title&locale=en')).toEqual(['apple', 'a-1', 'mango', 'zebra']);
    expect(await q('?sort=title&locale=fr')).toEqual(['mango', 'a-1', 'zebra', 'apple']);
    expect(await q('?sort=-title&locale=fr')).toEqual(['apple', 'zebra', 'a-1', 'mango']);
    expect(await q('?sort=title', { 'accept-language': 'fr' })).toEqual(['mango', 'a-1', 'zebra', 'apple']);
    expect(await q('?locale=fr&where[price][equals]=11')).toEqual(['a-1']);
    transcripts[engine]!.sortFr = await q('?sort=title&locale=fr');
    transcripts[engine]!.sortEn = await q('?sort=title&locale=en');
  });

  it('enforces localized unique values per locale and non-localized ones across locales', async () => {
    const statuses: number[] = [];
    const track = async (r: Promise<Reply>) => (statuses.push((await r).status), statuses.at(-1));
    expect(await track(call(POST, url(), { method: 'POST', headers: editor(), json: { slug: 'dup-en', title: 'Hello', sku: 'D1' } }))).toBe(409);
    expect(await track(call(POST, url(), { method: 'POST', headers: editor(), json: { slug: 'dup-sku', title: 'Other', sku: 'S1' } }))).toBe(409);
    expect(await track(call(POST, url(), { method: 'POST', headers: editor(), json: { slug: 'gamma', title: 'Gamma', sku: 'G1' } }))).toBe(201);
    const patchFr = (title: string) => call(PATCH, `/api/ext/${slug}/gamma?by=slug&locale=fr`, { method: 'PATCH', headers: editor(), json: { title } });
    expect(await track(patchFr('Bonjour'))).toBe(409);
    expect(await track(patchFr('Hello'))).toBe(200);
    expect(await track(call(PATCH, url('/gamma?by=slug'), { method: 'PATCH', headers: editor(), json: { title: 'Hello' } }))).toBe(409);
    expect(await track(call(PATCH, url('/gamma?by=slug'), { method: 'PATCH', headers: editor(), json: { sku: 'S1' } }))).toBe(409);
    expect(await track(patchFr('Gamma-fr'))).toBe(200);
    const rows = await executeRawSql(h.payload, 'SELECT "locale", "field_name" FROM "custom_entry_unique_keys" WHERE "schema_slug" = ? ORDER BY "locale", "field_name"', [slug]);
    const pairs = rows.rows.map((r) => `${r.locale}:${r.field_name}`);
    expect(pairs).toEqual(expect.arrayContaining(['en:title', 'fr:title', 'pt-BR:title']));
    expect(pairs).not.toContain('*:title');
    // the table engine keeps its own global unique index for the non-localized field
    expect(pairs.includes('*:sku')).toBe(engine === 'jsonb');
    expect(statuses).toEqual([409, 409, 201, 409, 200, 409, 409, 200]);
    transcripts[engine]!.uniqueStatuses = statuses;
  });

  it('purges the locale-prefixed path of each touched locale in the same batch', async () => {
    dispatch.mockClear();
    await call(POST, url(), { method: 'POST', headers: editor(), json: { slug: 'purge-me', status: 'published', title: 'Purge', sku: 'P1' } });
    const created = dispatch.mock.calls.map((c) => c[0]).find((o) => o.mode === 'url');
    expect(created.paths).toEqual(expect.arrayContaining([`/${slug}`, `/${slug}/purge-me`, `/en/${slug}/purge-me`]));
    expect(created.paths).not.toContain(`/fr/${slug}/purge-me`);
    dispatch.mockClear();
    await call(PATCH, url('/purge-me?by=slug&locale=pt-br'), { method: 'PATCH', headers: editor(), json: { title: 'Purgar' } });
    const patched = dispatch.mock.calls.map((c) => c[0]).filter((o) => o.mode === 'url');
    expect(patched).toHaveLength(1);
    expect(patched[0].paths).toEqual(expect.arrayContaining([`/${slug}/purge-me`, `/pt-BR/${slug}/purge-me`]));
    expect(patched[0].paths).not.toContain(`/en/${slug}/purge-me`);
  });

  it('sends X-Resolved-Locale on every verb and Vary only on reads', async () => {
    const put = await call(PUT, url('/purge-me?by=slug&locale=fr'), { method: 'PUT', headers: editor(), json: { summary: 'Nouveau' } });
    expect(put.status).toBe(200);
    expect(put.headers.get('x-resolved-locale')).toBe('fr');
    expect((await call(GET, url('/purge-me?locale=all'))).body.doc.translations).toEqual({ fr: { summary: 'Nouveau' }, 'pt-BR': { title: 'Purgar' } });
    const soft = await call(DELETE, url('/purge-me?by=slug&soft=true'), { method: 'DELETE', headers: editor() });
    expect(soft.status).toBe(200);
    expect(soft.headers.get('x-resolved-locale'), 'DELETE (soft) is a write').toBe('en');
    const hard = await call(DELETE, url('/purge-me?by=slug'), { method: 'DELETE', headers: editor() });
    expect(hard.status).toBe(200);
    expect(hard.headers.get('x-resolved-locale'), 'DELETE (hard) is a write').toBe('en');
    expect((await call(DELETE, url('/gamma?by=slug&locale=de'), { method: 'DELETE', headers: editor() })).status).toBe(400);
  });

  it('releases the ledger keys of every locale when an entry is deleted', async () => {
    const before = (await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "custom_entry_unique_keys" WHERE "schema_slug" = ? AND "field_name" = ?', [slug, 'title'])).rows[0]!.n;
    expect((await call(DELETE, url('/gamma?by=slug'), { method: 'DELETE', headers: editor() })).status).toBe(200);
    const after = (await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "custom_entry_unique_keys" WHERE "schema_slug" = ? AND "field_name" = ?', [slug, 'title'])).rows[0]!.n;
    expect(Number(before) - Number(after)).toBe(2);
    expect((await call(POST, url(), { method: 'POST', headers: editor(), json: { slug: 'gamma-2', title: 'Gamma', sku: 'G1' } })).status).toBe(201);
    expect((await call(PATCH, url('/gamma-2?by=slug&locale=fr'), { method: 'PATCH', headers: editor(), json: { title: 'Gamma-fr' } })).status).toBe(200);
  });

  it('accepts a locale added by a republish without a restart, and keeps existing translations', async () => {
    expect((await call(PATCH, url('/a-1?by=slug&locale=es'), { method: 'PATCH', headers: editor(), json: { title: 'Hola' } })).status).toBe(400);
    const res = await publish({ slug, label: slug, singularLabel: 'Entry', storageEngine: engine, rbacRules: rbac, fields: localizedFields, defaultLocale: 'en', supportedLocales: ['en', 'fr', 'pt-br', 'es'], expectedSchemaVersion: undefined });
    expect([200, 201]).toContain(res.status);
    expect(res.body.schema.supportedLocales).toEqual(['en', 'fr', 'pt-BR', 'es']);
    const es = await call(PATCH, url('/a-1?by=slug&locale=es'), { method: 'PATCH', headers: editor(), json: { title: 'Hola' } });
    expect(es.status).toBe(200);
    expect(es.headers.get('x-resolved-locale')).toBe('es');
    expect((await call(GET, url('/a-1?locale=all'))).body.doc.translations).toEqual({ fr: { title: 'Bonjour' }, 'pt-BR': { title: 'Olá', summary: 'Mundo' }, es: { title: 'Hola' } });
    expect((await call(GET, url('/a-1?locale=fr'))).body.doc.data.title).toBe('Bonjour');
  });
});

describe('both engines behave the same', () => {
  it('returns identical statuses, headers and bodies for the same script', () => {
    expect(Object.keys(transcripts.jsonb!).length).toBeGreaterThan(5);
    expect(transcripts.table).toEqual(transcripts.jsonb);
  });
});

describe('V1 and single-locale schemas stay unchanged', () => {
  it('publishes a V1 schema without locale keys and serves it with no locale headers', async () => {
    const res = await publish({ slug: 'plain', label: 'Plain', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'title', type: 'text', required: true }] });
    expect(res.status).toBe(201);
    expect('defaultLocale' in res.body.schema && res.body.schema.defaultLocale != null).toBe(false);
    expect('supportedLocales' in res.body.schema && res.body.schema.supportedLocales != null).toBe(false);
    const created = await call(POST, '/api/ext/plain', { method: 'POST', headers: editor(), json: { slug: 'p-1', status: 'published', title: 'Plain' } });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-resolved-locale')).toBeNull();
    expect(created.headers.get('vary')).toBeNull();
    expect(Object.keys(created.body)).toEqual(['doc']);
    expect(Object.keys(created.body.doc).sort()).toEqual(['createdAt', 'data', 'id', 'slug', 'status', 'updatedAt']);
    const one = await call(GET, '/api/ext/plain/p-1', { headers: { 'accept-language': 'fr' } });
    expect(one.headers.get('x-resolved-locale')).toBeNull();
    expect(one.headers.get('vary')).toBeNull();
    expect(one.body.doc.data).toEqual({ title: 'Plain' });
    const list = await call(GET, '/api/ext/plain');
    expect(Object.keys(list.body).sort()).toEqual(['docs', 'limit', 'page', 'totalDocs', 'totalPages']);
    expect((await call(GET, '/api/ext/plain?locale=en')).status).toBe(200);
    expect((await call(GET, '/api/ext/plain?locale=de')).status).toBe(400);
    const stored = await executeRawSql(h.payload, 'SELECT "translations" AS t FROM "custom_entries" WHERE "schema_slug" = ?', ['plain']);
    expect(stored.rows[0]!.t).toBeNull();
    dispatch.mockClear();
    await call(PATCH, '/api/ext/plain/p-1?by=slug', { method: 'PATCH', headers: editor(), json: { title: 'Plain 2' } });
    const urlCall = dispatch.mock.calls.map((c) => c[0]).find((o) => o.mode === 'url');
    expect([...urlCall.paths].sort()).toEqual(['/plain', '/plain/p-1']);
  });

  it('keeps a V1 table schema free of the translations column', async () => {
    const res = await publish({ slug: 'plain_table', label: 'Plain table', storageEngine: 'table', rbacRules: rbac, fields: [{ name: 'title', type: 'text' }] });
    expect(res.status).toBe(201);
    expect(await introspectTableColumns(h.payload, 'ext_plain_table')).not.toContain('_translations');
  });

  it.each(['jsonb', 'table'] as const)('serves a single-locale localized %s schema with the V1 body and no headers', async (engine) => {
    const slug = `solo_${engine}`;
    const res = await publish({ slug, label: 'Solo', storageEngine: engine, rbacRules: rbac, fields: [{ name: 'title', type: 'text', localized: true }], defaultLocale: 'en', supportedLocales: ['en'] });
    expect(res.status).toBe(201);
    const created = await call(POST, `/api/ext/${slug}`, { method: 'POST', headers: editor(), json: { slug: 's-1', status: 'published', title: 'Solo' } });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-resolved-locale')).toBeNull();
    const one = await call(GET, `/api/ext/${slug}/s-1`, { headers: { 'accept-language': 'fr' } });
    expect(one.headers.get('x-resolved-locale')).toBeNull();
    expect(one.headers.get('vary')).toBeNull();
    expect(one.body.doc.data.title).toBe('Solo');
    expect((await call(GET, `/api/ext/${slug}/s-1?locale=fr`)).status).toBe(400);
  });
});
