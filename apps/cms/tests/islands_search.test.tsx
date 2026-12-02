// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SearchModalIsland,
  buildSearchResultHref,
  isSafeSearchEndpoint,
  sanitizeResultBasePath,
} from '@/components/islands/SearchModalIsland';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ docs: [{ id: 1, title: 'About Us', slug: 'about' }] }),
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openAndType(term: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: /open search/i }));
  const input = await screen.findByLabelText('Search query');
  fireEvent.change(input, { target: { value: term } });
}

describe('SearchModalIsland', () => {
  it('opens the dialog and queries published pages by title', async () => {
    render(<SearchModalIsland />);
    expect(fetchMock).not.toHaveBeenCalled();
    await openAndType('abo');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url.startsWith('/api/pages?where[title][like]=abo')).toBe(true);
    expect(url).toContain('where[_status][equals]=published');
    const link = await screen.findByRole('link', { name: 'About Us' });
    expect(link.getAttribute('href')).toBe('/about');
  });

  it('honours searchEndpoint and resultBasePath', async () => {
    render(<SearchModalIsland searchEndpoint="/api/posts" resultBasePath="/blog/" />);
    await openAndType('hi');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect((fetchMock.mock.calls[0] as [string])[0].startsWith('/api/posts?')).toBe(true);
    const link = await screen.findByRole('link', { name: 'About Us' });
    expect(link.getAttribute('href')).toBe('/blog/about');
  });

  it('falls back to /api/pages for an unsafe searchEndpoint', async () => {
    render(<SearchModalIsland searchEndpoint="https://evil.example/api/x" />);
    await openAndType('x');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect((fetchMock.mock.calls[0] as [string])[0].startsWith('/api/pages?')).toBe(true);
  });

  it('shows a placeholder and never fetches in isEditorPreview', () => {
    render(<SearchModalIsland isEditorPreview />);
    expect(document.querySelector('[data-island-preview="true"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /open search/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hides the trigger when hideTrigger is set and opens when controlled', async () => {
    render(<SearchModalIsland hideTrigger open />);
    expect(screen.queryByRole('button', { name: /open search/i })).toBeNull();
    expect(await screen.findByLabelText('Search query')).toBeTruthy();
  });
});

describe('search helpers', () => {
  it('isSafeSearchEndpoint accepts only relative /api paths', () => {
    expect(isSafeSearchEndpoint('/api/pages')).toBe(true);
    expect(isSafeSearchEndpoint('/api/custom/things')).toBe(true);
    for (const bad of [
      'https://evil.example/api/x',
      '//evil.example/api/x',
      '/pages',
      '/api/../admin',
      '/api/pages?x=1',
      '/api\\pages',
      '',
      undefined,
    ]) {
      expect(isSafeSearchEndpoint(bad)).toBe(false);
    }
  });

  it('sanitizeResultBasePath keeps safe same-origin prefixes only', () => {
    expect(sanitizeResultBasePath('/blog/')).toBe('/blog');
    expect(sanitizeResultBasePath('')).toBe('');
    for (const bad of ['//evil.example', 'https://evil.example', '/a/../b', 'blog', '/a\\b', '/a b']) {
      expect(sanitizeResultBasePath(bad)).toBe('');
    }
  });

  it('buildSearchResultHref joins base and slug and rejects bad slugs', () => {
    expect(buildSearchResultHref('/blog', 'hello-world')).toBe('/blog/hello-world');
    expect(buildSearchResultHref('', 'about')).toBe('/about');
    expect(buildSearchResultHref('/blog', '../x')).toBeNull();
    expect(buildSearchResultHref('/blog', '')).toBeNull();
  });
});
