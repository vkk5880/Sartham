import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class RollbackError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    RollbackError,
    auth: { mode: 'superadmin' as 'anon' | 'member' | 'editor' | 'superadmin' },
    find: vi.fn(),
    rollbackAIBatch: vi.fn(),
    approvePendingBatch: vi.fn(),
    rejectPendingBatch: vi.fn(),
    listAIBatchSummaries: vi.fn(),
    renderAdminCustomView: vi.fn(),
  };
});

vi.mock('@/lib/admin/requireAdminRole', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin/requireAdminRole')>('@/lib/admin/requireAdminRole');
  return {
    ...actual,
    requireAdminRole: vi.fn(async () => {
      if (h.auth.mode === 'anon') throw new actual.AdminAuthError(401, 'Authentication required.');
      if (h.auth.mode !== 'superadmin') throw new actual.AdminAuthError(403, 'Forbidden.');
      return { payload: { find: h.find }, user: { id: 7, roles: ['superadmin'] }, roles: ['superadmin'] };
    }),
  };
});
vi.mock('@/lib/ai/rollback', () => ({
  RollbackError: h.RollbackError,
  rollbackAIBatch: h.rollbackAIBatch,
  approvePendingBatch: h.approvePendingBatch,
  rejectPendingBatch: h.rejectPendingBatch,
  listAIBatchSummaries: h.listAIBatchSummaries,
  sanitizeBatchIdQueryParam: (raw: string | string[] | undefined) => {
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined;
  },
}));
vi.mock('@/lib/admin/renderAdminCustomView', () => ({ renderAdminCustomView: h.renderAdminCustomView }));
vi.mock('@/components/ai/UndoBatchCard', () => ({
  UndoConsole: (props: { focusedBatchId?: string }) => createElement('div', { 'data-console': props.focusedBatchId ?? '' }),
}));

import AdminUndoPage, { dynamic as pageDynamic, metadata } from '@/app/(payload)/admin/custom/undo/page';
import { dynamic as routeDynamic, POST } from '@/app/(payload)/api/admin/ai/undo/route';
import { BUILTIN_ADMIN_FEATURES, isAdminRouteMounted } from '@/lib/admin/capabilities';
import { QuiescingError } from '@/lib/lifecycle/quiesce';

const ORIGIN = 'http://localhost:3000';

function post(body: unknown, opts: { origin?: string | null; contentType?: string | null; raw?: string } = {}): Request {
  const headers = new Headers({ host: 'localhost:3000' });
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  if (origin) headers.set('origin', origin);
  const type = opts.contentType === undefined ? 'application/json' : opts.contentType;
  if (type) headers.set('content-type', type);
  return new Request(`${ORIGIN}/api/admin/ai/undo`, { method: 'POST', headers, body: opts.raw ?? JSON.stringify(body) });
}

const NO_STORE = 'private, no-store';

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mode = 'superadmin';
  h.rollbackAIBatch.mockResolvedValue({ aiBatchId: 'batch-alpha', restoredCount: 2 });
  h.approvePendingBatch.mockResolvedValue({ approvalId: 5, status: 'approved' });
  h.rejectPendingBatch.mockResolvedValue({ approvalId: 5, status: 'rejected' });
  h.find.mockResolvedValue({ docs: [] });
});

