'use client';

import * as React from 'react';
import { ThemeTokensPayloadSchema, type ParsedThemeManifest } from '@sartham/sdk/themes';
import { getGoogleFontsHref } from '@/lib/themes/fontLoader';
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler';

/** Envelope discriminator shared with the admin-side sender (re-exported by PreviewBridge). */
export const THEME_PREVIEW_MESSAGE_TYPE = 'CMS_THEME_PREVIEW_UPDATE' as const;

type ManifestCustomSettings = NonNullable<ParsedThemeManifest['customSettings']>;

export interface ThemePreviewListenerProps {
  /** Per-preview channel id, minted server-side and shared with the sender. */
  channelId: string;
  /** Server-passed manifest settings. The only source of manifest settings; never read from messages. */
  initialManifestCustomSettings?: Readonly<Record<string, ManifestCustomSettings[string]>> | null;
}

const STYLE_ID = 'cms-theme-tokens';
const FONT_LINK_ID = 'cms-preview-fonts';

function applyColorScheme(scheme: 'light' | 'dark' | 'auto'): void {
  const root = document.documentElement;
  let dark = scheme === 'dark';
  if (scheme === 'auto') {
    dark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  root.classList.toggle('dark', dark);
}

function collectFonts(
  payload: ReturnType<typeof ThemeTokensPayloadSchema.parse>,
  manifest: ThemePreviewListenerProps['initialManifestCustomSettings'],
): string[] {
  const fonts = [payload.typography.headingFont, payload.typography.bodyFont];
  if (manifest) {
    for (const [key, field] of Object.entries(manifest)) {
      if (field.type !== 'font') continue;
      const override = payload.customSettings?.[key];
      const value = typeof override === 'string' ? override : field.default;
      if (typeof value === 'string') fonts.push(value);
    }
  }
  return fonts;
}

function applyFonts(fonts: string[]): void {
  const href = getGoogleFontsHref(fonts);
  let link = document.getElementById(FONT_LINK_ID) as HTMLLinkElement | null;
  if (!href) {
    link?.remove();
    return;
  }
  if (!link) {
    link = document.createElement('link');
    link.id = FONT_LINK_ID;
    link.rel = 'stylesheet';
    document.head.appendChild(link);
  }
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}

/**
 * Preview-side receiver. Applies a theme message only when origin, source, channel id and envelope all match.
 * Renders nothing. Fails closed: any invalid or unsafe payload leaves the DOM untouched.
 */
export function ThemePreviewListener({
  channelId,
  initialManifestCustomSettings = null,
}: ThemePreviewListenerProps): null {
  React.useEffect(() => {
    const handler = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== window.parent) return;
      const data: unknown = event.data;
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
      const envelope = data as Record<string, unknown>;
      if (envelope.type !== THEME_PREVIEW_MESSAGE_TYPE) return;
      if (typeof envelope.channelId !== 'string' || envelope.channelId !== channelId) return;
      const parsed = ThemeTokensPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) return;

      try {
        // manifestCustomSettings is pinned to the server-passed prop; envelope.manifestCustomSettings is never read.
        const css = compileThemeTokensCss(parsed.data, initialManifestCustomSettings);
        const fonts = collectFonts(parsed.data, initialManifestCustomSettings);
        let style = document.getElementById(STYLE_ID);
        if (!style) {
          style = document.createElement('style');
          style.id = STYLE_ID;
          document.head.appendChild(style);
        }
        style.textContent = css;
        applyFonts(fonts);
        applyColorScheme(parsed.data.layoutSettings.colorScheme);
      } catch {
        // Invalid or unsafe payload: drop silently, preview keeps its last good state.
      }
    };

    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [channelId, initialManifestCustomSettings]);

  return null;
}
