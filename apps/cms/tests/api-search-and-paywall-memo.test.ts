import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Wraps the real getPayload so one suite can hand the route a fake PostgreSQL payload for a single call.
const getPayloadSpy = vi.hoisted(() => ({ override: null as null | (() => unknown) }));
vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return {
    ...actual,
    getPayload: ((...args: Parameters<typeof actual.getPayload>) => {
      if (getPayloadSpy.override) return Promise.resolve(getPayloadSpy.override());
      return actual.getPayload(...args);
    }) as typeof actual.getPayload,
  };
});

import { GET } from '@/app/api/search/route';
import { stripGatedPostAfterRead } from '@/features/paywalls/paywallGate';
import { getBasePayloadConfig } from '@/payload.config';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import * as sqliteMigration from '../migrations/sqlite/20261205_100000_v2_m8_perf_indexes_and_fts';
import * as postgresMigration from '../migrations/postgres/20261205_100001_v2_m8_perf_indexes_and_fts';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  createPostgresPayloadDb,
  hasTestPostgres,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';

const BASE = 'http://cms.test';
const SQLITE_NAME = '20261205_100000_v2_m8_perf_indexes_and_fts';
const POSTGRES_NAME = '20261205_100001_v2_m8_perf_indexes_and_fts';
const PUBLIC_CACHE = 'public, s-maxage=15, stale-while-revalidate=60';

let h: PayloadHarness;
let editorToken = '';

async function search(qs: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`${BASE}/api/search${qs}`, { headers }));
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}
const q = (term: string, extra = '') => search(`?q=${encodeURIComponent(term)}${extra}`);
const titles = (body: any) => (body.docs as Array<{ title: string }>).map((d) => d.title);
const drizzle = () => h.payload.db.drizzle;
const all = async (text: string) => (await drizzle().all(text)) as any[];
const postCount = async () => Number((await all('SELECT COUNT(*) AS n FROM posts'))[0].n);
const ftsCount = async () => Number((await all('SELECT COUNT(*) AS n FROM posts_fts'))[0].n);
const objectNames = async () => (await all('SELECT name FROM sqlite_master')).map((r) => String(r.name));

async function mkPost(title: string, excerpt: string, extra: Record<string, unknown> = {}) {
  return h.payload.create({
    collection: 'posts',
    data: {
      title,
      slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      excerpt,
      isPaid: false,
      _status: 'published',
      publishedAt: new Date().toISOString(),
      ...extra,
    },
    overrideAccess: true,
  });
}

beforeAll(async () => {
  h = await bootPayload('cms-m8-search-');
  // The harness pushes the schema from the config, so the migration's own objects are applied by running it for real.
  await sqliteMigration.up({ db: drizzle() } as never);
  const user = await createUser(h.payload, ['editor']);
  editorToken = (await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } })).token as string;
  await mkPost('Quantum Computing Basics', 'An intro to qubits');
  await mkPost('Quantum Gardening', 'Quantum plants and soil');
  await mkPost('Cooking With Fire', 'Quantum leaps in the kitchen');
  await mkPost('Unrelated Story', 'Nothing here');
  await mkPost('Hidden Draft Quantum', 'draft body', { _status: 'draft' });
}, 120_000);
afterAll(async () => {
  getPayloadSpy.override = null;
  await h?.cleanup();
});

describe('migration pair', () => {
  it('registers the two names last and in step', () => {
    expect(sqliteMigrations.at(-1)!.name).toBe(SQLITE_NAME);
    expect(postgresMigrations.at(-1)!.name).toBe(POSTGRES_NAME);
    expect(sqliteMigrations).toHaveLength(postgresMigrations.length);
  });
  it('PostgreSQL migration text carries the exact GIN expression and the feed index', () => {
    const text = fs.readFileSync(path.resolve(__dirname, `../migrations/postgres/${POSTGRES_NAME}.ts`), 'utf8');
    expect(text).toContain(`CREATE INDEX IF NOT EXISTS "posts_status_published_at_idx" ON "posts" USING btree ("_status", "published_at" DESC, "id" DESC)`);
    expect(text).toContain(
      `"posts_fts_gin_idx" ON "posts" USING GIN ((setweight(to_tsvector('simple', coalesce("title", '')), 'A') || setweight(to_tsvector('simple', coalesce("excerpt", '')), 'B'))) WHERE "_status" = 'published'`,
    );
    expect(text).toContain('DROP INDEX IF EXISTS "posts_fts_gin_idx"');
    expect(text).toContain('DROP INDEX IF EXISTS "posts_status_published_at_idx"');
  });
});

