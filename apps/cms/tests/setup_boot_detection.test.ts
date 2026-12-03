// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, render } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Stand-ins for the home page's Payload and SEO dependencies live in this test only.
const state = vi.hoisted(() => ({
  usersCount: 0 as number | Error,
  countCalls: 0,
  noStore: vi.fn(),
}));

vi.mock('next/cache', () => ({ unstable_noStore: state.noStore }));
vi.mock('@/payload.config', () => ({ default: {} }));
vi.mock('@/features/seo/onRequest', () => ({
  resolveDynamicMetadata: async (input: Record<string, unknown>) => ({ title: String(input.siteName) }),
}));
vi.mock('payload', () => ({
  getPayload: async () => ({
    count: async () => {
      state.countCalls += 1;
      if (state.usersCount instanceof Error) throw state.usersCount;
      return { totalDocs: state.usersCount };
    },
    findGlobal: async () => ({ siteName: 'Seeded Gazette', siteUrl: 'https://example.com' }),
    find: async () => ({ docs: [] }),
  }),
}));

import { shouldBlockPathForMode } from '@/lib/cms-mode';
import { getInstalledLockPath, writeInstalledLockfileAtomic } from '@/lib/setup/lockfile';
import { proxy } from '@/proxy';

const metadata = {
  version: 1 as const,
  installedAt: '2026-01-01T00:00:00.000Z',
  archetype: 'editorial-newsroom' as const,
  siteName: 'Acme',
};

let dataDir: string;
const saved = {
  CMS_DATA_DIR: process.env.CMS_DATA_DIR,
  CMS_MODE: process.env.CMS_MODE,
  NEXT_PHASE: process.env.NEXT_PHASE,
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-boot-'));
  process.env.CMS_DATA_DIR = dataDir;
  delete process.env.CMS_MODE;
  delete process.env.NEXT_PHASE;
  state.usersCount = 0;
  state.countCalls = 0;
  state.noStore.mockClear();
});

