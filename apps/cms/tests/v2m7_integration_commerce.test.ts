import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { actorFromUser, createEntry } from '@/lib/schemas/extQueryExecutor';
import { resolveCustomEntryLiveSlots } from '@/lib/schemas/liveSlotResolver';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import { CartCountBadge } from '@/components/slots/CartCountBadge';
import { PriceField } from '@/components/slots/PriceField';
import { StockBadge } from '@/components/slots/StockBadge';

/**
 * V2-M7 5.1 (commerce half). The Node producers run against the shared fixture
 * `fixtures/v2m7_commerce_vectors.json` on a real Payload boot (temp SQLite). The Go test
 * `apps/gateway/internal/hydrator/v2m7_parity_test.go` seeds its own temp DB from the SAME file.
 */

interface FxEntry {
  id: number;
  slug: string;
  status: string;
  data: Record<string, unknown>;
}
interface FxSchema {
  slug: string;
  label: string;
  storageEngine: 'table' | 'jsonb' | 'both';
  rbacRules: Record<string, string>;
  fields: Array<Record<string, unknown>>;
  entries: FxEntry[];
}
interface FxCase {
  key: string;
  caller: string;
  engine: 'table' | 'jsonb' | 'any';
  expected: number | 'absent';
}
interface FxCart {
  key: string;
  caller: string;
  tables: 'cart_items' | 'both';
  expected: number | 'absent';
}
interface Fixture {
  schemas: FxSchema[];
  users: Array<{ id: number }>;
  cart: { cart_items: Array<{ user_id: number; quantity: number }>; ext_cart_items: Array<{ user_id: number; quantity: number }> };
  cases: FxCase[];
  cartCases: FxCart[];
  wrapperKeys: Array<{ component: string; props: Record<string, unknown>; key: string }>;
  unavailableWrappers: Array<{ component: string; props: Record<string, unknown> }>;
}

const fx = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/v2m7_commerce_vectors.json', import.meta.url)), 'utf8')) as Fixture;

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
import { GET as LIVE_SLOTS } from '@/app/api/live-slots/route';

const editor = actorFromUser({ id: 1, roles: ['editor'] });
const PRIVATE = 'private, no-store';
const components: Record<string, (props: any) => any> = { PriceField, StockBadge, CartCountBadge };

const slotsGet = (keys: string) => LIVE_SLOTS(new Request(`http://cms.test/api/live-slots?keys=${encodeURIComponent(keys)}`));
const queryGet = (keys: string) => LIVE_QUERY(new Request(`http://cms.test/api/live-query?keys=${encodeURIComponent(keys)}`));
const as = (caller: string) => {
  holder.user = caller === 'anonymous' ? null : { id: Number(caller), collection: 'users', roles: ['member'], name: 'N' };
};
const sql = (text: string, params: unknown[] = []) => executeRawSql(h.payload, text, params);

let h: PayloadHarness;

async function setEngine(engine: 'table' | 'jsonb'): Promise<void> {
  await sql('UPDATE "custom_schemas" SET "storage_engine" = ? WHERE "slug" = ?', [engine, 'products']);
}

async function seedCart(table: string, rows: Array<{ user_id: number; quantity: number }>): Promise<void> {
  await sql(`CREATE TABLE IF NOT EXISTS "${table}" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "user_id" INTEGER, "quantity" INTEGER)`);
  for (const r of rows) await sql(`INSERT INTO "${table}" ("user_id", "quantity") VALUES (?, ?)`, [r.user_id, r.quantity]);
}

beforeAll(async () => {
  h = await bootPayload('cms-m7-int-commerce-');
  holder.payload = h.payload;
  const now = new Date().toISOString();
  for (const schema of fx.schemas) {
    const engine = schema.storageEngine === 'both' ? 'table' : schema.storageEngine;
    const { entries, storageEngine: _ignored, ...rest } = schema;
    await publishSchema(h.payload, { definition: { ...rest, storageEngine: engine } as never });
    for (const e of entries) {
      await createEntry(h.payload, schema.slug, { slug: e.slug, status: e.status, ...e.data }, editor);
      const target = engine === 'table' ? `"ext_${schema.slug}"` : '"custom_entries"';
      const where = engine === 'table' ? '"slug" = ?' : '"schema_slug" = ? AND "slug" = ?';
      await sql(`UPDATE ${target} SET "id" = ? WHERE ${where}`, engine === 'table' ? [e.id, e.slug] : [e.id, schema.slug, e.slug]);
    }
    if (schema.storageEngine === 'both') {
      for (const e of entries) {
        await sql('INSERT INTO "custom_entries" ("id", "schema_slug", "slug", "status", "data", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?, ?, ?)', [
          e.id,
          schema.slug,
          e.slug,
          e.status,
          JSON.stringify(e.data),
          now,
          now,
        ]);
      }
    }
  }
}, 120_000);
afterAll(async () => h?.cleanup());

