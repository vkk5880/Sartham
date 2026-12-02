// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchTrigger } from '@/themes/editorial-newsroom/partials/SearchTrigger';
import { SkipToContent } from '@/themes/editorial-newsroom/partials/SkipToContent';
import {
  THEME_MODE_STORAGE_KEY,
  ThemeToggle,
} from '@/themes/editorial-newsroom/partials/ThemeToggle';

const dir = resolve(__dirname, '../src/themes/editorial-newsroom/partials');
const FILES = ['ThemeToggle.tsx', 'SearchTrigger.tsx', 'SkipToContent.tsx'];

beforeEach(() => {
  document.documentElement.classList.remove('dark');
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('dark');
});

describe('ThemeToggle', () => {
  it('flips .dark, stores the mode, updates aria and never writes document.cookie', async () => {
    const cookieSet = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: cookieSet });
    try {
      render(<ThemeToggle />);
      const btn = screen.getByRole('button');
      expect(btn.getAttribute('aria-pressed')).toBe('false');
      const lightLabel = btn.getAttribute('aria-label');

      await act(async () => {
        fireEvent.click(btn);
      });
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark');
      expect(btn.getAttribute('aria-pressed')).toBe('true');
      expect(btn.getAttribute('aria-label')).not.toBe(lightLabel);

      await act(async () => {
        fireEvent.click(btn);
      });
      expect(document.documentElement.classList.contains('dark')).toBe(false);
      expect(window.localStorage.getItem('cms-theme-mode')).toBe('light');
      expect(btn.getAttribute('aria-pressed')).toBe('false');
      expect(cookieSet).not.toHaveBeenCalled();
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      if (original) Object.defineProperty(Document.prototype, 'cookie', original);
    }
  });

  it('reports aria-pressed=true when .dark exists before mount', () => {
    document.documentElement.classList.add('dark');
    render(<ThemeToggle />);
    expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true');
  });

  it('still flips the class when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    render(<ThemeToggle />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });
});

describe('SearchTrigger', () => {
  it('calls onOpenSearch once on click', () => {
    const spy = vi.fn();
    render(<SearchTrigger onOpenSearch={spy} />);
    fireEvent.click(screen.getByRole('button', { name: 'Search articles' }));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('renders a link to /blog?q= without a callback', () => {
    render(<SearchTrigger />);
    const link = screen.getByRole('link', { name: 'Search articles' });
    expect(link.getAttribute('href')).toBe('/blog?q=');
  });
});

describe('SkipToContent', () => {
  it('links to #main-content, is focusable and uses sr-only focus classes', () => {
    render(<SkipToContent />);
    const a = screen.getByRole('link');
    expect(a.getAttribute('href')).toBe('#main-content');
    expect(a.className).toContain('sr-only');
    expect(a.className).toContain('focus:not-sr-only');
    a.focus();
    expect(document.activeElement).toBe(a);
  });

  it('strips a leading # and accepts safe ids', () => {
    render(<SkipToContent targetId="#page-body" />);
    expect(screen.getByRole('link').getAttribute('href')).toBe('#page-body');
  });

  it.each(['x" onclick="y', '1abc', 'a b', 'javascript:alert(1)//', ''])(
    'falls back to main-content for unsafe id %j',
    (bad) => {
      render(<SkipToContent targetId={bad} />);
      expect(screen.getByRole('link').getAttribute('href')).toBe('#main-content');
      cleanup();
    },
  );
});

describe('source scan', () => {
  const forbidden = [
    /from\s+['"]payload['"]/,
    /@payloadcms\//,
    /admin-shell/,
    /lib\/admin/,
    /lib\/themes/,
    /framer-motion/,
    /\bcookies\b/,
    /\bheaders\b/,
    /document\.cookie/,
  ];
  const palette =
    /\b(?:bg|text|border|ring|fill|stroke|from|to|via|divide|outline)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)(?:-\d{2,3})?\b/;

  it.each(FILES)('%s has no forbidden imports or palette classes', (file) => {
    const src = readFileSync(resolve(dir, file), 'utf8');
    for (const re of forbidden) expect(src).not.toMatch(re);
    expect(src).not.toMatch(palette);
    expect(src).not.toMatch(/useEffect/);
  });
});