describe('GET /api/search on a real SQLite database', () => {
  it('returns ranked published results only, without content', async () => {
    const res = await q('quantum');
    expect(res.status).toBe(200);
    expect(res.body.query).toBe('quantum');
    expect(new Set(titles(res.body))).toEqual(new Set(['Quantum Computing Basics', 'Quantum Gardening', 'Cooking With Fire']));
    expect(titles(res.body)).not.toContain('Hidden Draft Quantum');
    const first = res.body.docs[0];
    expect(Object.keys(first).sort()).toEqual(['excerpt', 'id', 'publishedAt', 'slug', 'title']);
    expect(JSON.stringify(res.body)).not.toContain('"content"');
  });
  it('ranks a title match above an excerpt-only match (bm25)', async () => {
    const res = await q('quantum');
    expect(titles(res.body).at(-1)).toBe('Cooking With Fire');
  });
  it('matches prefixes and ANDs multiple tokens', async () => {
    expect(titles((await q('quan gard')).body)).toEqual(['Quantum Gardening']);
  });
  it('normalizes the query echo: lowercase, deduplicated tokens', async () => {
    expect((await q('  Quantum QUANTUM gardening ')).body.query).toBe('quantum gardening');
  });
  it('honors limit and page bounds', async () => {
    const one = await q('quantum', '&limit=1');
    expect(one.body.docs).toHaveLength(1);
    const second = await q('quantum', '&limit=1&page=2');
    expect(second.body.docs).toHaveLength(1);
    expect(second.body.docs[0].id).not.toBe(one.body.docs[0].id);
    expect((await q('quantum', '&limit=50&page=20')).status).toBe(200);
    expect((await q('quantum', '&limit=1&page=20')).body.docs).toEqual([]);
  });
  it.each(['&limit=0', '&limit=51', '&limit=abc', '&limit=1.5', '&limit=-1', '&page=0', '&page=21', '&page=x'])('rejects %s with 400 and no-store', async (extra) => {
    const res = await q('quantum', extra);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
  it('rejects a raw query over 200 characters, but trims first', async () => {
    expect((await q('a'.repeat(201))).status).toBe(400);
    expect((await q(`  ${'a'.repeat(200)}  `)).status).toBe(200);
  });
  it('answers an empty or missing q with 200 and no database call', async () => {
    const spy = vi.spyOn(h.payload.db.drizzle, 'all');
    for (const qs of ['', '?q=', '?q=%20%20', '?q=***']) {
      const res = await search(qs);
      expect(res.status, qs).toBe(200);
      expect(res.body).toEqual({ docs: [], query: '' });
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  describe('token extraction', () => {
    const table: Array<[string, string]> = [
      ['foo OR NEAR(bar', 'foo or near bar'],
      ["'; DROP TABLE posts;--", 'drop table posts'],
      ['*', ''],
      ['"', ''],
      ['^', ''],
      ['title:quantum', 'title quantum'],
      ['a&b|c!d(e)', 'a b c d e'],
      ['你好世界', '你好世界'],
      ['quantum 🚀', 'quantum'],
      ['t1 t2 t3 t4 t5 t6 t7 t8 t9 t10', 't1 t2 t3 t4 t5 t6 t7 t8'],
      ['x'.repeat(65), 'x'.repeat(64)],
    ];
    it.each(table)('%j -> %j', async (raw, expected) => {
      const res = await q(raw);
      expect(res.status).toBe(200);
      expect(res.body.query).toBe(expected);
    });
    it('injection strings return 200 and leave posts intact', async () => {
      const before = await postCount();
      for (const raw of ['foo OR NEAR(bar', "'; DROP TABLE posts;--", '" OR 1=1 --', 'quantum" AND "x', '%_\\', 'a*b']) {
        expect((await q(raw)).status, raw).toBe(200);
      }
      expect(await postCount()).toBe(before);
      expect(await objectNames()).toContain('posts_fts');
    });
  });

  it('falls back to a bound LIKE for a mid-word match, escaping wildcards', async () => {
    await mkPost('Underscore_Case 100%', 'wildcards');
    // "ardening" is not a prefix of any token, so FTS is empty and LIKE finds it.
    expect(titles((await q('ardening')).body)).toEqual(['Quantum Gardening']);
    expect(titles((await q('score')).body)).toEqual(['Underscore_Case 100%']);
    // Tokens never contain % or _, so a wildcard in the input cannot widen the match.
    expect((await q('%')).body.docs).toEqual([]);
  });

  it('returns the publish date, or null when the site hides it', async () => {
    expect((await q('gardening')).body.docs[0].publishedAt).toEqual(expect.any(String));
    await h.payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: false } }, overrideAccess: true });
    expect((await q('gardening')).body.docs[0].publishedAt).toBeNull();
    await h.payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: true } }, overrideAccess: true });
  });

  describe('headers', () => {
    it('anonymous 200 is publicly cacheable and sets no cookie', async () => {
      const res = await q('quantum');
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('content-type')).toContain('application/json');
    });
    it('authenticated 200 is private and returns the same results', async () => {
      const anon = await q('quantum');
      const authed = await search('?q=quantum', { authorization: `JWT ${editorToken}` });
      expect(authed.status).toBe(200);
      expect(authed.headers.get('cache-control')).toBe('private, no-store');
      expect(authed.body).toEqual(anon.body);
    });
    it('a private site is 403 for anonymous callers and open to signed-in ones', async () => {
      const find = vi.spyOn(h.payload, 'findGlobal').mockResolvedValue({ visibility: { privateSite: true } } as never);
      const anon = await q('quantum');
      expect(anon.status).toBe(403);
      expect(anon.body).toEqual({ error: 'Forbidden' });
      expect(anon.headers.get('cache-control')).toBe('no-store');
      const authed = await search('?q=quantum', { authorization: `JWT ${editorToken}` });
      expect(authed.status).toBe(200);
      expect(authed.headers.get('cache-control')).toBe('private, no-store');
      find.mockRestore();
    });
    it('a database error is 500 with no-store and no SQL, path or secret in the body or log', async () => {
      const boom = vi.spyOn(h.payload.db.drizzle, 'all').mockRejectedValue(new Error(`SELECT secret FROM /tmp/x.db token=SECRET_VALUE`));
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const res = await q('quantum');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Search failed' });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(res.body) + JSON.stringify(log.mock.calls)).not.toMatch(/SELECT|SECRET_VALUE|\/tmp/);
      boom.mockRestore();
      log.mockRestore();
    });
  });
});