afterEach(() => {
  cleanup();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function req(pathname: string, init: { method?: string; body?: string } = {}) {
  return new NextRequest(new URL(pathname, 'http://localhost:3000'), init);
}

describe('CMS_MODE /setup exemption', () => {
  it('never blocks /setup in any mode, but blocks lookalikes', () => {
    for (const mode of ['visual', 'studio', 'headless'] as const) {
      expect(shouldBlockPathForMode('/setup', mode)).toBe(false);
      expect(shouldBlockPathForMode('/setup/', mode)).toBe(false);
      expect(shouldBlockPathForMode('/setup/step', mode)).toBe(false);
    }
    expect(shouldBlockPathForMode('/setup-evil', 'headless')).toBe(true);
    expect(shouldBlockPathForMode('/setup-evil', 'studio')).toBe(true);
    expect(shouldBlockPathForMode('/%73etup', 'headless')).toBe(true);
    expect(shouldBlockPathForMode('/', 'headless')).toBe(true);
    expect(shouldBlockPathForMode('/', 'studio')).toBe(true);
  });
});

describe('proxy while uninstalled', () => {
  it('redirects GET and HEAD /admin/create-first-user to /setup', () => {
    for (const method of ['GET', 'HEAD']) {
      const res = proxy(req('/admin/create-first-user', { method }));
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get('location') ?? '').pathname).toBe('/setup');
    }
  });

  it('blocks the native first-user entry points with 403', () => {
    expect(proxy(req('/admin/create-first-user', { method: 'POST' })).status).toBe(403);
    expect(proxy(req('/api/users/first-register', { method: 'POST', body: '{}' })).status).toBe(403);
    expect(
      proxy(req('/api/graphql', { method: 'POST', body: JSON.stringify({ query: 'mutation { x }' }) })).status,
    ).toBe(403);
    expect(proxy(req(`/api/graphql?query=${encodeURIComponent('mutation { x }')}`)).status).toBe(403);
  });

  it('serves /setup no-store under the preview CSP plane with a nonce', () => {
    const res = proxy(req('/setup'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src[^;]*'nonce-/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it('returns 503 private no-store when .installed is corrupt on /setup', () => {
    fs.writeFileSync(getInstalledLockPath(), '{broken');
    const res = proxy(req('/setup'));
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('fails closed on first-user routes when .installed is corrupt', () => {
    fs.writeFileSync(getInstalledLockPath(), '{broken');
    expect(proxy(req('/admin/create-first-user')).status).toBe(503);
  });

  it('marks GET / as always_bypass and no-store', () => {
    const res = proxy(req('/'));
    expect(res.headers.get('x-render-mode')).toBe('always_bypass');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps / blocked in headless mode', () => {
    process.env.CMS_MODE = 'headless';
    expect(proxy(req('/')).status).toBe(404);
    expect(proxy(req('/setup')).status).toBe(200);
  });
});

describe('proxy once installed', () => {
  beforeEach(async () => {
    await writeInstalledLockfileAtomic(metadata);
  });

  it('stops redirecting and blocking first-user routes', () => {
    expect(proxy(req('/admin/create-first-user')).status).not.toBe(307);
    expect(proxy(req('/api/users/first-register', { method: 'POST', body: '{}' })).status).not.toBe(403);
  });

  it('does not add the uninstalled headers to /', () => {
    const res = proxy(req('/'));
    expect(res.headers.get('x-render-mode')).toBeNull();
  });
});

describe('(frontend)/page.tsx first-boot banner', () => {
  async function renderHome() {
    const { default: HomePage } = await import('@/app/(frontend)/page');
    return render(await HomePage());
  }

  it('shows the banner and calls noStore when uninstalled with zero users', async () => {
    const { container } = await renderHome();
    const banner = container.querySelector('[data-testid="first-boot-onboarding-prompt"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('region');
    expect(banner?.getAttribute('aria-label')).toBe('First-boot setup');
    expect(banner?.getAttribute('data-render-mode')).toBe('always_bypass');
    expect(banner?.querySelector('a[href="/setup"]')).not.toBeNull();
    expect(state.noStore).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Seeded Gazette');
  });

  it('hides the banner when the user count query rejects', async () => {
    state.usersCount = new Error('db down');
    const { container } = await renderHome();
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull();
    expect(state.noStore).toHaveBeenCalledTimes(1);
  });

  it('hides the banner when .installed exists', async () => {
    await writeInstalledLockfileAtomic(metadata);
    const { container } = await renderHome();
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull();
    expect(state.countCalls).toBe(0);
  });

  it('hides the banner when users exist', async () => {
    state.usersCount = 1;
    const { container } = await renderHome();
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull();
    expect(state.noStore).not.toHaveBeenCalled();
  });

  it('hides the banner when .installed is corrupt', async () => {
    fs.writeFileSync(getInstalledLockPath(), '{broken');
    const { container } = await renderHome();
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull();
    // Unavailable state must never be cached.
    expect(state.noStore).toHaveBeenCalledTimes(1);
  });

  it('renders per request instead of being prerendered at build time', async () => {
    const mod = await import('@/app/(frontend)/page');
    expect(mod.dynamic).toBe('force-dynamic');
  });

  it('skips the DB probe during the production build', async () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    const { container } = await renderHome();
    expect(state.countCalls).toBe(0);
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull();
  });

  it('stays cache-pure in source', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/app/(frontend)/page.tsx'), 'utf8');
    expect(src).not.toMatch(/\bcookies\s*\(/);
    expect(src).not.toMatch(/\bheaders\s*\(/);
    expect(src).not.toMatch(/\bdraftMode\s*\(/);
    expect(src).toContain('draft: false');
    const mode = fs.readFileSync(path.resolve(__dirname, '../src/lib/cms-mode.ts'), 'utf8');
    expect(mode).not.toMatch(/\bcookies\s*\(|\bheaders\s*\(|\bdraftMode\s*\(/);
  });
});
