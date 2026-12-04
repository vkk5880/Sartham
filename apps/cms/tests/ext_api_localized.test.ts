import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    dispatchGatewayPurge: async (options: any) => {
      dispatch(options);
      return { delivered: false, skipped: true, attempts: 0, payload: options };
    },
  };
});

import { DELETE, GET, PATCH, POST, PUT, resetExtPublicCreateRateLimiter } from '@/app/api/ext/[...slug]/route';
import {
  generateAddTranslationsColumnSQL,
  generateCreateIndexSQL,
  generateCreateTableSQL,
  generateDropObsoleteLocalizedUniqueIndexSQL,
  LOCALE_TRANSLATIONS_COLUMN,
} from '@/lib/schemas/ddl';
import { ExtQueryError, resolveExtRequestLocale } from '@/lib/schemas/extQueryExecutor';
import { executeRawSql, introspectTableColumns, provisionSchemaStorage } from '@/lib/schemas/migrationRunner';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import { schemaCompiler } from '@/lib/schemas/validator';

const BASE = 'http://cms.test';
let h: PayloadHarness;
let editorToken: string;

type Handler = (req: Request, ctx: { params: Promise<{ slug?: string[] }> }) => Promise<Response>;
async function call(handler: Handler, path: string, init: RequestInit & { json?: unknown } = {}) {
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
const auth = () => ({ authorization: `JWT ${editorToken}` });
const rbac = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };
const localizedFields = [
  { name: 'title', type: 'text', required: true, localized: true, validation: { unique: true } },
  { name: 'summary', type: 'text', localized: true },
  { name: 'sku', type: 'text', validation: { unique: true } },
  { name: 'price', type: 'number' },
];

async function setLocales(slug: string, defaultLocale: string, supportedLocales: string[]) {
  const found = await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: slug } }, limit: 1, overrideAccess: true });
  await h.payload.update({ collection: '_custom_schemas', id: found.docs[0].id, data: { defaultLocale, supportedLocales }, overrideAccess: true, context: { viaSchemaLifecycle: true } });
}

beforeAll(async () => {
  h = await bootPayload('cms-m7-ext-locale-');
  const user = await createUser(h.payload, ['editor']);
  editorToken = (await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } })).token as string;
  for (const [slug, engine] of [['articles', 'jsonb'], ['notes', 'table']] as const) {
    await publishSchema(h.payload, { definition: { slug, label: slug, storageEngine: engine, rbacRules: rbac, fields: localizedFields } });
    await setLocales(slug, 'en', ['en', 'fr']);
  }
  await publishSchema(h.payload, {
    definition: { slug: 'plain', label: 'Plain', rbacRules: rbac, fields: [{ name: 'title', type: 'text', required: true }] },
  });
}, 120_000);
afterAll(async () => {
  await h?.cleanup();
});
beforeEach(() => {
  dispatch.mockClear();
  resetExtPublicCreateRateLimiter();
});

const schemaOf = (supportedLocales?: string[], defaultLocale?: string) => ({ fields: [], supportedLocales, defaultLocale }) as any;

describe('resolveExtRequestLocale', () => {
  const s = schemaOf(['en', 'fr', 'pt-BR']);
  it('prefers the query, then Accept-Language, then the default', () => {
    expect(resolveExtRequestLocale(s, 'fr', 'en')).toBe('fr');
    expect(resolveExtRequestLocale(s, null, 'fr-FR,fr;q=0.9')).toBe('fr');
    expect(resolveExtRequestLocale(s, undefined, 'de, pt;q=0.8')).toBe('pt-BR');
    expect(resolveExtRequestLocale(s, null, 'en;q=0.1, fr;q=0.9')).toBe('fr');
    expect(resolveExtRequestLocale(s, null, 'de, ja')).toBe('en');
    expect(resolveExtRequestLocale(s, null, ';;;q=,,*')).toBe('en');
    expect(resolveExtRequestLocale(s, null, null)).toBe('en');
    expect(resolveExtRequestLocale(schemaOf(['fr', 'en'], 'en'), null, undefined)).toBe('en');
  });
  it('canonicalizes the query and rejects invalid or unsupported codes with 400', () => {
    expect(resolveExtRequestLocale(s, 'pt-br', null)).toBe('pt-BR');
    for (const bad of ['../etc', 'de', '', '__proto__', 'all', 'fr;x']) {
      let err: unknown;
      try {
        resolveExtRequestLocale(s, bad, null);
      } catch (e) {
        err = e;
      }
      expect(err, bad).toBeInstanceOf(ExtQueryError);
      expect((err as ExtQueryError).status).toBe(400);
      expect((err as ExtQueryError).message).toBe('Unsupported locale.');
    }
  });
  it('treats a schema without locales as single-locale en', () => {
    expect(resolveExtRequestLocale(schemaOf(), null, 'fr')).toBe('en');
    expect(resolveExtRequestLocale(schemaOf(), 'en', null)).toBe('en');
  });
});

