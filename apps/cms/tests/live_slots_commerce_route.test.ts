import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { actorFromUser, createEntry } from '@/lib/schemas/extQueryExecutor';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';

const holder = vi.hoisted(() => ({ payload: null as any }));

vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return {
    ...actual,
    getPayload: async (...args: Parameters<typeof actual.getPayload>) => holder.payload ?? actual.getPayload(...args),
  };
});

import { GET, POST } from '@/app/api/live-slots/route';

const editor = actorFromUser({ id: 1, roles: ['editor'] });
const publicRead = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };
const fields = [
  { name: 'sku', type: 'text', liveSlotPublic: false },
  { name: 'price', type: 'number', liveSlotPublic: true },
  { name: 'stock', type: 'number', liveSlotPublic: true },
  { name: 'cost', type: 'number', liveSlotPublic: false },
  { name: 'catalog_status', type: 'text', liveSlotPublic: false },
];

const url = (keys: string) => `http://cms.test/api/live-slots?keys=${encodeURIComponent(keys)}`;
const get = (keys: string, headers?: Record<string, string>) => GET(new Request(url(keys), { headers }));

let h: PayloadHarness;

beforeAll(async () => {
  h = await bootPayload('cms-m7-slots-route-');
  holder.payload = h.payload;
  await publishSchema(h.payload, { definition: { slug: 'products', label: 'Products', storageEngine: 'table', rbacRules: publicRead, fields } as never });
  await createEntry(h.payload, 'products', { slug: 'mug', status: 'published', sku: 'MUG-1', price: 29.99, stock: 7, cost: 4, catalog_status: 'active' }, editor);
  await createEntry(h.payload, 'products', { slug: 'old-mug', status: 'published', sku: 'MUG-OLD', price: 5, stock: 1, cost: 1, catalog_status: 'archived' }, editor);
  await createEntry(h.payload, 'products', { slug: 'draft-mug', status: 'draft', sku: 'MUG-D', price: 9, stock: 2, cost: 1, catalog_status: 'active' }, editor);
}, 120_000);
afterAll(async () => h?.cleanup());

describe('/api/live-slots custom commerce keys', () => {
  it('resolves price and stock on GET with no-store', async () => {
    const res = await get('custom:commerce_price:MUG-1,custom:commerce_stock:mug');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await res.json()).values).toEqual({ 'custom:commerce_price:MUG-1': 29.99, 'custom:commerce_stock:mug': 7 });
  });

  it('resolves price and stock on POST', async () => {
    const res = await POST(new Request('http://cms.test/api/live-slots', { method: 'POST', body: JSON.stringify({ slots: ['custom:commerce_price:MUG-1', 'custom:commerce_stock:mug'] }) }));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await res.json()).values).toEqual({ 'custom:commerce_price:MUG-1': 29.99, 'custom:commerce_stock:mug': 7 });
  });

  it('omits archived, draft, unknown, sku and non-commerce custom keys', async () => {
    const res = await get(
      ['custom:commerce_price:MUG-OLD', 'custom:commerce_price:old-mug', 'custom:commerce_stock:MUG-D', 'custom:commerce_price:missing', 'custom:commerce_sku:MUG-1', 'custom:commerce_cost:MUG-1', 'custom:other:MUG-1', 'custom:cart_badge'].join(','),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).values).toEqual({});
  });

  it('returns only the commerce keys from a mixed request', async () => {
    const res = await get('custom:commerce_price:MUG-1,custom:other:x,custom:commerce_price:MUG-OLD');
    expect((await res.json()).values).toEqual({ 'custom:commerce_price:MUG-1': 29.99 });
  });

  it('ignores Cookie and Authorization headers', async () => {
    const keys = 'custom:commerce_price:MUG-1,custom:commerce_stock:mug';
    const plain = await get(keys);
    const withCreds = await get(keys, { Cookie: 'payload-token=abc', Authorization: 'JWT abc' });
    expect(withCreds.status).toBe(plain.status);
    expect(withCreds.headers.get('Cache-Control')).toBe('no-store');
    expect(await withCreds.json()).toEqual(await plain.json());
  });
});
