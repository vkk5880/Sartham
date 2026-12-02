import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  collections: {} as Record<string, unknown>,
  find: vi.fn(),
}));

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => ({ user: state.user }),
    collections: state.collections,
    globals: { config: [] },
    find: state.find,
  }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

import { GET } from '@/app/(payload)/api/admin/command-search/route';

const BASE = [
  'posts', 'pages', 'media', 'users', 'jobs', 'redirects', 'pending-approvals', 'audit-logs',
];
const col = (slugs: string[]) => Object.fromEntries(slugs.map((s) => [s, { slug: s }]));
const call = (q: string) => GET(new Request(`http://localhost/api/admin/command-search?q=${encodeURIComponent(q)}`));
const asUser = (id: string, roles: string[]) => {
  state.user = { id, roles };
};
let seq = 0;
const freshEditor = () => asUser(`ed-${++seq}`, ['editor']);

beforeEach(() => {
  state.user = null;
  state.collections = col(BASE);
  state.find.mockReset();
  state.find.mockResolvedValue({ docs: [] });
});

describe('command-search auth', () => {
  it('401 unauthenticated and 403 member, private no-store, no finds', async () => {
    const r1 = await call('secret');
    expect(r1.status).toBe(401);
    expect(r1.headers.get('cache-control')).toBe('private, no-store');
    asUser('m1', ['member']);
    const r2 = await call('secret');
    expect(r2.status).toBe(403);
    expect(r2.headers.get('cache-control')).toBe('private, no-store');
    expect(JSON.stringify(await r2.json())).not.toContain('Draft');
    expect(state.find).not.toHaveBeenCalled();
  });
});

describe('command-search validation', () => {
  it('short trimmed q gives empty items with zero finds', async () => {
    freshEditor();
    for (const q of ['', ' a ']) {
      const r = await call(q);
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      expect(await r.json()).toEqual({ query: q.trim(), items: [] });
    }
    expect(state.find).not.toHaveBeenCalled();
  });

  it('q over 100 chars gives 400', async () => {
    freshEditor();
    const r = await call('x'.repeat(101));
    expect(r.status).toBe(400);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('command-search results', () => {
  it('editor gets drafts and editor routes, never superadmin routes', async () => {
    freshEditor();
    state.find.mockImplementation(async ({ collection }: { collection: string }) => ({
      docs: collection === 'posts' ? [{ id: 7, title: 'Draft post', slug: 'draft-post', _status: 'draft' }] : [],
    }));
    const body = await (await call('draft')).json();
    expect(body.items.some((i: { label: string }) => i.label === 'Draft post')).toBe(true);
    const all = await (await call('a')).json();
    expect(all.items).toEqual([]);
    const routes = (await (await call('Library')).json()).items.map((i: { label: string }) => i.label);
    expect(routes).toContain('Library');
    for (const q of ['Users', 'Backups', 'Plugins', 'General']) {
      const items = (await (await call(q)).json()).items as { group: string }[];
      expect(items.filter((i) => i.group === 'Admin Routes')).toEqual([]);
    }
  });

  it('superadmin sees superadmin routes', async () => {
    asUser('su-1', ['superadmin']);
    const items = (await (await call('Users')).json()).items as { label: string }[];
    expect(items.map((i) => i.label)).toContain('Users');
  });

  it('every find is access-checked, bounded and minimally selected', async () => {
    state.collections = col([...BASE, '_custom_schemas', 'custom_entries']);
    const user = { id: 'ed-sel', roles: ['editor'] };
    state.user = user;
    await call('hello');
    expect(state.find).toHaveBeenCalledTimes(4);
    for (const [args] of state.find.mock.calls) {
      expect(args.overrideAccess).toBe(false);
      expect(args.user).toEqual(user);
      expect(args.limit).toBe(5);
      expect(args.depth).toBe(0);
      for (const f of ['content', 'puckData', 'blocks', 'data', 'fields', 'rbacRules']) {
        expect(Object.keys(args.select)).not.toContain(f);
      }
    }
  });

  it('skips unregistered optional collections without error', async () => {
    freshEditor();
    const r = await call('hello');
    expect(r.status).toBe(200);
    const names = state.find.mock.calls.map(([a]) => a.collection);
    expect(names.sort()).toEqual(['pages', 'posts']);
  });

  it('treats optional collection failure as empty', async () => {
    state.collections = col([...BASE, '_custom_schemas', 'custom_entries']);
    freshEditor();
    state.find.mockImplementation(async ({ collection }: { collection: string }) => {
      if (collection.startsWith('_') || collection === 'custom_entries') throw new Error('transient');
      return { docs: [] };
    });
    expect((await call('hello')).status).toBe(200);
  });

  it('caps items at 25', async () => {
    state.collections = col([...BASE, '_custom_schemas', 'custom_entries']);
    freshEditor();
    state.find.mockImplementation(async () => ({
      docs: Array.from({ length: 5 }, (_, i) => ({ id: i, title: `t${i}`, slug: `s${i}`, label: `l${i}`, schemaSlug: 'x', status: 'published' })),
    }));
    const body = await (await call('t')).json();
    expect(body.items.length).toBeLessThanOrEqual(25);
  });
});

describe('command-search limits', () => {
  it('429 with Retry-After after 30 requests per window', async () => {
    asUser('rate-1', ['editor']);
    for (let i = 0; i < 30; i++) expect((await call('hello')).status).toBe(200);
    const r = await call('hello');
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('1');
    expect(r.headers.get('cache-control')).toBe('private, no-store');
  });

  it('recovers after the window', async () => {
    vi.useFakeTimers();
    try {
      asUser('rate-2', ['editor']);
      for (let i = 0; i < 30; i++) await call('hello');
      expect((await call('hello')).status).toBe(429);
      vi.advanceTimersByTime(10_001);
      expect((await call('hello')).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('429 above 2 concurrent searches, then releases slots', async () => {
    asUser('conc-1', ['editor']);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    state.find.mockImplementation(async () => {
      await gate;
      return { docs: [] };
    });
    const a = call('hello');
    const b = call('hello');
    await vi.waitFor(() => expect(state.find).toHaveBeenCalled());
    const c = await call('hello');
    expect(c.status).toBe(429);
    expect(c.headers.get('retry-after')).toBe('1');
    open();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
    expect((await call('hello')).status).toBe(200);
  });

  it('releases the slot when a query throws', async () => {
    asUser('conc-2', ['editor']);
    state.find.mockRejectedValue(new Error('boom'));
    for (let i = 0; i < 5; i++) {
      const r = await call('hello');
      expect(r.status).toBe(500);
      expect(r.headers.get('cache-control')).toBe('private, no-store');
    }
  });
});