describe('fixture sanity', () => {
  it('has both engines, both cart tables and anonymous plus user callers', () => {
    expect(new Set(fx.cases.map((c) => c.engine))).toEqual(new Set(['table', 'jsonb', 'any']));
    expect(new Set(fx.cartCases.map((c) => c.tables))).toEqual(new Set(['cart_items', 'both']));
    expect(new Set(fx.cases.map((c) => c.caller))).toEqual(new Set(['anonymous', '1']));
    expect(fx.cases.filter((c) => c.expected === 'absent').length).toBeGreaterThan(10);
  });

  it('seeded the table engine and the jsonb engine with the fixture ids', async () => {
    const t = await sql('SELECT "id", "slug" FROM "ext_products" ORDER BY "id"');
    expect(t.rows.map((r) => `${r.id}:${r.slug}`)).toEqual(['5:mug', '6:old-mug', '7:draft-mug']);
    const j = await sql('SELECT "id", "slug" FROM "custom_entries" WHERE "schema_slug" = ? ORDER BY "id"', ['products']);
    expect(j.rows.map((r) => `${r.id}:${r.slug}`)).toEqual(['5:mug', '6:old-mug', '7:draft-mug']);
  });
});

for (const engine of ['table', 'jsonb'] as const) {
  describe(`products on the ${engine} engine`, () => {
    const cases = fx.cases.filter((c) => c.engine === engine || c.engine === 'any');
    const keys = [...new Set(cases.map((c) => c.key))];

    it('resolveCustomEntryLiveSlots matches the fixture (values and absent keys)', async () => {
      await setEngine(engine);
      const got = await resolveCustomEntryLiveSlots(h.payload, keys);
      const mismatches: string[] = [];
      for (const c of cases) {
        const has = Object.prototype.hasOwnProperty.call(got, c.key);
        if (c.expected === 'absent' ? has : got[c.key] !== c.expected) mismatches.push(`${c.key}: expected ${JSON.stringify(c.expected)}, got ${has ? JSON.stringify(got[c.key]) : 'absent'}`);
      }
      expect(mismatches).toEqual([]);
      expect(JSON.stringify(Object.values(got))).not.toMatch(/MUG-/);
    });

    it('GET /api/live-slots serves the same values with no-store, per key, for anonymous and user callers', async () => {
      await setEngine(engine);
      const mismatches: string[] = [];
      for (const c of cases) {
        as(c.caller);
        const res = await slotsGet(c.key);
        if (res.headers.get('cache-control') !== 'no-store') mismatches.push(`${c.key}: Cache-Control ${res.headers.get('cache-control')}`);
        if (res.status === 400) {
          if (c.expected !== 'absent') mismatches.push(`${c.key}: expected ${c.expected}, got HTTP 400`);
          continue;
        }
        const values = ((await res.json()) as { values: Record<string, unknown> }).values;
        const has = Object.prototype.hasOwnProperty.call(values, c.key);
        if (c.expected === 'absent' ? has : values[c.key] !== c.expected) mismatches.push(`${c.key}: expected ${JSON.stringify(c.expected)}, got ${has ? JSON.stringify(values[c.key]) : 'absent'}`);
      }
      expect(mismatches).toEqual([]);
    });

    it('/api/live-query never serves public commerce keys, whoever calls, and always sends the private header', async () => {
      await setEngine(engine);
      const commerce = cases.filter((c) => c.key.startsWith('custom:commerce_') && c.caller !== 'anonymous' && c.expected !== 'absent');
      expect(commerce.length).toBeGreaterThan(0);
      for (const c of commerce) {
        as(c.caller);
        const res = await queryGet(c.key);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe(PRIVATE);
        expect(((await res.json()) as { values: Record<string, unknown> }).values).toEqual({});
      }
    });
  });
}