describe('ddl and validator for localized fields', () => {
  const fields = localizedFields as any;
  it('adds _translations only for localized schemas', () => {
    expect(LOCALE_TRANSLATIONS_COLUMN).toBe('_translations');
    expect(generateCreateTableSQL({ slug: 'notes', fields }, 'sqlite')).toContain('"_translations" TEXT');
    expect(generateCreateTableSQL({ slug: 'notes', fields }, 'postgres')).toContain('"_translations" JSONB');
    const v1 = [{ name: 'title', type: 'text' }] as any;
    expect(generateCreateTableSQL({ slug: 'notes', fields: v1 }, 'sqlite')).not.toContain('_translations');
    expect(generateAddTranslationsColumnSQL('notes', 'sqlite')).toBe('ALTER TABLE "ext_notes" ADD COLUMN "_translations" TEXT;');
    expect(generateAddTranslationsColumnSQL('notes', 'postgres')).toBe('ALTER TABLE "public"."ext_notes" ADD COLUMN "_translations" JSONB;');
  });
  it('skips the global unique index for localized unique fields and can drop a stale one', () => {
    const sql = generateCreateIndexSQL({ slug: 'notes', fields }, 'sqlite').join('\n');
    expect(sql).toContain('"ext_notes_sku_uidx"');
    expect(sql).not.toContain('"ext_notes_title_uidx"');
    expect(generateDropObsoleteLocalizedUniqueIndexSQL('notes', 'title', 'sqlite')).toBe('DROP INDEX IF EXISTS "ext_notes_title_uidx";');
    expect(generateDropObsoleteLocalizedUniqueIndexSQL('notes', 'title', 'postgres')).toBe('DROP INDEX IF EXISTS "public"."ext_notes_title_uidx";');
  });
  it('validates partial localized data and rejects non-localized keys', () => {
    const compiled = schemaCompiler.compile({ id: 'loc-v', slug: 'loc-v', schemaVersion: 1, updatedAt: 'x', fields });
    expect(compiled.validateLocalizedPartial({ summary: 'Salut' }).success).toBe(true);
    expect(compiled.validateLocalizedPartial({}).success).toBe(true);
    expect(compiled.validateLocalizedPartial({ price: 3 }).success).toBe(false);
    expect(compiled.validateLocalizedPartial({ title: 12 }).success).toBe(false);
  });
});

