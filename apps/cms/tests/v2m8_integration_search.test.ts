import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Wraps the real getPayload so the PostgreSQL suite can hand the route a payload-like object bound to an isolated schema.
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
const PUBLIC_CACHE = 'public, s-maxage=15, stale-while-revalidate=60';
/** Appears only in the body (`content`) of the paid post. Search must never return or index it. */
const BODY_TOKEN = 'zxsecretbodytoken9';

interface FixturePost {
  slug: string;
  title: string;
  excerpt: string;
  status: 'published' | 'draft';
  isPaid?: boolean;
  content?: string;
  publishedAt: string;
}
const fixture: FixturePost[] = [
  { slug: 'qc', title: 'Quantum Computing Basics', excerpt: 'An intro to qubits', status: 'published', publishedAt: '2026-01-01T00:00:00.000Z' },
  { slug: 'qg', title: 'Quantum Gardening', excerpt: 'Quantum plants and soil', status: 'published', publishedAt: '2026-01-02T00:00:00.000Z' },
  { slug: 'cf', title: 'Cooking With Fire', excerpt: 'Quantum leaps in the kitchen', status: 'published', publishedAt: '2026-01-03T00:00:00.000Z' },
  { slug: 'dq', title: 'Draft Quantum Notes', excerpt: 'never public', status: 'draft', publishedAt: '2026-01-04T00:00:00.000Z' },
  { slug: 'pq', title: 'Paid Quantum Masterclass', excerpt: 'members only teaser', status: 'published', isPaid: true, content: BODY_TOKEN, publishedAt: '2026-01-05T00:00:00.000Z' },
  { slug: 'uq', title: 'Unpublished Quantum', excerpt: 'was live once', status: 'published', publishedAt: '2026-01-06T00:00:00.000Z' },
  { slug: 'xq', title: 'Deleted Quantum', excerpt: 'was live once', status: 'published', publishedAt: '2026-01-07T00:00:00.000Z' },
  { slug: 'cjk', title: '量子计算 入门', excerpt: '你好世界', status: 'published', publishedAt: '2026-01-08T00:00:00.000Z' },
  { slug: 'punct', title: 'C++ & Rust: (a|b) !fast?', excerpt: `O'Reilly "quotes" 100%_done`, status: 'published', publishedAt: '2026-01-09T00:00:00.000Z' },
  { slug: 'ren', title: 'Updated Title Alpha', excerpt: 'rename me', status: 'published', publishedAt: '2026-01-10T00:00:00.000Z' },
];

/** Queries whose id (slug) sets are compared across dialects. */
const COMPARE_QUERIES = [
  'quantum', 'quan gard', 'cooking', 'qubits', 'ardening', 'renamed', 'alpha', 'rust', 'reilly', '量子', '入门', '你好', 'masterclass',
  BODY_TOKEN, 'quantum plants', 'unpublished', 'deleted', 'draft',
];
const crossDialect: Record<'sqlite' | 'postgres', Record<string, string[]>> = { sqlite: {}, postgres: {} };

interface Driver {
  name: 'sqlite' | 'postgres';
  create(post: FixturePost): Promise<void>;
  update(slug: string, data: { title?: string; excerpt?: string }): Promise<void>;
  setStatus(slug: string, status: 'published' | 'draft'): Promise<void>;
  remove(slug: string): Promise<void>;
  postCount(): Promise<number>;
  ftsObjects(): Promise<string[]>;
  migrateDown(): Promise<void>;
  migrateUp(): Promise<void>;
  /** Raw writes that bypass triggers/indexes, for the "posts changed while the index was absent" case. */
  rawInsertPublished(post: FixturePost): Promise<void>;
  breakSearch(): Promise<() => Promise<void>>;
  authHeaders(): Record<string, string>;
}

async function search(qs: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`${BASE}/api/search${qs}`, { headers }));
  return { status: res.status, headers: res.headers, text: await res.clone().text(), body: (await res.json()) as any };
}
const q = (term: string, extra = '', headers: Record<string, string> = {}) => search(`?q=${encodeURIComponent(term)}${extra}`, headers);
const slugs = (body: any) => (body.docs as Array<{ slug: string }>).map((d) => d.slug);
const sorted = (body: any) => slugs(body).sort();

