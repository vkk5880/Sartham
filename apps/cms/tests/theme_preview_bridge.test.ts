// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_COLOR_TOKEN_KEYS, type ThemeTokensPayload } from '@sartham/sdk/themes';
import { ThemePreviewListener } from '@/components/runtime/ThemePreviewListener';
import {
  THEME_PREVIEW_MESSAGE_TYPE,
  sendThemePreview,
} from '@/components/theme-customizer/PreviewBridge';

const CHANNEL = 'chan-1';
const manifest = {
  accent: {
    type: 'oklch',
    label: 'Accent',
    default: 'oklch(0.6 0.2 30)',
    darkDefault: 'oklch(0.7 0.2 30)',
    cssVar: '--brand-accent',
  },
} as never;

function colors(l: number) {
  return Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, `oklch(${l} 0.1 250)`]));
}

function makeTokens(colorScheme: 'light' | 'dark' | 'auto' = 'dark', extra: Record<string, unknown> = {}) {
  return {
    activeThemeSlug: 'editorial-newsroom',
    presetId: 'default',
    lightTokens: colors(0.98),
    darkTokens: colors(0.2),
    radius: 0.625,
    typography: { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
    layoutSettings: {
      colorScheme,
      navigationLayout: 'inline',
      feedLayout: 'magazine',
      postLayout: 'post-classic',
      layoutWidth: 'boxed',
      showReadingProgress: false,
    },
    ...extra,
  } as unknown as ThemeTokensPayload;
}

function post(data: unknown, init: { origin?: string; source?: unknown } = {}): void {
  const event = new MessageEvent('message', {
    data,
    origin: init.origin ?? window.location.origin,
    source: (init.source ?? window.parent) as MessageEventSource,
  });
  act(() => {
    window.dispatchEvent(event);
  });
}

function envelope(payload: unknown = makeTokens(), channelId = CHANNEL, extra: Record<string, unknown> = {}) {
  return { type: THEME_PREVIEW_MESSAGE_TYPE, channelId, payload, ...extra };
}

const styleText = () => document.getElementById('cms-theme-tokens')?.textContent ?? null;

beforeEach(() => {
  document.head.innerHTML = '<style id="cms-theme-tokens">/* initial */</style>';
  document.documentElement.classList.remove('dark');
});
afterEach(cleanup);

describe('ThemePreviewListener', () => {
  it('applies a valid message in under 16 ms and toggles .dark', () => {
    render(createElement(ThemePreviewListener, { channelId: CHANNEL, initialManifestCustomSettings: manifest }));
    // Warm the compile path once so the frame budget measures steady-state apply, not first-call JIT.
    post(envelope(makeTokens('light')));
    const start = performance.now();
    post(envelope(makeTokens('dark')));
    expect(performance.now() - start).toBeLessThan(16);
    expect(styleText()).toContain('--radius:0.625rem');
    expect(styleText()).toContain('--brand-accent');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    post(envelope(makeTokens('light')));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('ignores manifestCustomSettings carried on event.data', () => {
    render(createElement(ThemePreviewListener, { channelId: CHANNEL, initialManifestCustomSettings: manifest }));
    post(
      envelope(makeTokens(), CHANNEL, {
        manifestCustomSettings: {
          evil: { type: 'text', label: 'x', default: 'pwn', cssVar: '--evil-var' },
        },
      }),
    );
    expect(styleText()).toContain('--brand-accent');
    expect(styleText()).not.toContain('--evil-var');
  });

  it('drops foreign origin, foreign source, wrong channel and malformed envelopes', () => {
    render(createElement(ThemePreviewListener, { channelId: CHANNEL, initialManifestCustomSettings: manifest }));
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);

    post(envelope(), { origin: 'https://evil.example' });
    post(envelope(), { source: iframe.contentWindow });
    post(envelope(makeTokens(), 'other-channel'));
    post(null);
    post('string');
    post({ type: 'WRONG', channelId: CHANNEL, payload: makeTokens() });
    post(envelope({ nope: true }));
    post(envelope(makeTokens('dark', { radius: 99 })));

    expect(styleText()).toBe('/* initial */');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    iframe.remove();
  });

  it('fails closed on CSS-injection payloads', () => {
    render(createElement(ThemePreviewListener, { channelId: CHANNEL, initialManifestCustomSettings: manifest }));
    const bad = makeTokens('dark', { lightTokens: { ...colors(0.9), primary: '</style><script>x</script>' } });
    expect(() => post(envelope(bad))).not.toThrow();
    expect(styleText()).toBe('/* initial */');
  });

  it('detaches on unmount', () => {
    const { unmount } = render(createElement(ThemePreviewListener, { channelId: CHANNEL }));
    unmount();
    post(envelope());
    expect(styleText()).toBe('/* initial */');
  });

  it('listener source imports nothing from theme-customizer, admin-shell or @payloadcms', () => {
    const src = readFileSync(
      path.resolve(__dirname, '../src/components/runtime/ThemePreviewListener.tsx'),
      'utf8',
    );
    expect(src).not.toMatch(/from\s+['"][^'"]*theme-customizer/);
    expect(src).not.toMatch(/from\s+['"][^'"]*admin-shell/);
    expect(src).not.toMatch(/from\s+['"]@payloadcms\//);
  });
});

describe('sendThemePreview', () => {
  it('posts a typed envelope to the current origin only', () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    const payload = makeTokens();
    sendThemePreview(iframe, CHANNEL, payload);
    expect(postMessage).toHaveBeenCalledWith(
      { type: THEME_PREVIEW_MESSAGE_TYPE, channelId: CHANNEL, payload },
      window.location.origin,
    );
  });

  it('is a no-op without an iframe window', () => {
    expect(() => sendThemePreview(null, CHANNEL, makeTokens())).not.toThrow();
  });
});
