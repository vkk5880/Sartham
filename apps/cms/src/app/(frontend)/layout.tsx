import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getPayload } from 'payload';
import {
  THEME_COLOR_TOKEN_KEYS,
  parseStoredThemeTokens,
  resolveThemeRuntimeSettings,
  type ThemeTokensPayload,
} from '@sartham/sdk/themes';
import config from '@/payload.config';
import { getFrontendPayloadScopeKey, getOrLoadFrontendCache, FRONTEND_CACHE_TTL_MS } from '@/lib/cache/frontendMemoryCache';
import { ThemeModeScript } from '@/components/ThemeModeScript';
import { getGoogleFontsHref } from '@/lib/themes/fontLoader';
import { HostReactBridge } from '@/components/runtime/HostReactBridge';
import { EsmBlockLoader, PuckHostConfigProvider } from '@/lib/runtime/esmBlockLoader';
import { resolveCmsPuckThemeBundle } from '@/features/puck/plugin';
import { serializeThemeImportMap } from '@/lib/runtime/importMap';
import { getThemeRegistry, resolveActiveThemeStylesheetHref } from '@/lib/themes/registry';
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler';

export const metadata: Metadata = {
  title: 'Sartham',
  description: 'Sartham self-hosted CMS and commerce engine.',
};

function palette(lightness: number, foreground: number): ThemeTokensPayload['lightTokens'] {
  return Object.fromEntries(
    THEME_COLOR_TOKEN_KEYS.map((key) => [
      key,
      /oreground$/.test(key) || key === 'foreground' ? `oklch(${foreground} 0.01 260)` : `oklch(${lightness} 0.01 260)`,
    ]),
  ) as ThemeTokensPayload['lightTokens'];
}

/** Safe fallback used before the `theme-tokens` global exists or while the database is unavailable. */
const DEFAULT_TOKENS: ThemeTokensPayload = {
  activeThemeSlug: 'editorial-newsroom',
  presetId: 'default',
  lightTokens: palette(0.99, 0.2),
  darkTokens: palette(0.18, 0.96),
  radius: 0.625,
  typography: { headingFont: 'Inter', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  layoutSettings: {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
};

async function loadTokens(): Promise<ThemeTokensPayload> {
  try {
    const payload = await getPayload({ config });
    // Public anonymous read of the same global with default access: safe to share across requests for a few seconds.
    const doc = await getOrLoadFrontendCache(
      `${getFrontendPayloadScopeKey(payload)}|theme-css`,
      ['global:theme-tokens', 'global:site-settings'],
      FRONTEND_CACHE_TTL_MS,
      () => payload.findGlobal({ slug: 'theme-tokens' as never }),
    );
    const parsed = parseStoredThemeTokens(doc);
    if (parsed) return parsed;
  } catch {
    // Database or global not initialised yet (for example during static build): use the default.
  }
  return DEFAULT_TOKENS;
}

export default async function FrontendLayout({ children }: { children: ReactNode }) {
  const tokens = await loadTokens();
  let css: string;
  try {
    css = compileThemeTokensCss(tokens);
  } catch {
    css = compileThemeTokensCss(DEFAULT_TOKENS);
  }
  const fontsHref = getGoogleFontsHref([tokens.typography.headingFont, tokens.typography.bodyFont]);
  let themeStylesHref: string | null = null;
  try {
    themeStylesHref = resolveActiveThemeStylesheetHref(tokens.activeThemeSlug, await getThemeRegistry());
  } catch {
    // Registry scan failed: fall back to the compiled built-in styles.
  }
  const bundle = await resolveCmsPuckThemeBundle(tokens.activeThemeSlug);
  const runtime = resolveThemeRuntimeSettings(undefined, tokens);

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeModeScript defaultScheme={runtime.colorScheme} />
        {fontsHref ? <link rel="stylesheet" href={fontsHref} /> : null}
        {/* The import map must precede every module script. */}
        <script type="importmap" dangerouslySetInnerHTML={{ __html: serializeThemeImportMap() }} />
        {themeStylesHref ? <link rel="stylesheet" href={themeStylesHref} /> : null}
        <style id="cms-theme-tokens" dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body className="bg-background text-foreground">
        <HostReactBridge />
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
      </body>
    </html>
  );
}