function defineSuite(label: string, makeDriver: () => Promise<{ driver: Driver; teardown: () => Promise<void> }>, skip: boolean) {
  describe.skipIf(skip)(`search integration on ${label}`, () => {
    let d: Driver;
    let teardown: () => Promise<void>;

    beforeAll(async () => {
      ({ driver: d, teardown } = await makeDriver());
      for (const post of fixture) await d.create(post);
      // Lifecycle changes that must be reflected by the index: unpublish, delete, rename.
      await d.setStatus('uq', 'draft');
      await d.remove('xq');
      await d.update('ren', { title: 'Renamed Title Beta' });
    }, 180_000);
    afterAll(async () => {
      getPayloadSpy.override = null;
      await teardown?.();
    });

    it('1. create, update, unpublish, republish and delete are each reflected', async () => {
      await d.create({ slug: 'zeta', title: 'Lifecycle Probe Zeta', excerpt: 'first excerpt', status: 'published', publishedAt: '2026-02-01T00:00:00.000Z' });
      expect(slugs((await q('zeta')).body)).toEqual(['zeta']);
      await d.update('zeta', { title: 'Lifecycle Probe Omega' });
      expect((await q('zeta')).body.docs).toEqual([]);
      expect(slugs((await q('omega')).body)).toEqual(['zeta']);
      await d.update('zeta', { excerpt: 'mentions kappa now' });
      expect(slugs((await q('kappa')).body)).toEqual(['zeta']);
      await d.setStatus('zeta', 'draft');
      expect((await q('omega')).body.docs).toEqual([]);
      expect((await q('kappa')).body.docs).toEqual([]);
      await d.setStatus('zeta', 'published');
      expect(slugs((await q('omega')).body)).toEqual(['zeta']);
      await d.remove('zeta');
      expect((await q('omega')).body.docs).toEqual([]);
    });

    it('2. returns published posts only, and the earlier unpublish, delete and rename are visible', async () => {
      const res = await q('quantum');
      expect(res.status).toBe(200);
      expect(sorted(res.body)).toEqual(['cf', 'pq', 'qc', 'qg']);
      for (const gone of ['draft', 'unpublished', 'deleted']) expect((await q(gone)).body.docs, gone).toEqual([]);
      expect(slugs((await q('alpha')).body)).toEqual([]);
      expect(slugs((await q('renamed')).body)).toEqual(['ren']);
    });

    it('2. a paid post shows title and excerpt only, and its body text never appears', async () => {
      const res = await q('masterclass');
      expect(slugs(res.body)).toEqual(['pq']);
      expect(Object.keys(res.body.docs[0]).sort()).toEqual(['excerpt', 'id', 'publishedAt', 'slug', 'title']);
      expect(res.body.docs[0].excerpt).toBe('members only teaser');
      for (const term of ['quantum', 'masterclass', 'teaser']) {
        const raw = (await q(term)).text;
        expect(raw, term).not.toContain(BODY_TOKEN);
        expect(raw, term).not.toContain('"content"');
        expect(raw, term).not.toContain('isPaid');
      }
      // The body is not indexed, so searching for its token finds nothing.
      expect((await q(BODY_TOKEN)).body.docs).toEqual([]);
    });

    it('2. handles CJK and punctuation-heavy titles', async () => {
      expect(slugs((await q('量子')).body)).toEqual(['cjk']);
      expect(slugs((await q('你好')).body)).toEqual(['cjk']);
      expect(slugs((await q('rust')).body)).toEqual(['punct']);
      expect(slugs((await q('reilly')).body)).toEqual(['punct']);
      // A literal "%" or "_" in the query is stripped to nothing, so it cannot act as a LIKE wildcard.
      expect((await q('%_')).body.docs).toEqual([]);
    });

    const INJECTIONS = ['"foo OR NEAR(bar', "'; DROP TABLE posts;--", 'title:*', 'a & b | !c', '"unterminated', ')))', '*', 'x\u0000y', 'a\u0001b\u001fc', 'NOT quantum', 'quantum" AND "x', ':*', "' OR 1=1 --"];
    it.each(INJECTIONS)('3. injection %j is inert: 200 and posts untouched', async (raw) => {
      const before = await d.postCount();
      const res = await q(raw);
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(Array.isArray(res.body.docs)).toBe(true);
      expect(await d.postCount()).toBe(before);
      expect((await d.ftsObjects()).length).toBeGreaterThan(0);
    });
    it('3. a 200-character injection string is accepted, 201 is a 400, and neither is a 500', async () => {
      expect((await q(`"${'a OR '.repeat(39)}`.slice(0, 200))).status).toBe(200);
      expect((await q(`"${'x'.repeat(200)}`)).status).toBe(400);
    });
    it('3. the query echo contains word tokens only', async () => {
      expect((await q('foo OR NEAR(bar')).body.query).toBe('foo or near bar');
      expect((await q("'; DROP TABLE posts;--")).body.query).toBe('drop table posts');
    });

    it('4. bounds, defaults and 400s', async () => {
      for (const extra of ['&limit=0', '&limit=51', '&limit=1.5', '&limit=abc', '&page=0', '&page=21', '&page=1.5', '&limit=-1']) {
        const res = await q('quantum', extra);
        expect(res.status, extra).toBe(400);
        expect(res.headers.get('cache-control'), extra).toBe('no-store');
      }
      const long = await q('a'.repeat(201));
      expect(long.status).toBe(400);
      expect(long.headers.get('cache-control')).toBe('no-store');
      // Defaults are limit=10, page=1: same as passing them explicitly.
      expect((await q('quantum')).body).toEqual((await q('quantum', '&limit=10&page=1')).body);
      expect(slugs((await q('quantum', '&limit=2')).body)).toHaveLength(2);
      const p1 = slugs((await q('quantum', '&limit=2&page=1')).body);
      const p2 = slugs((await q('quantum', '&limit=2&page=2')).body);
      expect(p2).toHaveLength(2);
      expect(new Set([...p1, ...p2]).size).toBe(4);
      expect((await q('quantum', '&limit=2&page=3')).body.docs).toEqual([]);
      expect((await q('quantum', '&limit=50&page=20')).status).toBe(200);
    });
    it('4. an empty, blank or symbol-only q is 200 with no docs', async () => {
      for (const qs of ['', '?q=', '?q=%20%20', '?q=***', '?q=%00']) {
        const res = await search(qs);
        expect(res.status, qs).toBe(200);
        expect(res.body, qs).toEqual({ docs: [], query: '' });
      }
    });

    it('5. records the id sets used for the cross-dialect comparison', async () => {
      for (const term of COMPARE_QUERIES) {
        const res = await q(term, '&limit=50');
        expect(res.status, term).toBe(200);
        crossDialect[d.name][term] = sorted(res.body);
      }
      expect(crossDialect[d.name]['quantum']).toEqual(['cf', 'pq', 'qc', 'qg']);
    });

    it('6. anonymous 200 is public-cacheable with no cookie', async () => {
      const res = await q('quantum');
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('content-type')).toContain('application/json');
    });
    it('6. an authenticated 200 is private/no-store with the same result set', async () => {
      const anon = await q('quantum');
      const authed = await q('quantum', '', d.authHeaders());
      expect(authed.status).toBe(200);
      expect(authed.headers.get('cache-control')).toBe('private, no-store');
      expect(authed.headers.get('set-cookie')).toBeNull();
      expect(authed.body).toEqual(anon.body);
    });
    it('6. a 400 is no-store without a cookie', async () => {
      const res = await q('quantum', '&limit=0');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toBeNull();
    });
    it('6. a database error is a 500 with no-store, no cookie and nothing sensitive in body or log', async () => {
      const restore = await d.breakSearch();
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const res = await q('quantum');
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: 'Search failed' });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(res.text + JSON.stringify(log.mock.calls)).not.toMatch(/SELECT|posts_fts|relation|no such table|\/tmp/i);
      } finally {
        log.mockRestore();
        await restore();
      }
      expect((await q('quantum')).status).toBe(200);
    });

    it('7. down then up on a database that already has posts restores the index (published only), and re-running up is idempotent', async () => {
      const before = sorted((await q('quantum', '&limit=50')).body);
      await d.migrateDown();
      // Changes made while the index is absent must be picked up by the backfill.
      await d.rawInsertPublished({ slug: 'late', title: 'Quantum Latecomer', excerpt: 'inserted while the index was absent', status: 'published', publishedAt: '2026-03-01T00:00:00.000Z' });
      await d.rawInsertPublished({ slug: 'late-draft', title: 'Quantum Latecomer Draft', excerpt: 'draft', status: 'draft', publishedAt: '2026-03-02T00:00:00.000Z' });
      await d.migrateUp();
      const after = sorted((await q('quantum', '&limit=50')).body);
      expect(after).toEqual([...before, 'late'].sort());
      await d.migrateUp();
      expect(sorted((await q('quantum', '&limit=50')).body)).toEqual(after);
      // Triggers/indexes are live again.
      await d.setStatus('late', 'draft');
      expect(sorted((await q('quantum', '&limit=50')).body)).toEqual(before);
      await d.remove('late');
      await d.remove('late-draft');
    });
  });
}

