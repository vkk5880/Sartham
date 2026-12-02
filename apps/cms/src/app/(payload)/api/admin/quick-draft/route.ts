import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

export interface QuickDraftResponse {
  id: string | number;
  title: string;
  slug: string;
  editUrl: string;
}

const CACHE_CONTROL = 'private, no-store';

const QuickDraftBodySchema = z.object({
  title: z.string().trim().min(1).max(180),
  notes: z.string().max(10_000).default(''),
});

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': CACHE_CONTROL } });
}

function buildSlug(title: string): string {
  const base = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  const stem = base || 'draft';
  return `${stem}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

function buildLexicalRoot(notes: string) {
  const lines = notes.trim() === '' ? [''] : notes.split(/\r\n|\r|\n/);
  return {
    root: {
      type: 'root',
      direction: 'ltr' as const,
      format: '' as const,
      indent: 0,
      version: 1,
      children: lines.map((line) => ({
        type: 'paragraph',
        direction: 'ltr' as const,
        format: '' as const,
        indent: 0,
        version: 1,
        textFormat: 0,
        textStyle: '',
        children:
          line === ''
            ? []
            : [{ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: line, version: 1 }],
      })),
    },
  };
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    assertSameOriginMutation(req);
    const { payload, user } = await requireAdminRole(['superadmin', 'editor'], { json: true });
    const { title, notes } = await readJsonBody(req, QuickDraftBodySchema);

    const doc = await trackActiveWriter(() =>
      payload.create({
        collection: 'posts',
        draft: true,
        overrideAccess: false,
        user,
        data: {
          title,
          slug: buildSlug(title),
          content: buildLexicalRoot(notes),
          author: user.id,
          _status: 'draft',
        },
      } as Parameters<typeof payload.create>[0]),
    );

    const created = doc as unknown as { id: string | number; title?: string; slug?: string };
    const body: QuickDraftResponse = {
      id: created.id,
      title: created.title ?? title,
      slug: created.slug ?? '',
      editUrl: `/admin/collections/posts/${created.id}`,
    };
    return json(body, 201);
  } catch (err) {
    if (err instanceof QuiescingError || err instanceof NonPrimaryWriterError) {
      return json({ error: 'Service temporarily unavailable. Try again shortly.' }, 503);
    }
    const res = adminErrorResponse(err);
    res.headers.set('Cache-Control', CACHE_CONTROL);
    if (!(err instanceof AdminAuthError) && res.status === 500) {
      return json({ error: 'Internal Server Error' }, 500);
    }
    return res;
  }
}