describe('FTS stays in step with posts (triggers on a real database)', () => {
  it('unpublish removes, republish restores, delete removes', async () => {
    const post = await mkPost('Sync Probe Zeta', 'zeta body');
    expect(titles((await q('zeta')).body)).toEqual(['Sync Probe Zeta']);
    await h.payload.update({ collection: 'posts', id: post.id, data: { _status: 'draft' }, overrideAccess: true });
    expect((await q('zeta')).body.docs).toEqual([]);
    await h.payload.update({ collection: 'posts', id: post.id, data: { _status: 'published' }, overrideAccess: true });
    expect(titles((await q('zeta')).body)).toEqual(['Sync Probe Zeta']);
    await h.payload.update({ collection: 'posts', id: post.id, data: { title: 'Sync Probe Omega', excerpt: 'omega body' }, overrideAccess: true });
    expect((await q('zeta')).body.docs.map((d: any) => d.title)).toEqual([]);
    expect(titles((await q('omega')).body)).toEqual(['Sync Probe Omega']);
    await h.payload.delete({ collection: 'posts', id: post.id, overrideAccess: true });
    expect((await q('omega')).body.docs).toEqual([]);
  });
  it('a draft-only save of a published post does not change what search returns', async () => {
    const post = await mkPost('Original Heading Sigma', 'sigma body');
    await h.payload.update({ collection: 'posts', id: post.id, data: { title: 'Draft Heading Sigma' }, draft: true, overrideAccess: true });
    const row = (await all(`SELECT title, _status FROM posts WHERE id = ${Number(post.id)}`))[0];
    expect(row._status).toBe('published');
    expect(titles((await q('sigma')).body)).toEqual([row.title === 'Original Heading Sigma' ? 'Original Heading Sigma' : 'Draft Heading Sigma']);
    // The index only ever mirrors the published row of `posts`.
    expect((await all(`SELECT title FROM posts_fts WHERE post_id = ${Number(post.id)}`))[0].title).toBe(row.title);
  });
  it('re-running up, and down then up, leaves one index row per published post', async () => {
    const published = Number((await all(`SELECT COUNT(*) AS n FROM posts WHERE _status = 'published'`))[0].n);
    await sqliteMigration.up({ db: drizzle() } as never);
    expect(await ftsCount()).toBe(published);
    await sqliteMigration.down({ db: drizzle() } as never);
    const gone = await objectNames();
    for (const name of ['posts_fts', 'posts_fts_ai', 'posts_fts_au', 'posts_fts_ad', 'posts_status_published_at_idx']) expect(gone, name).not.toContain(name);
    await sqliteMigration.down({ db: drizzle() } as never);
    await sqliteMigration.up({ db: drizzle() } as never);
    const back = await objectNames();
    for (const name of ['posts_fts', 'posts_fts_ai', 'posts_fts_au', 'posts_fts_ad', 'posts_status_published_at_idx']) expect(back, name).toContain(name);
    expect(await ftsCount()).toBe(published);
    expect(titles((await q('gardening')).body)).toEqual(['Quantum Gardening']);
  });
  it('backfills more than one batch of published posts', async () => {
    await sqliteMigration.down({ db: drizzle() } as never);
    const now = new Date().toISOString();
    for (let i = 0; i < 1100; i += 1) {
      await drizzle().run(
        `INSERT INTO posts (title, slug, excerpt, _status, published_at, updated_at, created_at) VALUES ('Bulk item ${i}', 'bulk-item-${i}', 'bulk', 'published', '${now}', '${now}', '${now}')` as never,
      );
    }
    await sqliteMigration.up({ db: drizzle() } as never);
    const published = Number((await all(`SELECT COUNT(*) AS n FROM posts WHERE _status = 'published'`))[0].n);
    expect(await ftsCount()).toBe(published);
    expect(published).toBeGreaterThan(1100);
  }, 60_000);
});

