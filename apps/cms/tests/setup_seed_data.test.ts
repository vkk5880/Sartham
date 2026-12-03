import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness, uniqueEmail } from './helpers/payloadHarness';
import { NonPrimaryWriterError, QuiescingError } from '@/lib/lifecycle/quiesce';
import { SETUP_ARCHETYPE_IDS, type SetupArchetypeId } from '@/lib/setup/contracts';
import {
  SETUP_GATEWAY_SYNC_KV_KEY,
  SETUP_QUIESCE_RETRY_AFTER_SECONDS,
  getPendingGatewaySyncState,
  mapQuiescingErrorToHttpResponse,
  retryPendingGatewaySync,
  seedArchetypeData,
} from '@/lib/setup/seedData';

let h: PayloadHarness;
const savedEnv = { url: process.env.GATEWAY_INTERNAL_URL, secret: process.env.INTERNAL_HMAC_SECRET };

beforeAll(async () => {
  h = await bootPayload('cms-m6-seed-');
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (savedEnv.url === undefined) delete process.env.GATEWAY_INTERNAL_URL;
  else process.env.GATEWAY_INTERNAL_URL = savedEnv.url;
  if (savedEnv.secret === undefined) delete process.env.INTERNAL_HMAC_SECRET;
  else process.env.INTERNAL_HMAC_SECRET = savedEnv.secret;
});

const context = { siteName: 'Acme', tagline: 'Seeded site', siteUrl: 'https://acme.test' };

async function tableNames(req?: unknown): Promise<string[]> {
  const { executeRawSql } = await import('@/lib/schemas/migrationRunner');
  const res = await executeRawSql(h.payload, "SELECT name FROM sqlite_master WHERE type = 'table'", [], { req: req as never });
  return res.rows.map((r) => String(r.name));
}

async function count(collection: string, req?: unknown, where?: unknown): Promise<number> {
  const res = await h.payload.count({ collection, overrideAccess: true, ...(req ? { req } : {}), ...(where ? { where } : {}) });
  return res.totalDocs;
}

function gatewayFetch(status: number) {
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(null, { status });
  });
  process.env.GATEWAY_INTERNAL_URL = 'http://127.0.0.1:9';
  process.env.INTERNAL_HMAC_SECRET = 's'.repeat(48);
  vi.stubGlobal('fetch', fetchImpl);
  return { calls, fetchImpl };
}

/** Seeds inside a caller-owned transaction, runs `check`, then rolls back. */
async function seedInRolledBackTransaction(
  archetype: SetupArchetypeId,
  check: (req: any, result: Awaited<ReturnType<typeof seedArchetypeData>>) => Promise<void>,
) {
  const txId = await h.payload.db.beginTransaction();
  const req: any = { payload: h.payload, transactionID: txId, context: {} };
  try {
    const admin = await h.payload.create({
      collection: 'users',
      data: { email: uniqueEmail('root'), password: 'Str0ng!Passphrase', roles: ['superadmin'], name: 'Root' },
      overrideAccess: true,
      req,
    });
    const result = await seedArchetypeData({
      payload: h.payload,
      archetype,
      ...context,
      adminUserId: admin.id,
      req,
      reuseActiveWriterScope: true,
      skipPostCommitPurge: true,
    });
    await check(req, result);
  } finally {
    await h.payload.db.rollbackTransaction(txId);
  }
}

