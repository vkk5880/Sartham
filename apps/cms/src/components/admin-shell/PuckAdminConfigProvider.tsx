'use client';

import type { ReactNode } from 'react';
import { PuckConfigProvider } from '@delmaredigital/payload-puck/client';
import { puckConfig } from '@/features/puck/puckConfig';

/**
 * Supplies the host Puck config to `/admin/puck-editor/*`. `@delmaredigital/payload-puck` renders
 * "Puck Configuration Required" without it. A client component, so the config's render functions never
 * cross the RSC boundary.
 */
export function PuckAdminConfigProvider({
  children,
  editorCss,
  editorStylesheets,
}: {
  children?: ReactNode;
  /** Compiled theme-token CSS for the canvas iframe, which no longer inherits the admin page's CSS. */
  editorCss?: string;
  editorStylesheets?: string[];
}) {
  return (
    <PuckConfigProvider config={puckConfig} editorCss={editorCss} editorStylesheets={editorStylesheets}>
      {children}
    </PuckConfigProvider>
  );
}
