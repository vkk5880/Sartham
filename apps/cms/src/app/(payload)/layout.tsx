import '@payloadcms/next/css';
import './custom.css';
import { handleServerFunctions, RootLayout } from '@payloadcms/next/layouts';
import { headers as nextHeaders } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { getPayload } from 'payload';
import type { ServerFunctionClient } from 'payload';
import type { HtmlHTMLAttributes, ReactNode } from 'react';
import { resolveValidAdminSkin } from '@/collections/Users';
import { PuckAdminConfigProvider } from '@/components/admin-shell/PuckAdminConfigProvider';
import { resolveCmsPuckCanvasStyles } from '@/features/puck/plugin';
import { hasRole } from '@/lib/auth/access';
import config from '@/payload.config';
import { importMap } from './admin/importMap.js';

type LayoutProps = { children: ReactNode };

const serverFunction: ServerFunctionClient = async function (args) {
  'use server';
  return handleServerFunctions({ ...args, config, importMap });
};

const LOGIN_PATH = '/admin/login';
const PROTECTED_PREFIXES = ['/admin/custom', '/admin/puck-editor', '/admin/visual-editor'];
const EDITOR_ONLY_PREFIXES = ['/admin/puck-editor', '/admin/visual-editor'];

const underPrefix = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/** The path hint forwarded by proxy.ts. Only a same-origin `/admin/...` path is accepted; it is never trusted for authorization. */
function readAdminPathHint(value: string | null): string | null {
  if (!value || value.length > 2048) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value) || value.startsWith('//')) return null;
  const path = value.split(/[?#]/, 1)[0] ?? '';
  return path === '/admin' || path.startsWith('/admin/') ? value : null;
}

export default async function PayloadAdminLayout({ children }: LayoutProps) {
  let skin = resolveValidAdminSkin(undefined);
  let user: unknown = null;
  let authResolved = false;
  const headers = await nextHeaders();
  const hint = readAdminPathHint(headers.get('x-sartham-admin-path'));
  const pathname = hint ? (hint.split(/[?#]/, 1)[0] ?? '') : '';

  if (pathname !== LOGIN_PATH) {
    try {
      const payload = await getPayload({ config });
      const result = await payload.auth({ headers });
      user = result.user ?? null;
      authResolved = true;
      skin = resolveValidAdminSkin((user as { adminSkin?: unknown } | null)?.adminSkin);
    } catch {
      skin = 'default';
    }
  }

  // Redirect only when auth resolved cleanly as "no user"; a transient boot failure must not bounce a signed-in editor.
  if (pathname && PROTECTED_PREFIXES.some((p) => underPrefix(pathname, p))) {
    if (authResolved && !user) redirect(`${LOGIN_PATH}?redirect=${encodeURIComponent(hint as string)}`);
    if (
      authResolved &&
      EDITOR_ONLY_PREFIXES.some((p) => underPrefix(pathname, p)) &&
      !hasRole(user, 'superadmin') &&
      !hasRole(user, 'editor')
    ) {
      notFound();
    }
  }

  // Only the Puck editor needs the canvas theme styles, so other admin views skip the extra global read.
  const canvas =
    authResolved && pathname && underPrefix(pathname, '/admin/puck-editor') ? await resolveCmsPuckCanvasStyles() : null;

  return (
    <RootLayout
      config={config}
      importMap={importMap}
      serverFunction={serverFunction}
      htmlProps={{ 'data-admin-skin': skin, suppressHydrationWarning: true } as HtmlHTMLAttributes<HTMLHtmlElement>}
    >
      <PuckAdminConfigProvider editorCss={canvas?.editorCss} editorStylesheets={canvas?.editorStylesheets}>
        {children}
      </PuckAdminConfigProvider>
    </RootLayout>
  );
}
