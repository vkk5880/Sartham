import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getPayload } from 'payload';
import {
  THEME_COLOR_TOKEN_KEYS,
  ThemeTokensPayloadSchema,
  resolveThemeRuntimeSettings,
  type ThemeTokensPayload,
} from '@sartham/sdk/themes';
import config from '@/payload.config';
import { ThemeModeScript } from '@/components/ThemeModeScript';
import { getGoogleFontsHref } from '@/lib/themes/fontLoader';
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
    const doc = await payload.findGlobal({ slug: 'theme-tokens' as never });
    const parsed = ThemeTokensPayloadSchema.safeParse(doc);
    if (parsed.success) return parsed.data;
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
  const runtime = resolveThemeRuntimeSettings(undefined, tokens);

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeModeScript defaultScheme={runtime.colorScheme} />
        {fontsHref ? <link rel="stylesheet" href={fontsHref} /> : null}
        <style id="cms-theme-tokens" dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body className="bg-background text-foreground">{children}</body>
    </html>
  );
}