describe('PostgreSQL statements (static)', () => {
  type Captured = { text: string; params: unknown[] };
  function fakePostgresPayload(rows: Array<Record<string, unknown>>[], captured: Captured[]) {
    return {
      name: 'postgres',
      db: {
        name: 'postgres',
        schemaName: 'tenant_a',
        drizzle: {
          execute: async (statement: any) => {
            let text = '';
            const params: unknown[] = [];
            for (const chunk of statement.queryChunks) {
              if (Array.isArray(chunk?.value)) text += chunk.value.join('');
              else {
                params.push(chunk);
                text += `$${params.length}`;
              }
            }
            captured.push({ text, params });
            const next = rows.shift() ?? [];
            return { rows: next, rowCount: next.length };
          },
        },
      },
      auth: async () => ({ user: null }),
      findGlobal: async () => ({ visibility: {} }),
    };
  }
  async function runPg(term: string, rows: Array<Record<string, unknown>>[] = [[]]) {
    const captured: Captured[] = [];
    const payload = fakePostgresPayload(rows, captured);
    getPayloadSpy.override = () => payload;
    try {
      const res = await GET(new Request(`${BASE}/api/search?q=${encodeURIComponent(term)}&limit=7&page=3`));
      return { res, captured, body: (await res.json()) as any };
    } finally {
      getPayloadSpy.override = null;
    }
  }

  it('uses to_tsquery with a bound prefix query and the exact indexed expression', async () => {
    const { captured } = await runPg("Foo'; DROP TABLE posts;-- bar", [[{ id: 1, title: 'a', slug: 'a', excerpt: null, published_at: null }]]);
    expect(captured).toHaveLength(1);
    const { text, params } = captured[0]!;
    expect(text).toContain(`FROM "tenant_a"."posts" p`);
    expect(text).toContain(
      `(setweight(to_tsvector('simple', coalesce(p."title", '')), 'A') || setweight(to_tsvector('simple', coalesce(p."excerpt", '')), 'B')) @@ to_tsquery('simple', $1)`,
    );
    expect(text).toContain(`p."_status" = 'published'`);
    expect(text).toContain('ORDER BY ts_rank(');
    expect(text).toContain('p."published_at" DESC, p."id" DESC LIMIT $3 OFFSET $4');
    expect(params).toEqual(['foo:* & drop:* & table:* & posts:* & bar:*', 'foo:* & drop:* & table:* & posts:* & bar:*', 7, 14]);
    expect(text).not.toMatch(/DROP TABLE|COUNT\(/i);
  });
  it('falls back to one bound ILIKE with escaped wildcards when FTS is empty', async () => {
    const { captured, body } = await runPg('quantum');
    expect(body).toEqual({ docs: [], query: 'quantum' });
    expect(captured).toHaveLength(2);
    const like = captured[1]!;
    expect(like.text).toContain(`p."title" ILIKE $1 ESCAPE '\\' OR p."excerpt" ILIKE $2 ESCAPE '\\'`);
    expect(like.params).toEqual(['%quantum%', '%quantum%', 7, 14]);
  });
  it('maps rows and never selects the body', async () => {
    const { captured, body } = await runPg('x1', [[{ id: 9, title: 'T', slug: 's', excerpt: 'e', published_at: '2026-01-02T00:00:00.000Z' }]]);
    expect(body.docs).toEqual([{ id: 9, title: 'T', slug: 's', excerpt: 'e', publishedAt: '2026-01-02T00:00:00.000Z' }]);
    expect(captured[0]!.text).not.toMatch(/content/i);
  });
});

describe.skipIf(!hasTestPostgres)('PostgreSQL live (TEST_POSTGRES_URI)', () => {
  let pg: IsolatedPostgresSchema;
  let fake: ReturnType<typeof createPostgresPayloadDb>;

  beforeAll(async () => {
    pg = await createIsolatedPostgresSchema('m8_search', assertSafeTestPostgresUri(process.env));
    await pg.pool.query(
      `CREATE TABLE posts (id serial PRIMARY KEY, title varchar NOT NULL, slug varchar NOT NULL, excerpt varchar, _status varchar DEFAULT 'draft', published_at timestamptz)`,
    );
    fake = createPostgresPayloadDb(pg);
    await postgresMigration.up({ db: (fake.db as any).drizzle } as never);
    const seed: Array<[string, string, string, string]> = [
      ['Quantum Computing Basics', 'qc', 'An intro to qubits', 'published'],
      ['Quantum Gardening', 'qg', 'Quantum plants and soil', 'published'],
      ['Cooking With Fire', 'cf', 'Quantum leaps in the kitchen', 'published'],
      ['Hidden Draft Quantum', 'hd', 'draft body', 'draft'],
    ];
    for (const [title, slug, excerpt, status] of seed) {
      await pg.pool.query(`INSERT INTO posts (title, slug, excerpt, _status, published_at) VALUES ($1, $2, $3, $4, now())`, [title, slug, excerpt, status]);
    }
    getPayloadSpy.override = () => ({ ...fake, auth: async () => ({ user: null }), findGlobal: async () => ({ visibility: {} }) });
  });
  afterAll(async () => {
    getPayloadSpy.override = null;
    await pg?.drop();
  });

  it('migration up is re-runnable and down removes both indexes', async () => {
    await postgresMigration.up({ db: (fake.db as any).drizzle } as never);
    const names = async () => (await pg.admin.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1', [pg.schema])).rows.map((r) => String(r.indexname));
    expect(await names()).toEqual(expect.arrayContaining(['posts_fts_gin_idx', 'posts_status_published_at_idx']));
    await postgresMigration.down({ db: (fake.db as any).drizzle } as never);
    expect(await names()).not.toContain('posts_fts_gin_idx');
    await postgresMigration.up({ db: (fake.db as any).drizzle } as never);
    expect(await names()).toContain('posts_fts_gin_idx');
  });
  it('returns ranked published results and falls back to ILIKE', async () => {
    const res = await q('quantum');
    expect(res.status).toBe(200);
    expect(titles(res.body).sort()).toEqual(['Cooking With Fire', 'Quantum Computing Basics', 'Quantum Gardening']);
    expect(titles(res.body).at(-1)).toBe('Cooking With Fire');
    expect(titles((await q('ardening')).body)).toEqual(['Quantum Gardening']);
  });
  it('injection strings return 200 and keep the table', async () => {
    for (const raw of ["'; DROP TABLE posts;--", 'foo OR NEAR(bar', 'a:*&|!(b']) expect((await q(raw)).status, raw).toBe(200);
    expect(Number((await pg.pool.query('SELECT COUNT(*) AS n FROM posts')).rows[0].n)).toBe(4);
  });
});

describe('paywall entitlement memo', () => {
  it('costs one entitlement lookup for 20 paid docs on one request', async () => {
    const findByID = vi.fn(async () => ({ id: 1, roles: ['member'] }));
    const find = vi.fn(async () => ({ docs: [] }));
    const req = { user: { id: 1 }, payload: { findByID, find } };
    const outs = await Promise.all(
      Array.from({ length: 20 }, (_, i) => stripGatedPostAfterRead({ doc: { id: i, isPaid: true, content: { n: i } }, req } as never)),
    );
    expect(findByID).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(1);
    expect(outs.every((o: any) => !('content' in o))).toBe(true);
  });
  it('free posts cost no lookup, and a missing isPaid stays gated', async () => {
    const findByID = vi.fn(async () => ({ id: 1, roles: ['member'] }));
    const req = { user: { id: 1 }, payload: { findByID, find: async () => ({ docs: [] }) } };
    const free: any = await stripGatedPostAfterRead({ doc: { id: 1, isPaid: false, content: { a: 1 } }, req } as never);
    expect(free.content).toEqual({ a: 1 });
    expect(findByID).not.toHaveBeenCalled();
    const unknown: any = await stripGatedPostAfterRead({ doc: { id: 2, content: { a: 1 } }, req: { user: undefined } } as never);
    expect('content' in unknown).toBe(false);
  });
});

describe('wiring', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
  it('the newsroom header searches /api/search', () => {
    expect(read('src/themes/editorial-newsroom/partials/Header.tsx')).toContain('searchEndpoint="/api/search"');
  });
  it('the island sends ?q= and ?limit= only to /api/search, and keeps the where query elsewhere', () => {
    const src = read('src/components/islands/SearchModalIsland.tsx');
    expect(src).toContain("const NATIVE_SEARCH_ENDPOINT = '/api/search'");
    expect(src).toContain('`${endpoint}?q=${encodeURIComponent(term)}&limit=${RESULT_LIMIT}`');
    expect(src).toContain('where[_status][equals]=published');
  });
  it('/api/search passes the island endpoint guard', async () => {
    const { isSafeSearchEndpoint } = await import('@/components/islands/SearchModalIsland');
    expect(isSafeSearchEndpoint('/api/search')).toBe(true);
  });
  it('payload config bounds depth at 5 and leaves defaultDepth alone', () => {
    process.env.PAYLOAD_SECRET = process.env.PAYLOAD_SECRET ?? 'k'.repeat(40);
    const config = getBasePayloadConfig() as Record<string, unknown>;
    expect(config.maxDepth).toBe(5);
    expect('defaultDepth' in config).toBe(false);
  });
});
