import '@/app/(frontend)/globals.css';
// slot:dock-imports
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Preview',
  robots: { index: false, follow: false },
};

export const THEME_PREVIEW_CHANNEL_ID = 'cms-theme-preview';

export default function PreviewLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body data-preview-shell="true">
        {children}
        {/* slot:dock */}
      </body>
    </html>
  );
}