describe('cart badge keys (Node live-query)', () => {
  const run = async (tables: 'cart_items' | 'both') => {
    const mismatches: string[] = [];
    for (const c of fx.cartCases.filter((x) => x.tables === tables)) {
      as(c.caller);
      const res = await queryGet(c.key);
      if (res.headers.get('cache-control') !== PRIVATE) mismatches.push(`${c.key} (${c.caller}): Cache-Control ${res.headers.get('cache-control')}`);
      if (c.expected === 'absent') {
        if (res.status !== 401) mismatches.push(`${c.key} (${c.caller}): expected 401 for anonymous, got ${res.status}`);
        continue;
      }
      const body = (await res.json()) as { values: Record<string, unknown> };
      if (res.status !== 200 || body.values[c.key] !== c.expected) mismatches.push(`${c.key} (user ${c.caller}, ${tables}): expected ${c.expected}, got ${res.status} ${JSON.stringify(body)}`);
    }
    return mismatches;
  };

  it('matches the fixture with only cart_items, and never shows another user cart', async () => {
    await seedCart('cart_items', fx.cart.cart_items);
    expect(await run('cart_items')).toEqual([]);
    as('3');
    expect(((await (await queryGet('custom:cart_badge,cart:badge:auth')).json()) as { values: unknown }).values).toEqual({ 'custom:cart_badge': 0, 'cart:badge:auth': 0 });
  });

  it('prefers ext_cart_items over cart_items, even for a sum of 0', async () => {
    await seedCart('ext_cart_items', fx.cart.ext_cart_items);
    expect(await run('both')).toEqual([]);
  });

  it('sends Cache-Control: private, no-store on every live-query status', async () => {
    as('anonymous');
    expect((await queryGet('cart:badge:auth')).headers.get('cache-control')).toBe(PRIVATE);
    as('1');
    for (const keys of ['cart:badge:auth', 'users:passwordHash:auth', '', 'a:b', 'custom:other_slot']) {
      const res = await queryGet(keys);
      expect(res.headers.get('cache-control'), `${keys} -> ${res.status}`).toBe(PRIVATE);
    }
  });

  it('keeps :auth and cart keys out of the public, cacheable /api/live-slots route', async () => {
    as('1');
    for (const key of ['cart:badge:auth', 'custom:cart_badge', 'users:name:auth']) {
      const res = await slotsGet(key);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(((await res.json()) as { values: unknown }).values).toEqual({});
    }
  });
});

describe('real wrapper components', () => {
  const html = (component: string, props: Record<string, unknown>) => renderToStaticMarkup(createElement(components[component]!, props));
  const mounted = (markup: string) => [...markup.matchAll(/data-live-slot="([^"]+)"/g)].map((m) => m[1]);

  it('render data-unavailable="true" and mount no slot when unconfigured', () => {
    for (const w of fx.unavailableWrappers) {
      const markup = html(w.component, w.props);
      expect(markup, `${w.component} ${JSON.stringify(w.props)}`).toContain('data-unavailable="true"');
      expect(mounted(markup)).toEqual([]);
    }
  });

  it('mount the canonical key when configured, and that key is one the fixture resolves', () => {
    const served = new Set([...fx.cases.filter((c) => c.expected !== 'absent').map((c) => c.key), ...fx.cartCases.filter((c) => c.expected !== 'absent').map((c) => c.key)]);
    for (const w of fx.wrapperKeys) {
      const markup = html(w.component, w.props);
      expect(markup).not.toContain('data-unavailable');
      expect(mounted(markup), `${w.component} ${JSON.stringify(w.props)}`).toEqual([w.key]);
      expect(served.has(w.key), `${w.key} is not served by any fixture case`).toBe(true);
    }
  });

  it('every wrapper key resolves on Node, through the resolver and the public route (or live-query for the cart)', async () => {
    const mismatches: string[] = [];
    for (const w of fx.wrapperKeys) {
      const isCart = w.key.startsWith('cart:');
      const want = (isCart ? fx.cartCases.filter((c) => c.tables === 'both') : fx.cases).find((c) => c.key === w.key && c.expected !== 'absent');
      if (!want) {
        mismatches.push(`${w.key}: no positive fixture case`);
        continue;
      }
      if (!isCart) {
        const wantEngine = (want as FxCase).engine;
        const engine = wantEngine === 'jsonb' ? 'jsonb' : 'table';
        await setEngine(engine);
        const direct = await resolveCustomEntryLiveSlots(h.payload, [w.key]);
        if (direct[w.key] !== want.expected) mismatches.push(`${w.key}: resolveCustomEntryLiveSlots expected ${want.expected}, got ${JSON.stringify(direct[w.key])}`);
        const res = await slotsGet(w.key);
        const values = res.status === 200 ? ((await res.json()) as { values: Record<string, unknown> }).values : {};
        if (values[w.key] !== want.expected) mismatches.push(`${w.key}: /api/live-slots expected ${want.expected}, got ${JSON.stringify(values[w.key])} (HTTP ${res.status})`);
      } else {
        as(want.caller);
        const res = await queryGet(w.key);
        const values = ((await res.json()) as { values: Record<string, unknown> }).values;
        if (values[w.key] !== want.expected) mismatches.push(`${w.key}: /api/live-query expected ${want.expected}, got ${JSON.stringify(values[w.key])}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
