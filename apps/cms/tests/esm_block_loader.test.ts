// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Stand-ins live in this test file only. The Puck client package and the host puckConfig are mocked.
vi.mock('@delmaredigital/payload-puck/client', async () => {
  const React = await import('react');
  return {
    PuckConfigProvider: (props: { children?: React.ReactNode; integrations?: unknown[] }) =>
      React.createElement(
        'div',
        { 'data-testid': 'puck', 'data-integrations': String(props.integrations?.length ?? 0) },
        props.children,
      ),
  };
});
vi.mock('@/features/puck/puckConfig', () => ({ puckConfig: { components: {} } }));

import { render, screen, waitFor, cleanup } from '@testing-library/react';
import React from 'react';
import {
  EsmBlockLoader,
  assertSafeThemeModuleUrl,
  loadExternalEsmBlock,
  resetEsmBlockLoaderCache,
  verifyThemeBundleIntegrity,
} from '@/lib/runtime/esmBlockLoader';
import { normalizeSha256Digest, resolveApprovedThemeBundle } from '@/lib/runtime/themeBundleTrust';
import { validateThemeTokensBeforeValidate } from '@/globals/ThemeTokens';

const URL_OK = '/_themes/shop-demo/1.0.0/dist/ui.esm.js';
const BUNDLE = 'export default { name: "shop", components: { Hero: {} } }';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function fetcherFor(body: string, init: { status?: number; type?: string } = {}) {
  return vi.fn(
    async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: { 'content-type': init.type ?? 'text/javascript' },
      }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const integration = { name: 'shop', components: { Hero: {} } };

beforeEach(() => resetEsmBlockLoaderCache());
afterEach(() => cleanup());

describe('assertSafeThemeModuleUrl', () => {
  it('accepts gateway and dev asset URLs', () => {
    expect(assertSafeThemeModuleUrl(URL_OK)).toBe(URL_OK);
    const dev = '/api/runtime/themes/shop-demo/1.0.0/dist/ui.esm.js';
    expect(assertSafeThemeModuleUrl(dev)).toBe(dev);
  });

  it.each([
    '../../etc/passwd',
    '/_themes/shop-demo/1.0.0/../../x.js',
    '/_themes/shop-demo/1.0.0/%2e%2e/x.js',
    'https://evil.example/a.js',
    '//evil.example/a.js',
    'data:text/javascript,alert(1)',
    'javascript:alert(1)',
    'blob:https://x/y',
    '/_themes/shop-demo/1.0.0/dist/ui.css',
  ])('rejects %s without fetch or import', async (url) => {
    const fetcher = fetcherFor(BUNDLE);
    const importer = vi.fn();
    expect(() => assertSafeThemeModuleUrl(url)).toThrow();
    await expect(
      loadExternalEsmBlock({ moduleUrl: url, slug: 's', version: '1.0.0', approved: true, expectedSha256: sha(BUNDLE), fetcher, importer }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    expect(importer).not.toHaveBeenCalled();
  });
});

describe('verifyThemeBundleIntegrity', () => {
  it('passes for a matching hex or SRI digest', async () => {
    await expect(verifyThemeBundleIntegrity(URL_OK, sha(BUNDLE), fetcherFor(BUNDLE))).resolves.toBeUndefined();
    const sri = `sha256-${createHash('sha256').update(BUNDLE).digest('base64')}`;
    await expect(verifyThemeBundleIntegrity(URL_OK, sri, fetcherFor(BUNDLE))).resolves.toBeUndefined();
  });

  it('rejects a one-byte change, a bad status and a non-JS content type', async () => {
    await expect(verifyThemeBundleIntegrity(URL_OK, sha(BUNDLE), fetcherFor(BUNDLE + ' '))).rejects.toThrow(/mismatch/);
    await expect(verifyThemeBundleIntegrity(URL_OK, sha(BUNDLE), fetcherFor(BUNDLE, { status: 404 }))).rejects.toThrow(/status/);
    await expect(verifyThemeBundleIntegrity(URL_OK, sha(BUNDLE), fetcherFor(BUNDLE, { type: 'text/html' }))).rejects.toThrow(/JavaScript/);
  });
});

describe('loadExternalEsmBlock', () => {
  const base = { moduleUrl: URL_OK, slug: 'shop-demo', version: '1.0.0', allowedPuckBlocks: ['Hero'] };

  it('rejects unapproved or digest-less bundles before any fetch or import', async () => {
    const fetcher = fetcherFor(BUNDLE);
    const importer = vi.fn();
    await expect(loadExternalEsmBlock({ ...base, approved: false, expectedSha256: sha(BUNDLE), fetcher, importer })).rejects.toThrow(/approved/);
    await expect(loadExternalEsmBlock({ ...base, approved: true, expectedSha256: '', fetcher, importer })).rejects.toThrow(/digest/);
    expect(fetcher).not.toHaveBeenCalled();
    expect(importer).not.toHaveBeenCalled();
  });

  it('rejects a tampered bundle before import()', async () => {
    const importer = vi.fn();
    await expect(
      loadExternalEsmBlock({ ...base, approved: true, expectedSha256: sha(BUNDLE), fetcher: fetcherFor(BUNDLE.replace('shop', 'shoq')), importer }),
    ).rejects.toThrow(/mismatch/);
    expect(importer).not.toHaveBeenCalled();
  });

  it('rejects blocks outside the allowlist', async () => {
    const importer = vi.fn(async () => ({ default: { name: 'x', components: { Hero: {}, Rogue: {} } } }));
    await expect(
      loadExternalEsmBlock({ ...base, approved: true, expectedSha256: sha(BUNDLE), fetcher: fetcherFor(BUNDLE), importer }),
    ).rejects.toThrow(/undeclared/);
  });

  it('loads a verified bundle once, caches it and initializes the React bridge', async () => {
    const importer = vi.fn(async () => ({ default: integration }));
    const opts = { ...base, approved: true, expectedSha256: sha(BUNDLE), fetcher: fetcherFor(BUNDLE), importer };
    const [a, b] = await Promise.all([loadExternalEsmBlock(opts), loadExternalEsmBlock(opts)]);
    expect(a).toBe(integration);
    expect(b).toBe(integration);
    expect(await loadExternalEsmBlock(opts)).toBe(integration);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(importer).toHaveBeenCalledWith(URL_OK);
    expect((globalThis as { __CMS_REACT_HOST__?: unknown }).__CMS_REACT_HOST__).toBeDefined();
  });

  it('does not cache failures', async () => {
    const importer = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ default: integration });
    const opts = { ...base, approved: true, expectedSha256: sha(BUNDLE), fetcher: fetcherFor(BUNDLE), importer };
    await expect(loadExternalEsmBlock(opts)).rejects.toThrow('boom');
    await expect(loadExternalEsmBlock(opts)).resolves.toBe(integration);
  });
});

describe('EsmBlockLoader', () => {
  it('contains a rejected bundle and still renders children', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      React.createElement(
        EsmBlockLoader,
        {
          activeThemeSlug: 'shop-demo',
          themeVersion: '1.0.0',
          uiEntrypoint: 'https://evil.example/a.js',
          approved: true,
          expectedSha256: sha(BUNDLE),
        },
        React.createElement('span', null, 'page'),
      ),
    );
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(screen.getByText('page')).toBeTruthy();
    expect(screen.getByTestId('puck').getAttribute('data-integrations')).toBe('0');
    spy.mockRestore();
  });
});