describe('POST /api/admin/ai/undo access', () => {
  it('is force-dynamic', () => expect(routeDynamic).toBe('force-dynamic'));

  it('returns 401 for anonymous, 403 for member and editor, always no-store', async () => {
    for (const [mode, status] of [['anon', 401], ['member', 403], ['editor', 403]] as const) {
      h.auth.mode = mode;
      const res = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
      expect(res.status, mode).toBe(status);
      expect(res.headers.get('cache-control')).toBe(NO_STORE);
    }
    expect(h.rollbackAIBatch).not.toHaveBeenCalled();
  });

  it('rejects a mismatched Origin with 403', async () => {
    const res = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }, { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
    expect(h.rollbackAIBatch).not.toHaveBeenCalled();
  });

  it('rejects a missing Origin and Referer with 403', async () => {
    expect((await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }, { origin: null }))).status).toBe(403);
  });

  it('rejects non-JSON bodies with 415', async () => {
    const res = await POST(post(null, { contentType: 'text/plain', raw: 'action=rollback' }));
    expect(res.status).toBe(415);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('rejects malformed JSON, unknown actions and extra keys with 400', async () => {
    expect((await POST(post(null, { raw: '{nope' }))).status).toBe(400);
    expect((await POST(post({ action: 'drop' }))).status).toBe(400);
    expect((await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha', extra: 1 }))).status).toBe(400);
  });
});

describe('POST /api/admin/ai/undo actions', () => {
  it('dispatches rollback to the engine with the actor id', async () => {
    const res = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
    expect(await res.json()).toEqual({ ok: true, result: { aiBatchId: 'batch-alpha', restoredCount: 2 } });
    expect(h.rollbackAIBatch).toHaveBeenCalledTimes(1);
    expect(h.rollbackAIBatch.mock.calls[0]?.[0]).toMatchObject({ aiBatchId: 'batch-alpha', actorId: 7 });
  });

  it('requires a valid aiBatchId for rollback', async () => {
    expect((await POST(post({ action: 'rollback' }))).status).toBe(400);
    expect((await POST(post({ action: 'rollback', aiBatchId: '<script>' }))).status).toBe(400);
    expect((await POST(post({ action: 'rollback', aiBatchId: 'a'.repeat(150) }))).status).toBe(400);
    expect(h.rollbackAIBatch).not.toHaveBeenCalled();
  });

  it('dispatches approve and reject with an explicit approvalId and notes', async () => {
    const a = await POST(post({ action: 'approve', approvalId: 5, reviewNotes: 'ok' }));
    expect(a.status).toBe(200);
    expect(h.approvePendingBatch.mock.calls[0]?.[0]).toMatchObject({ approvalId: 5, reviewNotes: 'ok', reviewerUser: { id: 7 } });
    const r = await POST(post({ action: 'reject', approvalId: '5', reviewNotes: 'no' }));
    expect(r.status).toBe(200);
    expect(h.rejectPendingBatch.mock.calls[0]?.[0]).toMatchObject({ approvalId: '5', reviewNotes: 'no' });
    expect(h.find).not.toHaveBeenCalled();
  });

  it('resolves approvalId by aiBatchId and prefers pending_review', async () => {
    h.find.mockResolvedValue({
      docs: [
        { id: 3, status: 'approved' },
        { id: 9, status: 'pending_review' },
      ],
    });
    const res = await POST(post({ action: 'approve', aiBatchId: 'batch-alpha' }));
    expect(res.status).toBe(200);
    expect(h.find.mock.calls[0]?.[0]).toMatchObject({ collection: 'pending-approvals', where: { aiBatchId: { equals: 'batch-alpha' } } });
    expect(h.approvePendingBatch.mock.calls[0]?.[0]).toMatchObject({ approvalId: 9 });
  });

  it('returns 400 when no approval can be resolved', async () => {
    expect((await POST(post({ action: 'reject', aiBatchId: 'batch-alpha' }))).status).toBe(400);
    expect((await POST(post({ action: 'reject' }))).status).toBe(400);
    expect(h.rejectPendingBatch).not.toHaveBeenCalled();
  });

  it('maps RollbackError statuses and hides internals', async () => {
    for (const status of [400, 403, 404, 409] as const) {
      h.rollbackAIBatch.mockRejectedValueOnce(new h.RollbackError(status, 'X_CODE', 'Batch problem.'));
      const res = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ ok: false, error: 'Batch problem.', code: 'X_CODE' });
      expect(res.headers.get('cache-control')).toBe(NO_STORE);
    }
    h.rollbackAIBatch.mockRejectedValueOnce(new h.RollbackError(500, 'DB', 'SQLITE_ERROR secret path /var/db'));
    const res500 = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
    expect(res500.status).toBe(500);
    expect(JSON.stringify(await res500.json())).not.toContain('SQLITE');
  });

  it('maps quiesce to 503 and unknown errors to a generic 500', async () => {
    h.rollbackAIBatch.mockRejectedValueOnce(new QuiescingError());
    const busy = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
    expect(busy.status).toBe(503);
    expect(busy.headers.get('cache-control')).toBe(NO_STORE);
    h.rollbackAIBatch.mockRejectedValueOnce(new Error('boom /etc/passwd'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await POST(post({ action: 'rollback', aiBatchId: 'batch-alpha' }));
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('passwd');
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
  });
});

describe('/admin/custom/undo page', () => {
  async function renderPage(searchParams: Record<string, string | string[] | undefined>) {
    h.listAIBatchSummaries.mockResolvedValue([{ aiBatchId: 'batch-alpha', status: 'applied', documents: [], traceSpans: [] }]);
    h.renderAdminCustomView.mockImplementation(async (opts: { render: (ctx: unknown) => Promise<ReactNode> }) =>
      opts.render({ payload: { marker: 'payload' }, searchParams }),
    );
    const tree = (await AdminUndoPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement;
    return tree;
  }

  it('exports dynamic and metadata and gates on superadmin', async () => {
    expect(pageDynamic).toBe('force-dynamic');
    expect(metadata.robots).toEqual({ index: false, follow: false });
    await renderPage({});
    const opts = h.renderAdminCustomView.mock.calls[0]?.[0];
    expect(opts).toMatchObject({ allowedRoles: ['superadmin'], segments: ['undo'], route: '/admin/custom/undo' });
  });

  it('passes the sanitized batchId as focus', async () => {
    const tree = await renderPage({ batchId: 'batch-alpha' });
    expect(h.listAIBatchSummaries).toHaveBeenCalledWith({ marker: 'payload' }, expect.objectContaining({ focusBatchId: 'batch-alpha' }));
    expect(JSON.stringify(tree)).toContain('batch-alpha');
  });

  it('drops malicious or oversized batchId values', async () => {
    for (const bad of ['<script>alert(1)</script>', 'x'.repeat(500)]) {
      h.listAIBatchSummaries.mockClear();
      await renderPage({ batchId: bad });
      expect(h.listAIBatchSummaries.mock.calls[0]?.[1]).toMatchObject({ focusBatchId: undefined });
    }
  });

  it('propagates the guard failure for non-superadmins', async () => {
    h.renderAdminCustomView.mockRejectedValueOnce(new Error('Forbidden.'));
    await expect(AdminUndoPage({})).rejects.toThrow('Forbidden.');
  });
});

// The AI Elements (6.8.1a/b) are sibling-owned; the card needs them to resolve, so these cases run only once they exist.
const AI_ELEMENTS_READY = ['chat', 'checkpoint', 'confirmation', 'reasoning', 'tool', 'trace'].every((n) =>
  fs.existsSync(path.resolve(__dirname, `../src/components/ai-elements/${n}.tsx`)),
);

describe.skipIf(!AI_ELEMENTS_READY)('UndoBatchCard / UndoConsole markup', () => {
  const alpha = {
    aiBatchId: 'batch-alpha',
    status: 'applied' as const,
    source: 'mastra:seoNewsroom',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
    documents: [
      {
        collection: 'posts',
        documentId: '1',
        action: 'update' as const,
        changedFields: ['title'],
        checkpoints: [{ field: 'title', before: 'Old headline', after: 'New headline' }],
      },
    ],
    traceSpans: [{ id: 's1', name: 'apply-seo', status: 'ok' as const, startedAt: '2026-12-03T10:00:00.000Z', durationMs: 12 }],
  };
  const beta = {
    aiBatchId: 'batch-beta',
    status: 'pending_review' as const,
    source: 'mcp',
    createdAt: '2026-12-03T11:00:00.000Z',
    updatedAt: '2026-12-03T11:00:00.000Z',
    documents: [],
    traceSpans: [],
    pendingApproval: { approvalId: 4, status: 'pending_review' as const, targetCollection: 'posts', itemCount: 6, title: 'MCP update: 6 posts' },
  };
  const asBatch = (v: unknown) => v as never;

  it('highlights only the focused card', async () => {
    const { UndoConsole } = await vi.importActual<typeof import('@/components/ai/UndoBatchCard')>('@/components/ai/UndoBatchCard');
    const html = renderToStaticMarkup(
      createElement(UndoConsole, { initialBatches: [asBatch(alpha), asBatch(beta)], focusedBatchId: 'batch-alpha' }),
    );
    const cards = html.split('<article').slice(1);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain('data-focused="true"');
    expect(cards[0]).toContain('aria-current="true"');
    expect(cards[1]).toContain('data-focused="false"');
    expect(cards[1]).not.toContain('aria-current');
    expect(html).toContain('cms-admin-surface');
  });

  it('renders the real summary: field diffs, trace spans and the undo action for an applied batch', async () => {
    const { UndoBatchCard } = await vi.importActual<typeof import('@/components/ai/UndoBatchCard')>('@/components/ai/UndoBatchCard');
    const html = renderToStaticMarkup(createElement(UndoBatchCard, { batch: asBatch(alpha) }));
    expect(html).toContain('Old headline');
    expect(html).toContain('New headline');
    expect(html).toContain('apply-seo');
    expect(html).toContain('Undo batch');
  });

  it('shows the review actions for a pending batch', async () => {
    const { UndoBatchCard } = await vi.importActual<typeof import('@/components/ai/UndoBatchCard')>('@/components/ai/UndoBatchCard');
    const html = renderToStaticMarkup(createElement(UndoBatchCard, { batch: asBatch(beta) }));
    expect(html).toContain('Review this batch');
    expect(html).toContain('data-status="pending_review"');
  });

  it('does not focus a card without a match', async () => {
    const { UndoBatchCard } = await vi.importActual<typeof import('@/components/ai/UndoBatchCard')>('@/components/ai/UndoBatchCard');
    const html = renderToStaticMarkup(createElement(UndoBatchCard, { batch: asBatch(beta) }));
    expect(html).toContain('data-focused="false"');
  });

  it('renders an empty state', async () => {
    const { UndoConsole } = await vi.importActual<typeof import('@/components/ai/UndoBatchCard')>('@/components/ai/UndoBatchCard');
    expect(renderToStaticMarkup(createElement(UndoConsole, { initialBatches: [] }))).toContain('data-undo-empty');
  });
});

describe('capability and boundaries', () => {
  it('registers and mounts undo', () => {
    expect(BUILTIN_ADMIN_FEATURES.has('undo')).toBe(true);
    expect(isAdminRouteMounted('undo')).toBe(true);
  });

  it('keeps UndoBatchCard.tsx admin-only', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/components/ai/UndoBatchCard.tsx'), 'utf8');
    const specifiers = [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1] as string);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const spec of specifiers) {
      expect(spec).not.toMatch(/\(frontend\)|globals\.css|@\/themes|@payloadcms/);
    }
    expect(src).not.toMatch(/export\s+\*/);
    // The only '@/lib/ai/rollback' import is type-only.
    expect(src).toMatch(/import type \{[^}]*\} from '@\/lib\/ai\/rollback'/);
    expect(src.match(/from '@\/lib\/ai\/rollback'/g)).toHaveLength(1);
  });
});
