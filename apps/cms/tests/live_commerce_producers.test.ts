import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { actorFromUser, createEntry } from '@/lib/schemas/extQueryExecutor';
import { resolveCustomEntryLiveSlots } from '@/lib/schemas/liveSlotResolver';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';

const holder = vi.hoisted(() => ({ payload: null as any, user: null as any }));

vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return {
    ...actual,
    getPayload: async (...args: Parameters<typeof actual.getPayload>) => {
      if (!holder.payload) return actual.getPayload(...args);
      const proxy = Object.create(holder.payload);
      proxy.auth = async () => ({ user: holder.user });
      return proxy;
    },
  };
});

import { GET as LIVE_QUERY } from '@/app/api/live-query/route';

const editor = actorFromUser({ id: 1, roles: ['editor'] });
const publicRead = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };
const query = (keys: string) => LIVE_QUERY(new Request(`http://cms.test/api/live-query?keys=${encodeURIComponent(keys)}`));

const productFields = [
  { name: 'sku', type: 'text', liveSlotPublic: false },
  { name: 'price', type: 'number', liveSlotPublic: true },
  { name: 'stock', type: 'number', liveSlotPublic: true },
  { name: 'cost', type: 'number', liveSlotPublic: false },
  { name: 'catalog_status', type: 'text', liveSlotPublic: false },
];

/** One Payload boot per file: Payload caches the instance, so a second boot would reuse a destroyed one. */
let h: PayloadHarness;
let mugId: string;

beforeAll(async () => {
  h = await bootPayload('cms-m7-commerce-');
  holder.payload = h.payload;
  // Table engine, as in the storefront shop seed (ext_products). jsonb is covered by inventory.
  await publishSchema(h.payload, { definition: { slug: 'products', label: 'Products', storageEngine: 'table', rbacRules: publicRead, fields: productFields } as never });
  await createEntry(h.payload, 'products', { slug: 'mug', status: 'published', sku: 'MUG-1', price: 29.99, stock: 7, cost: 4, catalog_status: 'active' }, editor);
  await createEntry(h.payload, 'products', { slug: 'old-mug', status: 'published', sku: 'MUG-OLD', price: 5, stock: 1, cost: 1, catalog_status: 'archived' }, editor);
  await createEntry(h.payload, 'products', { slug: 'draft-mug', status: 'draft', sku: 'MUG-D', price: 9, stock: 2, cost: 1, catalog_status: 'active' }, editor);
  await publishSchema(h.payload, {
    definition: { slug: 'inventory', label: 'Inventory', rbacRules: publicRead, fields: [{ name: 'stock', type: 'number', liveSlotPublic: true }, { name: 'cost', type: 'number', liveSlotPublic: false }] } as never,
  });
  await createEntry(h.payload, 'inventory', { slug: 'mug', status: 'published', stock: 12, cost: 3 }, editor);
  await createEntry(h.payload, 'inventory', { slug: 'draft-mug', status: 'draft', stock: 1, cost: 1 }, editor);
  await publishSchema(h.payload, { definition: { slug: 'vault', label: 'Vault', rbacRules: { ...publicRead, read: 'editor' }, fields: [{ name: 'price', type: 'number', liveSlotPublic: true }] } as never });
  await createEntry(h.payload, 'vault', { slug: 'x', status: 'published', price: 1 }, editor);
  mugId = String((await executeRawSql(h.payload, 'SELECT "id" FROM "ext_products" WHERE "slug" = ?', ['mug'])).rows[0]!.id);
}, 120_000);
afterAll(async () => h?.cleanup());

describe('Door 1 price and stock keys', () => {
  it('serves published price and stock from the table engine by id and slug, never cost or sku', async () => {
    const res = await resolveCustomEntryLiveSlots(h.payload, ['ext_products:price:mug', `ext_products:stock:${mugId}`, 'ext_products:cost:mug', 'ext_products:sku:mug', 'ext_products:price:draft-mug', 'ext_products:price:nope']);
    expect(res).toEqual({ 'ext_products:price:mug': 29.99, [`ext_products:stock:${mugId}`]: 7 });
  });

  it('serves published stock from the jsonb engine and omits cost, drafts, unknown ids and non-public schemas', async () => {
    const res = await resolveCustomEntryLiveSlots(h.payload, ['inventory:stock:mug', 'inventory:cost:mug', 'inventory:stock:draft-mug', 'inventory:stock:nope', 'vault:price:x', 'products:price:mug']);
    expect(res).toEqual({ 'inventory:stock:mug': 12 });
  });
});

