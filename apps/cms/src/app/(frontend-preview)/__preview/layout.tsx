import '@/app/(frontend)/globals.css';
// slot:dock-imports
import { Suspense } from 'react';
import { draftMode, headers } from 'next/headers';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { AdminFrontendDock, FrontendDockProvider } from '@/components/admin-shell/AdminFrontendDock';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Preview',
  robots: { index: false, follow: false },
};

export const THEME_PREVIEW_CHANNEL_ID = 'cms-theme-preview';

/** Renders the dock only for a verified superadmin or editor, never for iframe requests. */
export async function PreviewDockServerGate() {
  const requestHeaders = await headers();
  if (requestHeaders.get('sec-fetch-dest')?.toLowerCase() === 'iframe') return null;
  let user: unknown;
  try {
    const payload = await getPayload({ config });
    ({ user } = await payload.auth({ headers: requestHeaders }));
  } catch {
    return null;
  }
  const roles = extractUserRoles(user);
  if (!user || !(roles.includes('superadmin') || roles.includes('editor'))) return null;
  const isDraft = (await draftMode()).isEnabled;
  return <AdminFrontendDock initialIsDraft={isDraft} />;
}

export default function PreviewLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body data-preview-shell="true">
        <FrontendDockProvider>
          {children}
          {/* slot:dock */}
          <Suspense fallback={null}>
            <PreviewDockServerGate />
          </Suspense>
        </FrontendDockProvider>
      </body>
    </html>
  );
}