describe('seedArchetypeData inside a shared transaction', () => {
  it.each(SETUP_ARCHETYPE_IDS)('seeds %s within 10 s, resolves symbolic keys and rolls back cleanly', async (archetype) => {
    const before = await tableNames();
    const { fetchImpl } = gatewayFetch(200);
    await seedInRolledBackTransaction(archetype, async (req, result) => {
      expect(result.archetype).toBe(archetype);
      expect(result.durationMs).toBeLessThan(10_000);
      expect(fetchImpl).not.toHaveBeenCalled();

      const tokens = await h.payload.findGlobal({ slug: 'theme-tokens', req, overrideAccess: true });
      expect(tokens.activeThemeSlug).toBe('editorial-newsroom');

      const pages = await h.payload.find({ collection: 'pages', req, overrideAccess: true, draft: true, limit: 50 });
      expect(pages.totalDocs).toBe(result.seededCounts.pages);
      for (const page of pages.docs) {
        expect(page._status).toBe('published');
        expect(JSON.stringify(page.blocks ?? [])).not.toContain('formKey');
      }

      const menus = await h.payload.find({ collection: 'navigation-menus', req, overrideAccess: true, limit: 10, depth: 0 });
      for (const menu of menus.docs) {
        for (const item of menu.items ?? []) {
          if (item.type === 'internal') expect(item.doc?.value).toBeTruthy();
        }
      }

      const routes = await h.payload.find({ collection: 'template-routes', req, overrideAccess: true, limit: 10 });
      expect(routes.totalDocs).toBe(result.seededCounts.templateRoutes);

      if (archetype === 'editorial-newsroom') {
        expect(await count('posts', req, { _status: { equals: 'published' } })).toBe(5);
        const post = (await h.payload.find({ collection: 'posts', req, overrideAccess: true, depth: 0, limit: 1 })).docs[0];
        expect(post.author).toBeTruthy();
        expect(tokens.presetId).toBe('newsroom-classic');
      }
      if (archetype === 'business-agency') {
        const form = (await h.payload.find({ collection: 'forms', req, overrideAccess: true, limit: 1 })).docs[0];
        expect(form.title).toBe('Contact Us');
        const contact = (await h.payload.find({ collection: 'pages', req, overrideAccess: true, where: { slug: { equals: 'contact' } }, depth: 0 })).docs[0];
        const block = contact.blocks.find((b: any) => b.blockType === 'contact-form');
        expect(String(block.form?.id ?? block.form)).toBe(String(form.id));
        const header = await h.payload.findGlobal({ slug: 'header', req, overrideAccess: true, depth: 0 });
        expect(header.menu).toBeTruthy();
      }
      if (archetype === 'directory-listings') {
        expect(await count('custom_entries', req, { schemaSlug: { equals: 'listings' } })).toBe(3);
      }
      if (archetype === 'storefront-shop') {
        const { executeRawSql } = await import('@/lib/schemas/migrationRunner');
        const rows = await executeRawSql(h.payload, 'SELECT slug, price FROM "ext_products" ORDER BY id', [], { req });
        expect(rows.rows.map((r) => r.slug)).toEqual(['starter-kit', 'pro-license', 'studio-desk']);
        expect(Number(rows.rows[0]?.price)).toBe(49);
      }
      if (archetype === 'headless-api') {
        expect(await count('pages', req)).toBe(0);
        expect(await count('custom_entries', req, { schemaSlug: { equals: 'api_items' } })).toBe(1);
        expect(await count('custom_entry_unique_keys', req)).toBe(1);
        expect(result.headlessSummary?.extEndpoint).toBe('/api/ext/api_items');
      }
      expect((await tableNames(req)).filter((t) => t.startsWith('pages_blocks_'))).toEqual([]);
    });

    // Nothing survives the rollback, including ext_<slug> tables.
    expect(await count('pages')).toBe(0);
    expect(await count('posts')).toBe(0);
    expect(await count('_custom_schemas')).toBe(0);
    expect(await count('custom_entries')).toBe(0);
    expect(await count('users')).toBe(0);
    expect(await tableNames()).toEqual(before);
  }, 60_000);
});

