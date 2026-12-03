import type { Metadata } from 'next';
import type * as React from 'react';
import { draftMode, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';
import { LivePreviewWrapper, type LivePreviewPageData } from '@/components/LivePreviewWrapper';
import { ExtQueryError, actorFromUser, extQueryExecutor } from '@/lib/schemas/extQueryExecutor';
import { hydratePageBlocks } from '@/features/puck/hydratePageData';

export const dynamic = 'force-dynamic';

export interface PreviewSlugRouteProps {
  params: Promise<{ slug: string[] }>;
}

type PreviewDoc = { id: number | string; title?: string; slug?: string; _status?: string | null; status?: string | null };
type PreviewResolution =
  | { collection: 'pages' | 'posts'; doc: PreviewDoc; isDraft: boolean; template?: undefined }
  | { collection: 'custom_entries'; doc: PreviewDoc; isDraft: boolean; template: PreviewDoc };

/** Fail-closed gate. Runs before `draftMode()` and before any query. */
async function requirePreviewEditorContext() {
  let payload: Awaited<ReturnType<typeof getPayload>>;
  let user: unknown;
  try {
    payload = await getPayload({ config });
    ({ user } = await payload.auth({ headers: await headers() }));
  } catch {
    notFound();
  }
  const roles = extractUserRoles(user);
  if (!user || !(roles.includes('superadmin') || roles.includes('editor'))) notFound();
  return { payload, user: user as NonNullable<typeof user> };
}

/** Returns clean segments, or null when any segment is empty, traversal, or an encoded/raw separator. */
function sanitizeSegments(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: string[] = [];
  for (const part of raw) {
    if (typeof part !== 'string' || part.length === 0) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    for (const value of [part, decoded]) {
      // eslint-disable-next-line no-control-regex
      if (/[\\/?#\u0000-\u001f]/.test(value) || value === '.' || value.includes('..')) return null;
      if (/%(2e|2f|5c|00)/i.test(value)) return null;
    }
    out.push(decoded);
  }
  return out;
}

/** Decision D5: `<schemaSlug>/<entrySlug>` rendered through the schema's linked Puck template page. */
async function resolveCustomEntry(
  payload: Awaited<ReturnType<typeof getPayload>>,
  user: unknown,
  segments: string[],
  isDraft: boolean,
): Promise<PreviewResolution | null> {
  if (segments.length !== 2) return null;
  const collections = payload.collections as unknown as Record<string, unknown>;
  if (!collections['_custom_schemas']) return null;
  const [schemaSlug, entrySlug] = segments;
  let entry: PreviewDoc;
  let templateSlug: string;
  try {
    // Role-checked through the ext executor so jsonb and table (ext_<slug>) engines both resolve.
    const schema = await extQueryExecutor.loadCustomSchemaBySlug(payload, schemaSlug);
    templateSlug = typeof schema.puckTemplateSlug === 'string' ? schema.puckTemplateSlug : '';
    if (templateSlug.length === 0) return null;
    const target = extQueryExecutor.resolveTargetSelector(entrySlug, 'slug');
    const dto = await extQueryExecutor.getEntry(payload, schemaSlug, target, actorFromUser(user));
    if (dto.status !== (isDraft ? 'draft' : 'published')) return null;
    entry = { id: dto.id, slug: dto.slug, status: dto.status, title: dto.slug };
  } catch (error) {
    if (error instanceof ExtQueryError) return null;
    throw error;
  }
  const templates = await payload.find({
    collection: 'pages',
    where: { slug: { equals: templateSlug } },
    limit: 1,
    depth: 1,
    draft: isDraft,
    user: user as never,
    overrideAccess: false,
  });
  const template = templates.docs[0] as PreviewDoc | undefined;
  if (!template) return null;
  return { collection: 'custom_entries', doc: entry, isDraft, template };
}

async function resolveDocument(params: PreviewSlugRouteProps['params']): Promise<PreviewResolution> {
  const { payload, user } = await requirePreviewEditorContext();
  const segments = sanitizeSegments((await params).slug);
  if (!segments) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const base = { limit: 1, depth: 1, draft: isDraft, user: user as never, overrideAccess: false } as const;

  const isBlogPath = segments[0] === 'blog';
  if (isBlogPath && segments.length !== 2) notFound();
  const postSlug = isBlogPath ? segments[1] : segments.length === 1 ? segments[0] : undefined;

  if (!isBlogPath) {
    const pages = await payload.find({
      collection: 'pages',
      where: { slug: { equals: segments.join('/') } },
      ...base,
    });
    if (pages.docs[0]) return { collection: 'pages' as const, doc: pages.docs[0] as PreviewDoc, isDraft };
  }
  if (postSlug) {
    const posts = await payload.find({
      collection: 'posts',
      where: { slug: { equals: postSlug } },
      ...base,
    });
    if (posts.docs[0]) return { collection: 'posts' as const, doc: posts.docs[0] as PreviewDoc, isDraft };
  }
  const custom = await resolveCustomEntry(payload, user, segments, isDraft);
  if (custom) return custom;
  notFound();
}

export async function generateMetadata({ params }: PreviewSlugRouteProps): Promise<Metadata> {
  const { doc } = await resolveDocument(params);
  return { title: doc.title ?? 'Preview', robots: { index: false, follow: false } };
}

export default async function PreviewSlugPage({ params }: PreviewSlugRouteProps) {
  const resolved = await resolveDocument(params);
  const { collection, doc, isDraft } = resolved;
  const pageDoc = resolved.template ?? (collection === 'pages' ? doc : null);
  let body: React.ReactNode = <h1>{doc.title}</h1>;
  if (pageDoc) {
    const { payload, user } = await requirePreviewEditorContext();
    const { hydratedPuckData, preloadedArticles, preloadedForms } = await hydratePageBlocks({ payload, page: pageDoc as never, draft: isDraft, user });
    body = (
      <LivePreviewWrapper
        initialData={{ ...(pageDoc as LivePreviewPageData), puckData: hydratedPuckData }}
        preloadedArticles={preloadedArticles}
        preloadedForms={preloadedForms}
      />
    );
  }
  const dockIsDraft = collection === 'custom_entries' ? doc.status === 'draft' : collection === 'pages' ? doc._status === 'draft' : isDraft;
  return (
    <main>
      {/* slot:dock-target */}
      <DockTargetMeta collection={collection} id={String(doc.id)} slug={doc.slug ?? ''} isDraft={dockIsDraft} />
      {body}
    </main>
  );
}
