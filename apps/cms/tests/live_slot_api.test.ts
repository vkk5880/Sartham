import { beforeEach, describe, expect, it, vi } from 'vitest';
import golden from './fixtures/liveslot_custom_keys.golden.json';

type Doc = Record<string, unknown>;
const state = vi.hoisted(() => ({
  collections: {} as Record<string, Doc[]>,
  authUser: null as Doc | null,
  finds: [] as unknown[],
}));

vi.mock('@/payload.config', () => ({ default: {} }));
vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async (args: { collection: string; where: { and: Array<Record<string, { in?: unknown[]; equals?: unknown }>> }; select: Record<string, true> }) => {
      state.finds.push(args);
      const ids = (args.where.and.find((c) => c.id)?.id.in ?? []) as unknown[];
      const status = args.where.and.find((c) => c._status)?._status.equals;
      const docs = (state.collections[args.collection] ?? [])
        .filter((d) => ids.includes(d.id) && d._status === status)
        .map((d) => {
          const out: Doc = { id: d.id };
          for (const f of Object.keys(args.select)) if (f in d) out[f] = d[f];
          return out;
        });
      return { docs };
    },
    auth: async () => ({ user: state.authUser }),
    findByID: async (args: { id: unknown; select: Record<string, true> }) => {
      const row = (state.collections.users ?? []).find((u) => u.id === args.id);
      if (!row) throw new Error('not found');
      const out: Doc = {};
      for (const f of Object.keys(args.select)) out[f] = row[f];
      return out;
    },
  }),
}));

import { GET, POST } from '@/app/api/live-slots/route';
import { GET as LIVE_QUERY } from '@/app/api/live-query/route';

const get = (keys: string) => GET(new Request(`http://localhost/api/live-slots?keys=${encodeURIComponent(keys)}`));
const post = (body: unknown) =>
  POST(new Request('http://localhost/api/live-slots', { method: 'POST', body: JSON.stringify(body) }));
const query = (keys: string) => LIVE_QUERY(new Request(`http://localhost/api/live-query?keys=${encodeURIComponent(keys)}`));

beforeEach(() => {
  state.finds = [];
  state.authUser = null;
  state.collections = {
    posts: [
      { id: 1, _status: 'published', views: 42, title: 'Hello', slug: 'hello' },
      { id: 2, _status: 'draft', views: 9, title: 'Secret' },
    ],
    pages: [{ id: 1, _status: 'published', title: 'About' }],
    users: [
      { id: 1, collection: 'users', name: 'Ann', roles: ['editor'], adminSkin: 'wp', email: 'a@x.io', password: 'p' },
      { id: 2, collection: 'users', name: 'Bob', roles: ['member'], adminSkin: 'modern', email: 'b@x.io' },
    ],
  };
});

describe('/api/live-slots', () => {
  it('resolves published allowlisted keys with no-store on GET and POST', async () => {
    const res = await get('posts:views:1,posts:title:1,pages:title:1');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      values: { 'posts:views:1': 42, 'posts:title:1': 'Hello', 'pages:title:1': 'About' },
    });
    const res2 = await post({ slots: ['posts:views:1', { collection: 'pages', field: 'title', id: '1' }] });
    expect((await res2.json()).values).toEqual({ 'posts:views:1': 42, 'pages:title:1': 'About' });
  });

  it('queries only published rows without access override', async () => {
    await get('posts:views:1');
    const args = state.finds[0] as Record<string, unknown>;
    expect(args.overrideAccess).toBe(false);
    expect(args.draft).toBe(false);
  });

  it('leaks nothing for drafts, disallowed fields, :auth keys and unknown tables', async () => {
    const res = await get('posts:views:2,posts:slug:1,users:password:1,users:email:1,users:name:auth,posts:views:auth');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ values: {} });
    // Only the allowlisted `posts:views:2` key can reach the DB (the draft is unknown until queried),
    // and that read is published-only and selects nothing else.
    expect(state.finds).toHaveLength(1);
    const only = state.finds[0] as { collection: string; select: Record<string, true>; where: unknown };
    expect(only.collection).toBe('posts');
    expect(only.select).toEqual({ views: true });
    expect(JSON.stringify(only.where)).toContain('"_status":{"equals":"published"}');
  });

  it('returns 400 for malformed, empty and oversized key sets', async () => {
    expect((await get('../bad')).status).toBe(400);
    expect((await get('')).status).toBe(400);
    expect((await get(`custom:x:${'a'.repeat(129)}`)).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `posts:views:${i}`).join(',');
    expect((await get(many)).status).toBe(400);
    expect((await post({ slots: [] })).status).toBe(400);
    expect((await post({ slots: [{ collection: 'posts', field: 'views' }] })).status).toBe(400);
    expect((await post({ slots: 'x' })).status).toBe(400);
  });

  it('returns 413 for an oversized POST body', async () => {
    const res = await post({ slots: ['x'.repeat(70 * 1024)] });
    expect(res.status).toBe(413);
  });

  it('applies the shared golden wire grammar to GET and POST', async () => {
    for (const { key, valid } of golden.wire) {
      if (key === '' || key.includes('\n')) {
        // Empty or newline keys cannot be carried in a comma list; POST covers them.
        expect((await post({ slots: [key] })).status).toBe(valid ? 200 : 400);
        continue;
      }
      if (key.includes(',')) continue;
      expect((await get(key)).status, key).toBe(valid ? 200 : 400);
      expect((await post({ slots: [key] })).status, key).toBe(valid ? 200 : 400);
    }
  });
});

describe('/api/live-query', () => {
  it('returns 401 private no-store to anonymous callers', async () => {
    const res = await query('users:name:auth');
    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('serves each caller only their own values', async () => {
    const keys = 'users:name:auth,users:roles:auth,users:adminSkin:auth';
    state.authUser = state.collections.users![0]!;
    const a = await query(keys);
    expect(a.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await a.json()).values).toEqual({
      'users:name:auth': 'Ann',
      'users:roles:auth': ['editor'],
      'users:adminSkin:auth': 'wp',
    });
    state.authUser = state.collections.users![1]!;
    expect((await (await query(keys)).json()).values).toEqual({
      'users:name:auth': 'Bob',
      'users:roles:auth': ['member'],
      'users:adminSkin:auth': 'modern',
    });
  });

  it('rejects sensitive fields, other tables, other ids and malformed keys', async () => {
    state.authUser = state.collections.users![0]!;
    for (const k of ['users:password:auth', 'users:salt:auth', 'users:email:auth', 'posts:views:auth', 'users:name:2']) {
      expect((await query(k)).status, k).toBe(403);
    }
    expect((await query('../bad')).status).toBe(400);
    expect((await query('')).status).toBe(400);
    const many = Array.from({ length: 51 }, () => 'users:name:auth').join(',');
    expect((await query(many)).status).toBe(400);
  });
});

describe('NEXT_SSR_POOL telemetry from LiveSlot routes', () => {
  it('enqueues one event per request without changing the response', async () => {
    const { getTelemetryBuffer, resetTelemetryBufferForTests } = await import('@/lib/admin/telemetryClient');
    resetTelemetryBufferForTests();
    const buf = getTelemetryBuffer();
    const res = await GET(new Request('http://localhost/api/live-slots?keys=posts:title:1'));
    expect(res.status).toBe(200);
    expect(buf.stats().queued).toBe(1);
    const bad = await GET(new Request('http://localhost/api/live-slots?keys=../bad'));
    expect(bad.status).toBe(400);
    expect(buf.stats().queued).toBe(2);
    await buf.drain(50);
    resetTelemetryBufferForTests();
  });
});