describe('seedArchetypeData standalone', () => {
  it('commits once, then sends exactly one setup_completed purge with reloadRoutes', async () => {
    await h.payload.create({
      collection: 'users',
      data: { email: uniqueEmail('admin'), password: 'Str0ng!Passphrase', roles: ['superadmin'], name: 'Admin' },
      overrideAccess: true,
    });
    const { calls } = gatewayFetch(200);
    const result = await seedArchetypeData({ payload: h.payload, archetype: 'storefront-shop', ...context });
    expect(calls).toEqual([{ mode: 'version_bump', paths: [], reason: 'setup_completed', reloadRoutes: true }]);
    expect(result.gatewaySync?.pending).toBe(false);
    expect(await count('pages')).toBe(1);
    expect((await tableNames()).includes('ext_products')).toBe(true);
    expect((await tableNames()).filter((t) => t.startsWith('pages_blocks_'))).toEqual([]);

    // Re-running never duplicates.
    await seedArchetypeData({ payload: h.payload, archetype: 'storefront-shop', ...context });
    expect(await count('pages')).toBe(1);
    expect(await count('posts')).toBe(1);
    expect(await count('template-routes')).toBe(3);
    expect(await count('_custom_schemas')).toBe(1);
    const { executeRawSql } = await import('@/lib/schemas/migrationRunner');
    const rows = await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "ext_products"');
    expect(Number(rows.rows[0]?.n)).toBe(3);
  }, 60_000);

  it('stores a pending gateway sync on outage without rolling back, and retries it', async () => {
    gatewayFetch(503);
    const result = await seedArchetypeData({ payload: h.payload, archetype: 'business-agency', ...context });
    expect(result.gatewaySync?.pending).toBe(true);
    expect(await count('forms')).toBe(1);
    const pending = await getPendingGatewaySyncState(h.payload);
    expect(pending).toMatchObject({ pending: true, reason: 'setup_completed' });
    expect(await h.payload.kv.get(SETUP_GATEWAY_SYNC_KV_KEY)).not.toBeNull();

    vi.unstubAllGlobals();
    gatewayFetch(200);
    const retried = await retryPendingGatewaySync(h.payload);
    expect(retried?.pending).toBe(false);
    expect(await getPendingGatewaySyncState(h.payload)).toBeNull();
    expect(await retryPendingGatewaySync(h.payload)).toBeNull();
  }, 60_000);

  it('rolls back every row and the ext table when a write fails mid-seed', async () => {
    const pagesBefore = await count('pages');
    const schemasBefore = await count('_custom_schemas');
    const original = h.payload.create.bind(h.payload);
    const spy = vi.spyOn(h.payload, 'create').mockImplementation(async (args: any) => {
      if (args.collection === 'posts') throw new Error('injected failure');
      return original(args);
    });
    try {
      await expect(seedArchetypeData({ payload: h.payload, archetype: 'editorial-newsroom', ...context })).rejects.toThrow(
        'injected failure',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await count('pages')).toBe(pagesBefore);
    expect(await count('pages', undefined, { slug: { equals: 'about' } })).toBe(0);
    expect(await count('_custom_schemas')).toBe(schemasBefore);
  }, 60_000);
});

describe('quiesce mapping and source rules', () => {
  it('maps QuiescingError and NonPrimaryWriterError to 503 with Retry-After 30', () => {
    expect(SETUP_QUIESCE_RETRY_AFTER_SECONDS).toBe(30);
    expect(mapQuiescingErrorToHttpResponse(new QuiescingError())).toMatchObject({ status: 503, retryAfterSeconds: 30 });
    expect(mapQuiescingErrorToHttpResponse(new NonPrimaryWriterError())).toMatchObject({ status: 503, retryAfterSeconds: 30 });
    expect(mapQuiescingErrorToHttpResponse(new Error('other'))).toBeNull();
  });

  it('never creates users, .installed or audit logs, and never imports a payment SDK', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/setup/seedData.ts'), 'utf8');
    expect(source).not.toMatch(/create\(\{\s*collection:\s*'users'/);
    expect(source).not.toMatch(/\.installed|audit-logs|stripe/i);
    expect(source).toContain('disableRevalidate: true');
  });

  it('keeps TemplateRoutes purges suppressible only through server-set context', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/collections/TemplateRoutes.ts'), 'utf8');
    expect(source).toMatch(/disableRevalidate === true \|\| ctx\?\.skipPurge === true/);
  });
});
