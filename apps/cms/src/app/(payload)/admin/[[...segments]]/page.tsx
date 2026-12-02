import type { Metadata } from 'next';
import { generatePageMetadata, RootPage } from '@payloadcms/next/views';
import config from '@/payload.config';
import { createGuardedAdminImportMap } from '@/lib/admin/guardCustomAdminView';
import { importMap as generatedImportMap } from '../importMap.js';

const importMap = createGuardedAdminImportMap(generatedImportMap);

type PageProps = {
  params: Promise<{ segments: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] }>;
};

export const generateMetadata = ({ params, searchParams }: PageProps): Promise<Metadata> =>
  generatePageMetadata({ config, params, searchParams });

export default function AdminPage({ params, searchParams }: PageProps) {
  return RootPage({ config, params, searchParams, importMap });
}
