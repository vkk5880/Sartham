import type { Metadata } from 'next';
import { draftMode, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';

export const dynamic = 'force-dynamic';

export interface PreviewSlugRouteProps {
  params: Promise<{ slug: string[] }>;
}

type PreviewDoc = { id: number | string; title?: string; slug?: string };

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

async function resolveDocument(params: PreviewSlugRouteProps['params']) {
  const { payload, user } = await requirePreviewEditorContext();
  const segments = sanitizeSegments((await params).slug);
  if (!segments) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const base = { limit: 1, draft: isDraft, user: user as never, overrideAccess: false } as const;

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
  notFound();
}

export async function generateMetadata({ params }: PreviewSlugRouteProps): Promise<Metadata> {
  const { doc } = await resolveDocument(params);
  return { title: doc.title ?? 'Preview', robots: { index: false, follow: false } };
}

export default async function PreviewSlugPage({ params }: PreviewSlugRouteProps) {
  const { collection, doc, isDraft } = await resolveDocument(params);
  return (
    <main>
      {/* slot:dock-target */}
      <DockTargetMeta collection={collection} id={doc.id} slug={doc.slug ?? ''} isDraft={isDraft} />
      <h1>{doc.title}</h1>
    </main>
  );
}
