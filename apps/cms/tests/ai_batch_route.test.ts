import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  mode: 'superadmin' as 'anon' | 'editor' | 'superadmin',
  create: vi.fn(),
  find: vi.fn(),
}));

vi.mock('@/lib/admin/requireAdminRole', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin/requireAdminRole')>('@/lib/admin/requireAdminRole');
  return {
    ...actual,
    requireAdminRole: vi.fn(async () => {
      if (h.mode === 'anon') throw new actual.AdminAuthError(401, 'Authentication required.');
      if (h.mode !== 'superadmin') throw new actual.AdminAuthError(403, 'Forbidden.');
      return { payload: { create: h.create, find: h.find }, user: { id: 1, roles: ['superadmin'] }, roles: ['superadmin'] };
    }),
  };
});

import { GET, POST } from '@/app/(payload)/api/admin/ai/batch/route';
import { AiBatchTriggerCard } from '@/components/ai/AiBatchTriggerCard';

const ORIGIN = 'http://localhost:3000';
function post(body: unknown): Request {
  return new Request(`${ORIGIN}/api/admin/ai/batch`, {
    method: 'POST',
    headers: { host: 'localhost:3000', origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.mode = 'superadmin';
  h.create.mockResolvedValue({ id: 42 });
  h.find.mockResolvedValue({ docs: [] });
});

describe('/api/admin/ai/batch', () => {
  it('rejects non-superadmin callers', async () => {
    h.mode = 'editor';
    expect((await POST(post({ workflowId: 'seoNewsroom' }))).status).toBe(403);
    expect((await GET()).status).toBe(403);
    h.mode = 'anon';
    expect((await POST(post({ workflowId: 'seoNewsroom' }))).status).toBe(401);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('rejects bad bodies with 400', async () => {
    expect((await POST(post({ workflowId: 'nope' }))).status).toBe(400);
    expect((await POST(post({ workflowId: 'seoNewsroom', extra: 1 }))).status).toBe(400);
    expect((await POST(post({ workflowId: 'seoNewsroom', input: { x: 'a'.repeat(70_000) } }))).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('requires input.targetPages for aiLiveDesigner', async () => {
    expect((await POST(post({ workflowId: 'aiLiveDesigner' }))).status).toBe(400)
    expect((await POST(post({ workflowId: 'aiLiveDesigner', input: { targetPages: 'x' } }))).status).toBe(400)
    expect(h.create).not.toHaveBeenCalled()
    expect((await POST(post({ workflowId: 'aiLiveDesigner', input: { targetPages: [] } }))).status).toBe(202)
  })

  it('enqueues an ai_batch job and returns 202', async () => {
    const res = await POST(post({ workflowId: 'wpLexicalCleaner', input: { limit: 5 } }));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ jobId: 42 });
    const args = h.create.mock.calls[0]![0];
    expect(args.collection).toBe('jobs');
    expect(args.data).toMatchObject({ type: 'ai_batch', status: 'queued', payload: { workflowId: 'wpLexicalCleaner', input: { limit: 5 } } });
  });

  it('lists recent jobs without the payload input', async () => {
    h.find.mockResolvedValue({
      docs: [{ id: 1, status: 'queued', attempts: 0, createdAt: 't', payload: { workflowId: 'seoNewsroom', input: { secret: 'x' } } }],
    });
    const res = await GET();
    const body = await res.json();
    expect(body.jobs).toEqual([{ id: 1, status: 'queued', attempts: 0, workflowId: 'seoNewsroom', createdAt: 't' }]);
    expect(h.find.mock.calls[0]![0]).toMatchObject({ limit: 20, where: { type: { equals: 'ai_batch' } } });
  });
});

describe('AiBatchTriggerCard', () => {
  it('renders the controls', () => {
    const html = renderToStaticMarkup(createElement(AiBatchTriggerCard));
    expect(html).toContain('ai-batch-trigger-card');
    expect(html).toContain('Run');
    expect(html).toContain('Recent AI batch jobs');
  });
});