// ---------------------------------------------------------------- SQLite (real Payload, real migration)
defineSuite(
  'SQLite (real Payload Local API)',
  async () => {
    const h: PayloadHarness = await bootPayload('cms-m8-int-search-');
    const drizzle = () => h.payload.db.drizzle;
    const all = async (text: string) => (await drizzle().all(text)) as any[];
    // The harness pushes the schema from the config, so the migration's own objects are applied by running it for real.
    await sqliteMigration.up({ db: drizzle() } as never);
    const user = await createUser(h.payload, ['editor']);
    const token = (await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } })).token as string;
    const ids = new Map<string, number | string>();
    const lexical = (text: string) => ({
      root: {
        type: 'root', format: '', indent: 0, version: 1, direction: null,
        children: [{ type: 'paragraph', format: '', indent: 0, version: 1, direction: null, children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }] }],
      },
    });
    const idOf = (slug: string) => {
      const id = ids.get(slug);
      if (id === undefined) throw new Error(`unknown fixture slug ${slug}`);
      return id;
    };
    const driver: Driver = {
      name: 'sqlite',
      async create(p) {
        const doc = await h.payload.create({
          collection: 'posts',
          data: {
            title: p.title, slug: p.slug, excerpt: p.excerpt, isPaid: p.isPaid === true, _status: p.status, publishedAt: p.publishedAt,
            ...(p.content ? { content: lexical(p.content) } : {}),
          },
          overrideAccess: true,
        });
        ids.set(p.slug, doc.id);
      },
      async update(slug, data) {
        await h.payload.update({ collection: 'posts', id: idOf(slug), data, overrideAccess: true });
      },
      async setStatus(slug, status) {
        await h.payload.update({ collection: 'posts', id: idOf(slug), data: { _status: status }, overrideAccess: true });
      },
      async remove(slug) {
        await h.payload.delete({ collection: 'posts', id: idOf(slug), overrideAccess: true });
        ids.delete(slug);
      },
      async postCount() {
        return Number((await all('SELECT COUNT(*) AS n FROM posts'))[0].n);
      },
      async ftsObjects() {
        return (await all(`SELECT name FROM sqlite_master WHERE name LIKE 'posts_fts%'`)).map((r) => String(r.name));
      },
      migrateDown: () => sqliteMigration.down({ db: drizzle() } as never),
      migrateUp: () => sqliteMigration.up({ db: drizzle() } as never),
      async rawInsertPublished(p) {
        const now = new Date().toISOString();
        await drizzle().run(
          `INSERT INTO posts (title, slug, excerpt, _status, published_at, updated_at, created_at) VALUES ('${p.title}', '${p.slug}', '${p.excerpt}', '${p.status}', '${p.publishedAt}', '${now}', '${now}')` as never,
        );
        const row = (await all(`SELECT id FROM posts WHERE slug = '${p.slug}'`))[0];
        ids.set(p.slug, row.id);
      },
      async breakSearch() {
        // Dropping the FTS table makes the MATCH statement fail, which is a database error from the route's point of view.
        await sqliteMigration.down({ db: drizzle() } as never);
        return async () => {
          await sqliteMigration.up({ db: drizzle() } as never);
        };
      },
      authHeaders: () => ({ authorization: `JWT ${token}` }),
    };
    return { driver, teardown: () => h.cleanup() };
  },
  false,
);