describe('migration runner adds _translations additively', () => {
  it('alters an existing table once, and drops a stale unique index for a localized field', async () => {
    const v1 = { slug: 'legacy', fields: [{ name: 'title', type: 'text', validation: { unique: true } }] } as any;
    await provisionSchemaStorage(h.payload, v1);
    expect(await introspectTableColumns(h.payload, 'ext_legacy')).not.toContain('_translations');
    const idx = async () => (await executeRawSql(h.payload, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ext_legacy'")).rows.map((r) => String(r.name));
    expect(await idx()).toContain('ext_legacy_title_uidx');
    const v2 = { slug: 'legacy', fields: [{ name: 'title', type: 'text', localized: true, validation: { unique: true } }] } as any;
    const first = await provisionSchemaStorage(h.payload, v2);
    expect(first.statements).toContain('ALTER TABLE "ext_legacy" ADD COLUMN "_translations" TEXT;');
    expect(await introspectTableColumns(h.payload, 'ext_legacy')).toContain('_translations');
    expect(await idx()).not.toContain('ext_legacy_title_uidx');
    const second = await provisionSchemaStorage(h.payload, v2);
    expect(second.statements.some((s) => s.includes('ADD COLUMN'))).toBe(false);
    const created = await provisionSchemaStorage(h.payload, { slug: 'fresh', fields: v2.fields });
    expect(created.statements[0]).toContain('"_translations" TEXT');
  });
});

describe.each([
  ['articles', 'jsonb'],
  ['notes', 'table'],
] as const)('Door 2 locales on %s (%s engine)', (slug, _engine) => {
  const url = (q = '') => `/api/ext/${slug}${q}`;
  let aId: number | string;

  it('POST with the default locale creates; a non-default or invalid locale is a 400', async () => {
    const created = await call(POST, url('?locale=en'), { method: 'POST', headers: auth(), json: { slug: 'a-1', status: 'published', title: 'Hello', summary: 'World', sku: 'S1', price: 10 } });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-resolved-locale')).toBe('en');
    expect(created.body.doc.data).toMatchObject({ title: 'Hello', summary: 'World' });
    aId = created.body.doc.id;
    for (const q of ['?locale=fr', '?locale=de', '?locale=../etc', '?locale=all']) {
      expect((await call(POST, url(q), { method: 'POST', headers: auth(), json: { slug: 'bad', title: 'Bad' } })).status, q).toBe(400);
    }
    expect((await call(POST, url('?fallback=false'), { method: 'POST', headers: auth(), json: { slug: 'bad', title: 'Bad' } })).status).toBe(400);
  });

  it('PATCH with a locale writes localized fields to that locale only', async () => {
    const res = await call(PATCH, `/api/ext/${slug}/${aId}?by=id&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: 'Bonjour' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-resolved-locale')).toBe('fr');
    expect(res.body.doc.data.title).toBe('Bonjour');
    expect(res.body.doc.data.summary).toBe('World');
    // default-locale values stay in the base store
    const base = await call(GET, `/api/ext/${slug}/a-1?locale=en`);
    expect(base.body.doc.data).toMatchObject({ title: 'Hello', summary: 'World', sku: 'S1' });
    const raw =
      slug === 'articles'
        ? (await executeRawSql(h.payload, `SELECT "translations" AS t, "data" AS d FROM "custom_entries" WHERE "schema_slug" = ? AND "slug" = ?`, [slug, 'a-1'])).rows[0]!
        : (await executeRawSql(h.payload, `SELECT "_translations" AS t, "title" AS d FROM "ext_notes" WHERE "slug" = ?`, ['a-1'])).rows[0]!;
    expect(JSON.parse(String(raw.t))).toEqual({ fr: { title: 'Bonjour' } });
    expect(String(raw.d)).toContain('Hello');
    expect((await call(PATCH, `/api/ext/${slug}/${aId}?by=id&locale=all`, { method: 'PATCH', headers: auth(), json: { title: 'X' } })).status).toBe(400);
    expect((await call(PATCH, `/api/ext/${slug}/${aId}?by=id&locale=de`, { method: 'PATCH', headers: auth(), json: { title: 'X' } })).status).toBe(400);
    expect((await call(PATCH, `/api/ext/${slug}/${aId}?by=id&locale=fr&fallback=false`, { method: 'PATCH', headers: auth(), json: { title: 'X' } })).status).toBe(400);
    expect((await call(PATCH, `/api/ext/${slug}/${aId}?by=id&locale=fr`, { method: 'PATCH', headers: auth(), json: { nope: 'X' } })).status).toBe(400);
  });

  it('GET resolves ?locale, Accept-Language and the default, with headers', async () => {
    const fr = await call(GET, url('/a-1?locale=fr'));
    expect(fr.body.doc.data).toMatchObject({ title: 'Bonjour', summary: 'World', sku: 'S1', price: 10 });
    expect(fr.body.doc).not.toHaveProperty('translations');
    expect(fr.headers.get('x-resolved-locale')).toBe('fr');
    expect(fr.headers.get('vary')).toContain('Accept-Language');
    expect((await call(GET, url('/a-1?locale=en'))).body.doc.data.title).toBe('Hello');
    expect((await call(GET, url('/a-1'))).body.doc.data.title).toBe('Hello');
    const accept = await call(GET, url('/a-1'), { headers: { 'accept-language': 'fr-FR,fr;q=0.9' } });
    expect(accept.body.doc.data.title).toBe('Bonjour');
    expect(accept.headers.get('x-resolved-locale')).toBe('fr');
    expect((await call(GET, url('/a-1?locale=en'), { headers: { 'accept-language': 'fr' } })).body.doc.data.title).toBe('Hello');
    const list = await call(GET, url('?locale=fr'));
    expect(list.body.docs[0].data.title).toBe('Bonjour');
    expect(list.headers.get('x-resolved-locale')).toBe('fr');
    for (const q of ['?locale=../etc', '?locale=de', '?locale=']) expect((await call(GET, url(q))).status, q).toBe(400);
    expect((await call(GET, url('/a-1?locale=de'))).status).toBe(400);
    expect((await call(GET, url('?fallback=maybe'))).status).toBe(400);
  });

  it('falls back per field, and fallback=false omits missing translations', async () => {
    const fb = await call(GET, url('/a-1?locale=fr'));
    expect(fb.body.doc.data.summary).toBe('World');
    const strict = await call(GET, url('/a-1?locale=fr&fallback=false'));
    expect(strict.body.doc.data.title).toBe('Bonjour');
    expect(strict.body.doc.data).not.toHaveProperty('summary');
    expect(strict.body.doc.data.sku).toBe('S1');
    const strictList = await call(GET, url('?locale=fr&fallback=false'));
    expect(strictList.body.docs[0].data).not.toHaveProperty('summary');
  });

  it('?locale=all returns the default values plus translations filtered by select', async () => {
    await call(PATCH, `/api/ext/${slug}/a-1?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { summary: 'Monde' } });
    const all = await call(GET, url('/a-1?locale=all'));
    expect(all.body.doc.data).toMatchObject({ title: 'Hello', summary: 'World' });
    expect(all.body.doc.translations).toEqual({ fr: { title: 'Bonjour', summary: 'Monde' } });
    const selected = await call(GET, url('/a-1?locale=all&select=title,sku'));
    expect(selected.body.doc.translations).toEqual({ fr: { title: 'Bonjour' } });
    expect(Object.keys(selected.body.doc.data).sort()).toEqual(['sku', 'title']);
    const none = await call(GET, url('/a-1?locale=all&select=sku'));
    expect(none.body.doc.translations).toEqual({});
    const list = await call(GET, url('?locale=all'));
    expect(list.body.docs[0].translations).toEqual({ fr: { title: 'Bonjour', summary: 'Monde' } });
    await call(PATCH, `/api/ext/${slug}/a-1?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { summary: null } });
    expect((await call(GET, url('/a-1?locale=all'))).body.doc.translations).toEqual({ fr: { title: 'Bonjour' } });
  });

  it('filters and sorts on the effective value of the resolved locale', async () => {
    for (const [s, title, fr] of [['zebra', 'Zebra', null], ['apple', 'Apple', 'Zeta'], ['mango', 'Mango', 'Alpha']] as const) {
      const c = await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: s, status: 'published', title, sku: `sku-${s}` } });
      expect(c.status).toBe(201);
      if (fr) expect((await call(PATCH, `/api/ext/${slug}/${s}?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: fr } })).status).toBe(200);
    }
    const slugs = (r: any) => r.body.docs.map((d: any) => d.slug);
    expect(slugs(await call(GET, url('?locale=fr&where[title][equals]=Bonjour')))).toEqual(['a-1']);
    expect(slugs(await call(GET, url('?locale=en&where[title][equals]=Bonjour')))).toEqual([]);
    expect(slugs(await call(GET, url('?where[title][equals]=Hello')))).toEqual(['a-1']);
    expect(slugs(await call(GET, url('?locale=fr&where[title][equals]=Hello')))).toEqual([]);
    expect(slugs(await call(GET, url('?locale=fr&where[title][equals]=Zebra')))).toEqual(['zebra']);
    expect(slugs(await call(GET, url('?locale=fr&fallback=false&where[title][equals]=Zebra')))).toEqual([]);
    expect(slugs(await call(GET, url('?locale=fr&where[title][contains]=on')))).toEqual(['a-1']);
    expect(slugs(await call(GET, url('?sort=title&locale=en')))).toEqual(['apple', 'a-1', 'mango', 'zebra']);
    expect(slugs(await call(GET, url('?sort=title&locale=fr')))).toEqual(['mango', 'a-1', 'zebra', 'apple']);
    expect(slugs(await call(GET, url('?sort=-title&locale=fr')))).toEqual(['apple', 'zebra', 'a-1', 'mango']);
    expect(slugs(await call(GET, url('?sort=price&locale=fr&where[price][equals]=10')))).toEqual(['a-1']);
  });

  it('enforces localized unique per locale and non-localized unique globally', async () => {
    expect((await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: 'dup-en', title: 'Hello', sku: 'D1' } })).status).toBe(409);
    expect((await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: 'dup-sku', title: 'Other', sku: 'S1' } })).status).toBe(409);
    const gamma = await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: 'gamma', title: 'Gamma', sku: 'G1' } });
    expect(gamma.status).toBe(201);
    expect((await call(PATCH, `/api/ext/${slug}/gamma?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: 'Bonjour' } })).status).toBe(409);
    expect((await call(PATCH, `/api/ext/${slug}/gamma?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: 'Hello' } })).status).toBe(200);
    expect((await call(PATCH, `/api/ext/${slug}/gamma?by=slug`, { method: 'PATCH', headers: auth(), json: { title: 'Hello' } })).status).toBe(409);
    expect((await call(PATCH, `/api/ext/${slug}/gamma?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: 'Gamma-fr' } })).status).toBe(200);
    // a failed write leaves the entry unchanged
    expect((await call(GET, url('/gamma?locale=fr'), { headers: auth() })).body.doc.data.title).toBe('Gamma-fr');
    // deleting releases the keys in every locale
    expect((await call(DELETE, `/api/ext/${slug}/gamma?by=slug`, { method: 'DELETE', headers: auth() })).status).toBe(200);
    expect((await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: 'gamma-2', title: 'Gamma', sku: 'G1' } })).status).toBe(201);
    const rows = await executeRawSql(h.payload, `SELECT "locale", "field_name" FROM "custom_entry_unique_keys" WHERE "schema_slug" = ? ORDER BY "locale", "field_name"`, [slug]);
    const pairs = rows.rows.map((r) => `${r.locale}:${r.field_name}`);
    expect(pairs).toContain('fr:title');
    expect(pairs).toContain('en:title');
    expect(pairs.includes('*:sku')).toBe(slug === 'articles');
    expect(pairs.includes('*:title')).toBe(false);
  });

  it('purges the locale-prefixed path of each touched locale', async () => {
    dispatch.mockClear();
    await call(POST, url(), { method: 'POST', headers: auth(), json: { slug: 'purge-me', status: 'published', title: 'Purge', sku: 'P1' } });
    const created = dispatch.mock.calls.map((c) => c[0]).find((o) => o.mode === 'url');
    expect(created.paths).toEqual(expect.arrayContaining([`/${slug}`, `/${slug}/purge-me`, `/en/${slug}/purge-me`]));
    expect(created.paths).not.toContain(`/fr/${slug}/purge-me`);
    dispatch.mockClear();
    await call(PATCH, `/api/ext/${slug}/purge-me?by=slug&locale=fr`, { method: 'PATCH', headers: auth(), json: { title: 'Purger' } });
    const patched = dispatch.mock.calls.map((c) => c[0]).find((o) => o.mode === 'url');
    expect(patched.paths).toEqual(expect.arrayContaining([`/${slug}/purge-me`, `/fr/${slug}/purge-me`]));
    expect(patched.paths).not.toContain(`/en/${slug}/purge-me`);
  });

  it('PUT with a locale replaces that locale only, and a soft delete keeps translations', async () => {
    const put = await call(PUT, `/api/ext/${slug}/purge-me?by=slug&locale=fr`, { method: 'PUT', headers: auth(), json: { summary: 'Nouveau' } });
    expect(put.status).toBe(200);
    const all = await call(GET, url('/purge-me?locale=all'));
    expect(all.body.doc.data.title).toBe('Purge');
    expect(all.body.doc.translations).toEqual({ fr: { summary: 'Nouveau' } });
    const soft = await call(DELETE, `/api/ext/${slug}/purge-me?by=slug&soft=true`, { method: 'DELETE', headers: auth() });
    expect(soft.body).toMatchObject({ deleted: false, doc: { status: 'archived' } });
    expect((await call(GET, url('/purge-me?locale=all'), { headers: auth() })).body.doc.translations).toEqual({ fr: { summary: 'Nouveau' } });
  });
});

describe('single-locale (V1) schemas stay unchanged', () => {
  it('sends no locale headers and keeps the V1 body shape', async () => {
    const created = await call(POST, '/api/ext/plain', { method: 'POST', headers: auth(), json: { slug: 'p-1', status: 'published', title: 'Plain' } });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-resolved-locale')).toBeNull();
    expect(created.headers.get('vary')).toBeNull();
    expect(Object.keys(created.body)).toEqual(['doc']);
    expect(Object.keys(created.body.doc).sort()).toEqual(['createdAt', 'data', 'id', 'slug', 'status', 'updatedAt']);
    const one = await call(GET, '/api/ext/plain/p-1', { headers: { 'accept-language': 'fr' } });
    expect(one.headers.get('x-resolved-locale')).toBeNull();
    expect(one.headers.get('vary')).toBeNull();
    expect(one.body).toEqual({ doc: { id: created.body.doc.id, slug: 'p-1', status: 'published', data: { title: 'Plain' }, createdAt: created.body.doc.createdAt, updatedAt: created.body.doc.updatedAt } });
    const list = await call(GET, '/api/ext/plain');
    expect(Object.keys(list.body).sort()).toEqual(['docs', 'limit', 'page', 'totalDocs', 'totalPages']);
    expect(list.headers.get('x-resolved-locale')).toBeNull();
    expect((await call(GET, '/api/ext/plain?locale=en')).status).toBe(200);
    expect((await call(GET, '/api/ext/plain?locale=de')).status).toBe(400);
    dispatch.mockClear();
    await call(PATCH, '/api/ext/plain/p-1?by=slug', { method: 'PATCH', headers: auth(), json: { title: 'Plain 2' } });
    const urlCall = dispatch.mock.calls.map((c) => c[0]).find((o) => o.mode === 'url');
    expect([...urlCall.paths].sort()).toEqual(['/plain', '/plain/p-1']);
  });
});

describe('PostgreSQL text of the effective-value expressions', () => {
  const captured: any[] = [];
  const fake = { db: { name: 'postgres', drizzle: { execute: async (s: unknown) => (captured.push(s), { rows: [{ n: 0 }], rowCount: 1 }) } } } as any;
  const fields = [
    { name: 'title', type: 'text', localized: true },
    { name: 'price', type: 'number', localized: true },
    { name: 'sku', type: 'text' },
  ];
  const query = {
    where: [{ field: 'title', op: 'equals' as const, value: 'Bonjour' }, { field: 'price', op: 'greater_than' as const, value: 5 }, { field: 'sku', op: 'equals' as const, value: 'x' }],
    sort: [{ field: 'title', direction: 'asc' as const }],
    limit: 10,
    page: 1,
  };
  const base = { id: 1, status: 'published', schemaVersion: 1, fields, defaultLocale: 'en', supportedLocales: ['en', 'fr'] };

  it('binds the locale path and the value, and never concatenates them', async () => {
    const { PgDialect } = await import('@payloadcms/db-postgres/drizzle/pg-core');
    const { jsonbStorageEngineDriver, tableStorageEngineDriver } = await import('@/lib/schemas/storageRegistry');
    const render = (i: number) => new PgDialect().sqlToQuery(captured[i]);
    captured.length = 0;
    await jsonbStorageEngineDriver.listEntries({ payload: fake }, { ...base, slug: 'articles', storageEngine: 'jsonb' } as any, { ...query, locale: { code: 'fr', fallback: true } });
    const jsonb = render(0);
    expect(jsonb.sql).toContain('"schema_slug" = $1 AND COALESCE(("translations" #>> $2::text[]), ("data"->>$3)) = $4');
    expect(jsonb.sql).toContain('COALESCE((("translations" #>> $5::text[])::numeric), (("data"->>$6)::numeric)) > $7');
    expect(jsonb.sql).toContain('("data"->>$8) = $9');
    expect(render(1).sql).toContain('ORDER BY COALESCE(("translations" #>> $');
    expect(render(1).sql).toContain('LIMIT');
    expect(jsonb.params).toEqual(expect.arrayContaining(['{"fr","title"}', '{"fr","price"}', 'Bonjour']));
    expect(jsonb.sql).not.toContain('Bonjour');
    expect(jsonb.sql).not.toContain('fr"');
    captured.length = 0;
    await jsonbStorageEngineDriver.listEntries({ payload: fake }, { ...base, slug: 'articles', storageEngine: 'jsonb' } as any, { ...query, locale: { code: 'en', fallback: true } });
    expect(render(0).sql).not.toContain('translations');
    captured.length = 0;
    await tableStorageEngineDriver.listEntries({ payload: fake }, { ...base, slug: 'notes', storageEngine: 'table' } as any, { ...query, locale: { code: 'fr', fallback: false } });
    const table = render(0);
    expect(table.sql).toContain('FROM "public"."ext_notes" WHERE ("_translations" #>> $1::text[]) = $2 AND (("_translations" #>> $3::text[])::double precision) > $4 AND "sku" = $5');
    expect(table.sql).not.toContain('COALESCE');
    expect(table.params.slice(0, 2)).toEqual(['{"fr","title"}', 'Bonjour']);
  });
});
