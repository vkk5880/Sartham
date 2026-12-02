import type { Metadata } from 'next';
import { generatePageMetadata, RootPage } from '@payloadcms/next/views';
import config from '@/payload.config';
import { notFound } from 'next/navigation';
import { AdminAuthError, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { createGuardedAdminImportMap } from '@/lib/admin/guardCustomAdminView';
import { importMap as generatedImportMap } from '../importMap.js';

const importMap = createGuardedAdminImportMap(generatedImportMap);

type PageProps = {
  params: Promise<{ segments: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] }>;
};

export const generateMetadata = ({ params, searchParams }: PageProps): Promise<Metadata> =>
  generatePageMetadata({ config, params, searchParams });

export default async function AdminPage({ params, searchParams }: PageProps) {
  // The inline visual editor view is editor-only. Checked here as well as through the guarded import map.
  const { segments } = await params;
  if (segments?.[0] === 'visual-editor') {
    try {
      await requireAdminRole(['superadmin', 'editor']);
    } catch (err) {
      if (err instanceof AdminAuthError) notFound();
      throw err;
    }
  }
  return RootPage({ config, params, searchParams, importMap });
}
