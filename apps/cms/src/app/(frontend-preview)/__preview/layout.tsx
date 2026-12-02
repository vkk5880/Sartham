import '@/app/(frontend)/globals.css';
// slot:dock-imports
import { Suspense } from 'react';
import fs from 'node:fs';
import { draftMode, headers } from 'next/headers';
import { getPayload } from 'payload';
import {
  ThemeTokensPayloadSchema,
  parseThemeManifestJson,
  resolveThemeRuntimeSettings,
  type ParsedThemeManifest,
  type ThemeTokensPayload,
} from '@sartham/sdk/themes';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { AdminFrontendDock, FrontendDockProvider } from '@/components/admin-shell/AdminFrontendDock';
import { ThemeModeScript } from '@/components/ThemeModeScript';
import { ThemePreviewListener } from '@/components/runtime/ThemePreviewListener';
import { HostReactBridge } from '@/components/runtime/HostReactBridge';
import { EsmBlockLoader, PuckHostConfigProvider } from '@/lib/runtime/esmBlockLoader';
import { resolveCmsPuckThemeBundle } from '@/features/puck/plugin';
import { serializeThemeImportMap } from '@/lib/runtime/importMap';
import { InlineVisualProvider } from '@/features/inline-editor/InlineVisualProvider';
import { getGoogleFontsHref } from '@/lib/themes/fontLoader';
import { resolveThemeAssetPath } from '@/lib/themes/paths';
import { THEME_PRESETS } from '@/lib/themes/presets';
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler';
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

/**
 * Inline editing is enabled only for a verified superadmin or editor in draft mode.
 * Auth runs first; draftMode() is never read for anonymous or member callers.
 */
async function resolveInlineEditingEnabled(): Promise<boolean> {
  try {
    const requestHeaders = await headers();
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: requestHeaders });
    const roles = extractUserRoles(user);
    if (!user || !(roles.includes('superadmin') || roles.includes('editor'))) return false;
    return (await draftMode()).isEnabled;
  } catch {
    return false;
  }
}

type ManifestCustomSettings = NonNullable<ParsedThemeManifest['customSettings']>;

const FALLBACK_TOKENS: ThemeTokensPayload = THEME_PRESETS['newsroom-classic'];

/** Reads optional Zone 3 `manifest.json` customSettings through the traversal-safe resolver. */
function loadManifestCustomSettings(slug: string): ManifestCustomSettings | null {
  try {
    const manifestPath = resolveThemeAssetPath(slug, 'manifest.json');
    if (!manifestPath) return null;
    return parseThemeManifestJson(fs.readFileSync(manifestPath, 'utf8')).customSettings ?? null;
  } catch {
    return null;
  }
}

/**
 * Loads draft ThemeTokens only for a verified superadmin or editor session.
 * Auth runs before any global read; every other caller gets the default preset.
 */
async function loadPreviewTokens(): Promise<ThemeTokensPayload> {
  try {
    const requestHeaders = await headers();
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: requestHeaders });
    const roles = extractUserRoles(user);
    if (!user || !(roles.includes('superadmin') || roles.includes('editor'))) return FALLBACK_TOKENS;
    const doc = await payload.findGlobal({
      slug: 'theme-tokens' as never,
      draft: true,
      overrideAccess: false,
      user: user as never,
    });
    const parsed = ThemeTokensPayloadSchema.safeParse(doc);
    return parsed.success ? parsed.data : FALLBACK_TOKENS;
  } catch {
    return FALLBACK_TOKENS;
  }
}

export default async function PreviewLayout({ children }: { children: ReactNode }) {
  let tokens = await loadPreviewTokens();
  const manifestSettings = loadManifestCustomSettings(tokens.activeThemeSlug);
  let css: string;
  try {
    css = compileThemeTokensCss(tokens, manifestSettings);
  } catch {
    tokens = FALLBACK_TOKENS;
    css = compileThemeTokensCss(FALLBACK_TOKENS);
  }
  const fontsHref = getGoogleFontsHref([tokens.typography.headingFont, tokens.typography.bodyFont]);
  const runtimeSettings = resolveThemeRuntimeSettings(undefined, tokens);
  const inlineEditingEnabled = await resolveInlineEditingEnabled();
  const bundle = await resolveCmsPuckThemeBundle(tokens.activeThemeSlug);

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeModeScript defaultScheme={runtimeSettings.colorScheme} />
        {/* The import map must precede every module script. */}
        <script type="importmap" dangerouslySetInnerHTML={{ __html: serializeThemeImportMap() }} />
        {fontsHref ? <link id="cms-preview-fonts" rel="stylesheet" href={fontsHref} /> : null}
        <style id="cms-theme-tokens" dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body data-preview-shell="true" className="bg-background text-foreground">
        <HostReactBridge />
        <ThemePreviewListener channelId={THEME_PREVIEW_CHANNEL_ID} initialManifestCustomSettings={manifestSettings} />
        <FrontendDockProvider>
          <InlineVisualProvider enabled={inlineEditingEnabled}>
            {bundle ? (
              <EsmBlockLoader
                activeThemeSlug={bundle.slug}
                themeVersion={bundle.version}
                uiEntrypoint={bundle.moduleUrl}
                approved={bundle.approved}
                expectedSha256={bundle.expectedSha256}
                allowedPuckBlocks={bundle.allowedPuckBlocks}
              >
                {children}
              </EsmBlockLoader>
            ) : (
              <PuckHostConfigProvider>{children}</PuckHostConfigProvider>
            )}
          </InlineVisualProvider>
          {/* slot:dock */}
          <Suspense fallback={null}>
            <PreviewDockServerGate />
          </Suspense>
        </FrontendDockProvider>
      </body>
    </html>
  );
}
