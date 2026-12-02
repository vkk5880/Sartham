// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  created: [] as Array<Record<string, any>>,
  refresh: vi.fn(),
  writerError: null as Error | null,
}));

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => ({ user: state.user }),
    create: async (args: Record<string, any>) => {
      const doc = { id: state.created.length + 1, ...args.data };
      state.created.push(args);
      return doc;
    },
  }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: state.refresh }) }));
vi.mock('@/lib/lifecycle/quiesce', async () => {
  const actual = await vi.importActual<typeof import('@/lib/lifecycle/quiesce')>('@/lib/lifecycle/quiesce');
  return {
    ...actual,
    trackActiveWriter: async <T>(fn: () => Promise<T>) => {
      if (state.writerError) throw state.writerError;
      return fn();
    },
  };
});

import { POST } from '@/app/(payload)/api/admin/quick-draft/route';
import { QuickDraftCard } from '@/components/admin-shell/QuickDraftCard';
import { NonPrimaryWriterError, QuiescingError } from '@/lib/lifecycle/quiesce';

const ORIGIN = 'http://localhost:3000';

function request(body: unknown, init: { origin?: string | null; contentType?: string | null } = {}) {
  const headers = new Headers();
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin) headers.set('origin', origin);
  const ct = init.contentType === undefined ? 'application/json' : init.contentType;
  if (ct) headers.set('content-type', ct);
  headers.set('host', 'localhost:3000');
  return new Request(`${ORIGIN}/api/admin/quick-draft`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  state.user = { id: 7, roles: ['editor'] };
  state.created = [];
  state.writerError = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('POST /api/admin/quick-draft', () => {
  it('rejects foreign origin, bad content type, malformed JSON, blank title, anonymous and member', async () => {
    expect((await POST(request({ title: 'x' }, { origin: 'http://evil.example' }))).status).toBe(403);
    expect((await POST(request({ title: 'x' }, { contentType: 'text/plain' }))).status).toBe(415);
    expect((await POST(request('{nope'))).status).toBe(400);
    expect((await POST(request({ title: '   ' }))).status).toBe(400);
    state.user = null;
    expect((await POST(request({ title: 'x' }))).status).toBe(401);
    state.user = { id: 1, roles: ['member'] };
    const res = await POST(request({ title: 'x' }));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(state.created).toHaveLength(0);
  });

  it('creates a draft post with a valid Lexical root and no-store', async () => {
    const res = await POST(request({ title: '  Breaking Story Idea ', notes: 'one\ntwo' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json();
    expect(body).toMatchObject({ id: 1, title: 'Breaking Story Idea', editUrl: '/admin/collections/posts/1' });
    expect(body.slug).toMatch(/^breaking-story-idea-[a-z0-9]+-[0-9a-f]{6}$/);
    const args = state.created[0];
    expect(args).toMatchObject({ collection: 'posts', draft: true, overrideAccess: false });
    expect(args.user).toBe(state.user);
    expect(args.data).toMatchObject({ _status: 'draft', author: 7 });
    const root = args.data.content.root;
    expect(root).toMatchObject({ type: 'root', direction: 'ltr', format: '', indent: 0, version: 1 });
    expect(root.children).toHaveLength(2);
  });

  it('emits one empty paragraph for blank notes and falls back to "draft" slug', async () => {
    const res = await POST(request({ title: '!!!' }));
    expect(res.status).toBe(201);
    expect((await res.json()).slug).toMatch(/^draft-/);
    expect(state.created[0].data.content.root.children).toEqual([expect.objectContaining({ type: 'paragraph', children: [] })]);
  });

  it('persists distinct slugs for identical titles', async () => {
    const a = await (await POST(request({ title: 'Same' }))).json();
    const b = await (await POST(request({ title: 'Same' }))).json();
    expect(a.slug).not.toBe(b.slug);
  });

  it('maps writer admission errors to 503 with no-store', async () => {
    for (const err of [new QuiescingError(), new NonPrimaryWriterError()]) {
      state.writerError = err;
      const res = await POST(request({ title: 'x' }));
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });
});

describe('QuickDraftCard', () => {
  it('renders labelled title, notes and Save Draft', () => {
    render(createElement(QuickDraftCard));
    expect(screen.getByLabelText('Title').tagName).toBe('INPUT');
    expect(screen.getByLabelText('Notes').tagName).toBe('TEXTAREA');
    expect(screen.getByRole('button', { name: 'Save Draft' })).toBeTruthy();
  });

  it('posts JSON, resets, links editUrl and refreshes on 201', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 201,
      json: async () => ({ id: 3, title: 'T', slug: 's', editUrl: '/admin/collections/posts/3' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    render(createElement(QuickDraftCard));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'T' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }));
    await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/quick-draft');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ title: 'T', notes: 'n' });
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('link').getAttribute('href')).toBe('/admin/collections/posts/3');
  });

  it('shows errors in a polite live region and keeps inputs', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 400, json: async () => ({ error: 'Bad title' }) }));
    render(createElement(QuickDraftCard));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'T' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }));
    const msg = await screen.findByText('Bad title');
    expect(msg.closest('[aria-live="polite"]')).toBeTruthy();
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('T');
    expect(state.refresh).not.toHaveBeenCalled();
  });
});