describe('custom:commerce_* keys', () => {
  it('resolve by sku, id and slug', async () => {
    const res = await resolveCustomEntryLiveSlots(h.payload, ['custom:commerce_price:MUG-1', `custom:commerce_price:${mugId}`, 'custom:commerce_price:mug', 'custom:commerce_stock:MUG-1', 'custom:commerce_stock:mug']);
    expect(res).toEqual({
      'custom:commerce_price:MUG-1': 29.99,
      [`custom:commerce_price:${mugId}`]: 29.99,
      'custom:commerce_price:mug': 29.99,
      'custom:commerce_stock:MUG-1': 7,
      'custom:commerce_stock:mug': 7,
    });
  });

  it('are omitted for inactive catalog_status, drafts, unknown args, bad args and unknown names', async () => {
    const res = await resolveCustomEntryLiveSlots(h.payload, [
      'custom:commerce_price:MUG-OLD',
      'custom:commerce_price:old-mug',
      'custom:commerce_stock:MUG-D',
      'custom:commerce_price:missing',
      'custom:commerce_price:a..b',
      'custom:commerce_price:%2Fx',
      'custom:commerce_cost:MUG-1',
      'custom:commerce_price',
    ]);
    expect(res).toEqual({});
  });

  it('keeps the sku out of results and never serves a key for the sku field', async () => {
    const res = await resolveCustomEntryLiveSlots(h.payload, ['custom:commerce_sku:MUG-1', 'ext_products:sku:MUG-1']);
    expect(res).toEqual({});
  });
});

describe('/api/live-query commerce producers', () => {
  const HEADER = 'private, no-store';
  const as = (id: number | string | null) => {
    holder.user = id === null ? null : { id, collection: 'users', roles: ['member'], name: 'N' };
  };
  const seedCart = async (table: string, rows: Array<[number, number]>) => {
    await executeRawSql(h.payload, `CREATE TABLE IF NOT EXISTS "${table}" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "user_id" INTEGER, "quantity" INTEGER)`);
    for (const [u, q] of rows) await executeRawSql(h.payload, `INSERT INTO "${table}" ("user_id", "quantity") VALUES (?, ?)`, [u, q]);
  };

  it('rejects unauthenticated requests with 401 and the private header', async () => {
    as(null);
    const res = await query('cart:badge:auth');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe(HEADER);
    expect(await res.json()).toEqual({ error: 'Unauthorized.' });
  });

  it('returns 0 for both keys without a cart table', async () => {
    as(1);
    const res = await query('cart:badge:auth,custom:cart_badge');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(HEADER);
    expect((await res.json()).values).toEqual({ 'cart:badge:auth': 0, 'custom:cart_badge': 0 });
  });

  it('sums only the caller rows from cart_items and prefers ext_cart_items when present', async () => {
    await seedCart('cart_items', [[1, 2], [1, 3], [2, 40]]);
    as(1);
    expect((await (await query('cart:badge:auth,custom:cart_badge')).json()).values).toEqual({ 'cart:badge:auth': 5, 'custom:cart_badge': 5 });
    as(2);
    expect((await (await query('cart:badge:auth')).json()).values).toEqual({ 'cart:badge:auth': 40 });
    as(3);
    expect((await (await query('cart:badge:auth')).json()).values).toEqual({ 'cart:badge:auth': 0 });
    await seedCart('ext_cart_items', [[1, 11]]);
    as(1);
    expect((await (await query('cart:badge:auth')).json()).values).toEqual({ 'cart:badge:auth': 11 });
  });

  it('keeps the users allowlist, other custom keys skipped, and forbids the rest', async () => {
    as(1);
    const res = await query('custom:other_slot,cart:badge:auth');
    expect((await res.json()).values).toEqual({ 'cart:badge:auth': 11 });
    const bad = await query('users:passwordHash:auth');
    expect(bad.status).toBe(403);
    expect(bad.headers.get('cache-control')).toBe(HEADER);
    expect((await query('cart:badge:other')).status).toBe(403);
    expect((await query('cart:total:auth')).status).toBe(403);
  });

  it('answers 400 for malformed and oversized key sets with the header', async () => {
    as(1);
    for (const keys of ['', 'bad key', 'a:b', Array.from({ length: 51 }, () => 'cart:badge:auth').join(',')]) {
      const res = await query(keys);
      expect(res.status, keys).toBe(400);
      expect(res.headers.get('cache-control')).toBe(HEADER);
      expect(await res.json()).toEqual({ error: 'Invalid keys.' });
    }
  });
});
