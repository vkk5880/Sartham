import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  create: vi.fn(),
  writerError: null as Error | null,
}));

vi.mock('payload', () => ({
  getPayload: async () => ({ auth: async () => ({ user: state.user }), create: state.create }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/lifecycle/quiesce', async () => {
  class QuiescingError extends Error {}
  class NonPrimaryWriterError extends Error {}
  return {
    QuiescingError,
    NonPrimaryWriterError,
    trackActiveWriter: async <T>(fn: () => Promise<T>) => {
      if (state.writerError) throw state.writerError;
      return fn();
    },
  };
});

import { getInlineEditHref, getPublicDocHref, getPuckEditorHref } from '@/lib/admin/editorLinks';
import { NonPrimaryWriterError, QuiescingError } from '@/lib/lifecycle/quiesce';
import { POST, dynamic } from '@/app/(payload)/api/admin/create-puck-page/route';

describe('editorLinks', () => {
  it('encodes puck editor hrefs', () => {
    expect(getPuckEditorHref('pages', 12)).toBe('/admin/puck-editor/pages/12');
    expect(getPuckEditorHref('a b', 'x/y')).toBe('/admin/puck-editor/a%20b/x%2Fy');
  });

  it('encodes inline edit hrefs and trims slashes', () => {
    expect(getInlineEditHref('pages', '/about/team/')).toBe('/api/draft?collection=pages&slug=about%2Fteam');
    expect(getInlineEditHref('posts', 'a&b')).toBe('/api/draft?collection=posts&slug=a%26b');
  });

  it('builds public hrefs and strips traversal', () => {
    expect(getPublicDocHref('pages', 'home')).toBe('/');
    expect(getPublicDocHref('pages', '')).toBe('/');
    expect(getPublicDocHref('pages', '/about/team')).toBe('/about/team');
    expect(getPublicDocHref('pages', '../../etc/./passwd')).toBe('/etc/passwd');
    expect(getPublicDocHref('pages', 'a\\..\\b')).toBe('/a/b');
    expect(getPublicDocHref('posts', 'hello world')).toBe('/blog/hello%20world');
    expect(getPublicDocHref('posts', '')).toBe('/blog');
    expect(getPublicDocHref('products', 'x/../y')).toBe('/products/x/y');
  });
});

const URL_ = 'http://localhost:3000/api/admin/create-puck-page';
function req(init: { origin?: string | null; type?: string | null; body?: string } = {}): Request {
  const headers = new Headers();
  const origin = init.origin === undefined ? 'http://localhost:3000' : init.origin;
  if (origin) headers.set('origin', origin);
  const type = init.type === undefined ? 'application/json' : init.type;
  if (type) headers.set('content-type', type);
  return new Request(URL_, { method: 'POST', headers, body: init.body ?? '' });
}

beforeEach(() => {
  state.user = { id: 1, roles: ['editor'] };
  state.writerError = null;
  state.create.mockReset();
  state.create.mockImplementation(async ({ data }) => ({ id: 7, slug: data.slug }));
});

describe('POST /api/admin/create-puck-page', () => {
  it('is dynamic', () => expect(dynamic).toBe('force-dynamic'));

  it.each([
    ['missing origin', { origin: null }],
    ['null origin', { origin: 'null' }],
    ['foreign origin', { origin: 'https://evil.example' }],
  ])('403 on %s', async (_n, init) => {
    const res = await POST(req(init));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(state.create).not.toHaveBeenCalled();
  });

  it('401 unauthenticated, 403 member', async () => {
    state.user = null;
    expect((await POST(req())).status).toBe(401);
    state.user = { id: 2, roles: ['member'] };
    expect((await POST(req())).status).toBe(403);
  });

  it('415 on non-JSON, 400 on malformed JSON, unknown fields and long title', async () => {
    expect((await POST(req({ type: 'text/plain', body: '{}' }))).status).toBe(415);
    expect((await POST(req({ body: '{oops' }))).status).toBe(400);
    expect((await POST(req({ body: '{"title":"a","extra":1}' }))).status).toBe(400);
    expect((await POST(req({ body: JSON.stringify({ title: 'x'.repeat(201) }) }))).status).toBe(400);
    expect(state.create).not.toHaveBeenCalled();
  });

  it('201 creates a draft page for editor and superadmin', async () => {
    for (const role of ['editor', 'superadmin']) {
      state.user = { id: 1, roles: [role] };
      state.create.mockClear();
      const res = await POST(req({ body: JSON.stringify({ title: ' Hello ' }) }));
      expect(res.status).toBe(201);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const json = await res.json();
      expect(json.id).toBe(7);
      expect(json.slug).toMatch(/^untitled-page-\d+-[0-9a-f]{8}$/);
      expect(json.redirectUrl).toBe('/admin/puck-editor/pages/7');
      const arg = state.create.mock.calls[0]![0];
      expect(arg).toMatchObject({ collection: 'pages', draft: true, overrideAccess: false, user: state.user });
      expect(arg.data).toMatchObject({ title: 'Hello', _status: 'draft' });
    }
  });

  it('defaults the title and tolerates an empty body', async () => {
    const res = await POST(req({ body: '' }));
    expect(res.status).toBe(201);
    expect(state.create.mock.calls[0]![0].data.title).toBe('Untitled Page');
    await POST(req({ body: '{"title":"   "}' }));
    expect(state.create.mock.calls[1]![0].data.title).toBe('Untitled Page');
  });

  it('gives distinct slugs on rapid double invocation', async () => {
    const [a, b] = await Promise.all([POST(req()), POST(req())]);
    expect((await a.json()).slug).not.toBe((await b.json()).slug);
  });

  it('503 no-store on quiesce errors', async () => {
    for (const err of [new QuiescingError(), new NonPrimaryWriterError()]) {
      state.writerError = err;
      const res = await POST(req());
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });
});
