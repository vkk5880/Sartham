import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';
import { getPuckEditorHref } from '@/lib/admin/editorLinks';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;
const DEFAULT_TITLE = 'Untitled Page';

const bodySchema = z.object({ title: z.string().max(200).optional() }).strict();

export type CreatePuckPageBody = z.infer<typeof bodySchema>;

export interface CreatePuckPageResponse {
  id: string | number;
  slug: string;
  redirectUrl: string;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    assertSameOriginMutation(req);
    const { payload, user } = await requireAdminRole(['superadmin', 'editor'], { json: true });
    const body = await readJsonBody<CreatePuckPageBody>(req, bodySchema, { optional: true });

    const title = body.title?.trim() || DEFAULT_TITLE;
    const slug = `untitled-page-${Date.now()}-${randomBytes(4).toString('hex')}`;

    const doc = await trackActiveWriter(() =>
      payload.create({
        collection: 'pages',
        data: { title, slug, _status: 'draft' },
        draft: true,
        overrideAccess: false,
        user,
      }),
    );

    const result: CreatePuckPageResponse = {
      id: doc.id,
      slug: typeof doc.slug === 'string' ? doc.slug : slug,
      redirectUrl: getPuckEditorHref('pages', doc.id),
    };
    return NextResponse.json(result, { status: 201, headers: NO_STORE });
  } catch (err) {
    if (err instanceof QuiescingError || err instanceof NonPrimaryWriterError) {
      return NextResponse.json({ error: 'Service temporarily unavailable.' }, { status: 503, headers: NO_STORE });
    }
    return adminErrorResponse(err);
  }
}
