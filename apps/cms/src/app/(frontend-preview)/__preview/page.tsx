import type { Metadata } from 'next';
import { draftMode, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';

export const dynamic = 'force-dynamic';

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

async function resolveHome() {
  const { payload, user } = await requirePreviewEditorContext();
  const isDraft = (await draftMode()).isEnabled;
  const result = await payload.find({
    collection: 'pages',
    where: { slug: { equals: 'home' } },
    limit: 1,
    draft: isDraft,
    user: user as never,
    overrideAccess: false,
  });
  return { doc: result.docs[0] as { id: number | string; title?: string; slug?: string } | undefined, isDraft };
}

export async function generateMetadata(): Promise<Metadata> {
  const { doc } = await resolveHome();
  return { title: doc?.title ?? 'Preview', robots: { index: false, follow: false } };
}

export default async function PreviewHomePage() {
  const { doc, isDraft } = await resolveHome();
  if (!doc) {
    return (
      <main data-preview-empty="true">
        <p>No home page has been created yet.</p>
      </main>
    );
  }
  return (
    <main>
      {/* slot:dock-target */}
      <DockTargetMeta collection="pages" id={doc.id} slug={doc.slug ?? 'home'} isDraft={isDraft} />
      <h1>{doc.title}</h1>
    </main>
  );
}