describe('normalizeSha256Digest', () => {
  it('normalizes hex and SRI and rejects junk', () => {
    const hex = sha(BUNDLE);
    expect(normalizeSha256Digest(hex.toUpperCase())).toBe(hex);
    expect(normalizeSha256Digest(`sha256-${createHash('sha256').update(BUNDLE).digest('base64')}`)).toBe(hex);
    expect(normalizeSha256Digest('abc')).toBeNull();
    expect(normalizeSha256Digest(42)).toBeNull();
  });
});

describe('resolveApprovedThemeBundle', () => {
  let dir: string;
  const prevDir = process.env.CMS_DATA_DIR;
  const manifest = (blocks: string[]) => ({
    slug: 'shop-demo',
    name: 'Shop Demo',
    version: '1.0.0',
    license: 'MIT',
    author: { name: 'A' },
    engineCompatibility: { cms: '>=1.0.0' },
    entrypoints: { styles: './dist/styles.css', ui: './dist/ui.esm.js' },
    templates: [],
    puckBlocks: blocks,
    settings: {},
  });
  const record = (over: Record<string, unknown> = {}) => ({
    slug: 'shop-demo',
    version: '1.0.0',
    sha256: sha(BUNDLE),
    approved: true,
    allowedCapabilities: ['puckBlocks'],
    allowedPuckBlocks: ['Hero'],
    ...over,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
    fs.mkdirSync(path.join(dir, 'themes', 'shop-demo', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'themes', 'shop-demo', 'dist', 'ui.esm.js'), BUNDLE);
    process.env.CMS_DATA_DIR = dir;
  });
  afterEach(() => {
    if (prevDir === undefined) delete process.env.CMS_DATA_DIR;
    else process.env.CMS_DATA_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const resolve = (approvals: unknown, m: unknown = manifest(['Hero'])) =>
    resolveApprovedThemeBundle({ slug: 'shop-demo', version: '1.0.0', approvals, manifest: m });

  it('returns a descriptor for an approved, matching bundle', () => {
    const d = resolve([record()]);
    expect(d?.approved).toBe(true);
    expect(d?.moduleUrl).toMatch(/\/shop-demo\/1\.0\.0\/dist\/ui\.esm\.js$/);
    expect(d?.allowedPuckBlocks).toEqual(['Hero']);
    expect(d?.expectedSha256).toBe(sha(BUNDLE));
  });

  it('fails closed on unapproved, missing, wrong-digest, wrong-version and capability gaps', () => {
    expect(resolve([record({ approved: false })])).toBeNull();
    expect(resolve([])).toBeNull();
    expect(resolve(undefined)).toBeNull();
    expect(resolve([record({ sha256: 'nothex' })])).toBeNull();
    expect(resolve([record({ sha256: sha('other') })])).toBeNull();
    expect(resolve([record({ version: '2.0.0' })])).toBeNull();
    expect(resolve([record({ allowedCapabilities: [] })])).toBeNull();
    expect(resolve([record({ allowedPuckBlocks: ['Other'] })])).toBeNull();
    expect(resolve([record()], { ...manifest(['Hero']), license: 'GPL-3.0' })).toBeNull();
  });

  it('detects on-disk tampering', () => {
    fs.writeFileSync(path.join(dir, 'themes', 'shop-demo', 'dist', 'ui.esm.js'), BUNDLE + '//');
    expect(resolve([record()])).toBeNull();
  });
});

describe('ThemeTokens approvedThemeBundles lock', () => {
  const run = (data: Record<string, unknown>, role: string | null) =>
    (validateThemeTokensBeforeValidate as unknown as (a: unknown) => unknown)({
      data,
      originalDoc: { approvedThemeBundles: [] },
      req: { user: role ? { roles: [role], role } : undefined },
    });

  it('rejects an editor changing the ledger with 403', () => {
    expect(() => run({ approvedThemeBundles: [{ slug: 'a' }] }, 'editor')).toThrow(/superadmin/);
  });

  it('allows a superadmin and unchanged ledgers', () => {
    expect(() => run({ approvedThemeBundles: [{ slug: 'a' }] }, 'superadmin')).not.toThrow();
    expect(() => run({ approvedThemeBundles: [] }, 'editor')).not.toThrow();
  });
});