// ---------------------------------------------------------------- PostgreSQL (live, isolated schema, same migration)
defineSuite(
  'PostgreSQL (live, isolated schema)',
  async () => {
    const pg: IsolatedPostgresSchema = await createIsolatedPostgresSchema('m8_int_search', assertSafeTestPostgresUri(process.env));
    await pg.pool.query(
      `CREATE TABLE posts (id serial PRIMARY KEY, title varchar NOT NULL, slug varchar NOT NULL UNIQUE, excerpt varchar, content jsonb, is_paid boolean DEFAULT false, _status varchar DEFAULT 'draft', published_at timestamptz)`,
    );
    const fake = createPostgresPayloadDb(pg);
    const drizzle = (fake.db as any).drizzle;
    await postgresMigration.up({ db: drizzle } as never);
    getPayloadSpy.override = () => ({
      ...fake,
      // The route only checks that `auth` yields a user: any Authorization header counts as signed in.
      auth: async ({ headers }: { headers: Headers }) => ({ user: headers.get('authorization') ? { id: 1 } : null }),
      findGlobal: async () => ({ visibility: {} }),
    });
    const driver: Driver = {
      name: 'postgres',
      async create(p) {
        await pg.pool.query(
          `INSERT INTO posts (title, slug, excerpt, content, is_paid, _status, published_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
          [p.title, p.slug, p.excerpt, p.content ? JSON.stringify({ text: p.content }) : null, p.isPaid === true, p.status, p.publishedAt],
        );
      },
      async update(slug, data) {
        if (data.title !== undefined) await pg.pool.query('UPDATE posts SET title = $1 WHERE slug = $2', [data.title, slug]);
        if (data.excerpt !== undefined) await pg.pool.query('UPDATE posts SET excerpt = $1 WHERE slug = $2', [data.excerpt, slug]);
      },
      async setStatus(slug, status) {
        await pg.pool.query('UPDATE posts SET _status = $1 WHERE slug = $2', [status, slug]);
      },
      async remove(slug) {
        await pg.pool.query('DELETE FROM posts WHERE slug = $1', [slug]);
      },
      async postCount() {
        return Number((await pg.pool.query('SELECT COUNT(*) AS n FROM posts')).rows[0].n);
      },
      async ftsObjects() {
        return (await pg.admin.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE $2', [pg.schema, 'posts_fts%'])).rows.map((r) => String(r.indexname));
      },
      migrateDown: () => postgresMigration.down({ db: drizzle } as never),
      migrateUp: () => postgresMigration.up({ db: drizzle } as never),
      async rawInsertPublished(p) {
        await driver.create(p);
      },
      async breakSearch() {
        await pg.pool.query('ALTER TABLE posts RENAME TO posts_hidden');
        return async () => {
          await pg.pool.query('ALTER TABLE posts_hidden RENAME TO posts');
        };
      },
      authHeaders: () => ({ authorization: 'JWT any-token' }),
    };
    return { driver, teardown: () => pg.drop() };
  },
  !hasTestPostgres,
);

describe.skipIf(!hasTestPostgres)('5. SQLite and PostgreSQL agree on the same fixture', () => {
  it.each(COMPARE_QUERIES)('same id set for %j', (term) => {
    expect(crossDialect.postgres[term], `postgres ${term}`).toBeDefined();
    expect(crossDialect.sqlite[term], `sqlite ${term}`).toBeDefined();
    expect(crossDialect.postgres[term]).toEqual(crossDialect.sqlite[term]);
  });
});
