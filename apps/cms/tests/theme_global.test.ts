/**
 * Task 2C.1.5 (slow, CI): the `theme-tokens` global on a real in-process Payload with a migrated temp SQLite DB.
 * Needs the generated `theme_tokens_global` migration pair from the main session.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler';
import { resetDefaultNonceStore, verifyInternalHmac } from '@/lib/lifecycle/hmac';

const ENV_KEYS = [
  'CMS_DATA_DIR',
  'DB_DRIVER',
  'PAYLOAD_SECRET',
  'WORKER_INDEX',
  'WORKER_TOTAL',
  'NODE_ENV',
  'GATEWAY_INTERNAL_URL',
  'INTERNAL_HMAC_SECRET',
] as const;
const env = process.env as Record<string, string | undefined>;
const saved: Record<string, string | undefined> = {};
const GATEWAY = 'http://gateway.test:8080';
const HMAC_SECRET = 'theme-global-test-secret-0123456789abcdef';

let dir = '';
let payload: any;

// Test-local stand-in for a curated preset (the presets module is owned by task 1.4).
const colors = (seed: string) => ({
  background: `oklch(0.99 0.00 ${seed})`,
  foreground: 'oklch(0.20 0.01 250)',
  card: 'oklch(1 0 0)',
  cardForeground: 'oklch(0.20 0.01 250)',
  popover: 'oklch(1 0 0)',
  popoverForeground: 'oklch(0.20 0.01 250)',
  primary: 'oklch(0.55 0.20 265)',
  primaryForeground: 'oklch(0.98 0 0)',
  secondary: 'oklch(0.95 0.01 250)',
  secondaryForeground: 'oklch(0.25 0.01 250)',
  muted: 'oklch(0.96 0.01 250)',
  mutedForeground: 'oklch(0.50 0.02 250)',
  accent: 'oklch(0.94 0.02 250)',
  accentForeground: 'oklch(0.25 0.01 250)',
  destructive: 'oklch(0.58 0.22 27)',
  destructiveForeground: 'oklch(0.98 0 0)',
  border: 'oklch(0.90 0.01 250)',
  input: 'oklch(0.90 0.01 250)',
  ring: 'oklch(0.55 0.20 265)',
});

const tokenData = {
  activeThemeSlug: 'editorial-newsroom',
  presetId: 'minimal-saas',
  lightTokens: colors('250'),
  darkTokens: { ...colors('260'), background: 'oklch(0.15 0.01 250)', foreground: 'oklch(0.97 0 0)' },
  radius: 0.75,
  typography: { headingFont: 'Inter', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  layoutSettings: {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'grid',
    postLayout: 'post-classic',
    layoutWidth: 'wide',
    showReadingProgress: true,
  },
  customSettings: { tickerSpeed: 40 },
} as const;

const manifestCustomSettings = {
  tickerSpeed: { type: 'range', label: 'Ticker speed', min: 0, max: 100, unit: 'px', default: 10, cssVar: '--ticker-speed' },
} as const;

function toPayloadShape(doc: any) {
  return {
    activeThemeSlug: doc.activeThemeSlug,
    presetId: doc.presetId,
    lightTokens: doc.lightTokens,
    darkTokens: doc.darkTokens,
    radius: doc.radius,
    typography: doc.typography,
    layoutSettings: doc.layoutSettings,
    customSettings: doc.customSettings,
  };
}

function pick<T extends Record<string, unknown>>(obj: T, keys: readonly string[]) {
  return Object.fromEntries(keys.map((k) => [k, obj[k]]));
}

function normalise(doc: any) {
  const p = toPayloadShape(doc);
  return {
    ...p,
    lightTokens: pick(p.lightTokens, Object.keys(tokenData.lightTokens)),
    darkTokens: pick(p.darkTokens, Object.keys(tokenData.darkTokens)),
    typography: pick(p.typography, Object.keys(tokenData.typography)),
    layoutSettings: pick(p.layoutSettings, Object.keys(tokenData.layoutSettings)),
  };
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = env[key];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-theme-global-')));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'a'.repeat(40) });
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  delete env.GATEWAY_INTERNAL_URL;
  delete env.INTERNAL_HMAC_SECRET;
  const { runMigrations } = await import('@/db/migrations');
  await runMigrations();
  env.NODE_ENV = 'production';
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  payload = await getPayload({ config });
}, 120_000);

beforeEach(() => {
  resetDefaultNonceStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete env.GATEWAY_INTERNAL_URL;
  delete env.INTERNAL_HMAC_SECRET;
});

afterAll(async () => {
  try {
    await payload?.db?.destroy?.();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('theme-tokens global registration', () => {
  it('is registered on the payload config', () => {
    expect(payload.config.globals.map((g: { slug: string }) => g.slug)).toContain('theme-tokens');
  });

  it('persists tokens and customSettings and the compiler reflects them', async () => {
    await payload.updateGlobal({ slug: 'theme-tokens', data: tokenData, overrideAccess: true });
    const read = await payload.findGlobal({ slug: 'theme-tokens', overrideAccess: true });
    expect(read.customSettings).toEqual({ tickerSpeed: 40 });
    expect(read.radius).toBe(0.75);
    expect(read.presetId).toBe('minimal-saas');

    const css = compileThemeTokensCss(normalise(read) as never, manifestCustomSettings as never);
    expect(css).toContain('--primary:oklch(0.55 0.20 265);');
    expect(css).toContain('--radius:0.75rem;');
    expect(css).toContain('--ticker-speed:40px;');
  });

  it('rejects an unauthenticated update', async () => {
    await expect(
      payload.updateGlobal({ slug: 'theme-tokens', data: tokenData, overrideAccess: false }),
    ).rejects.toThrow();
  });
});

describe('afterChange version_bump purge', () => {
  it('sends one v1 HMAC-signed cache_purge POST when the gateway is configured', async () => {
    env.GATEWAY_INTERNAL_URL = GATEWAY;
    env.INTERNAL_HMAC_SECRET = HMAC_SECRET;
    const realFetch = globalThis.fetch;
    const gatewayCalls: Array<[string, RequestInit]> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(GATEWAY)) {
        gatewayCalls.push([url, init ?? {}]);
        return new Response('{}', { status: 200 });
      }
      return realFetch(input, init);
    });

    await payload.updateGlobal({
      slug: 'theme-tokens',
      data: { ...tokenData, radius: 0.5 },
      overrideAccess: true,
    });
    await vi.waitFor(() => expect(gatewayCalls.length).toBeGreaterThanOrEqual(1), { timeout: 5000 });

    const [url, init] = gatewayCalls[0]!;
    expect(url).toBe(`${GATEWAY}/internal/purge`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.mode).toBe('version_bump');
    expect(typeof body.reason).toBe('string');

    const h = new Headers(init.headers);
    expect(h.get('x-internal-version')).toBe('v1');
    expect(h.get('x-internal-purpose')).toBe('cache_purge');
    expect(h.get('x-internal-hmac')).toMatch(/^[0-9a-f]{64}$/);
    expect(h.get('x-internal-timestamp')).toMatch(/^\d+$/);
    expect(h.get('x-internal-nonce')).toBeTruthy();
    const verified = await verifyInternalHmac({
      expectedPurpose: 'cache_purge',
      receivedPurpose: h.get('x-internal-purpose'),
      version: h.get('x-internal-version'),
      method: 'POST',
      pathAndQuery: '/internal/purge',
      rawBody: init.body as string,
      signature: h.get('x-internal-hmac'),
      timestamp: h.get('x-internal-timestamp'),
      nonce: h.get('x-internal-nonce'),
    });
    expect(verified.valid).toBe(true);
  });

  it('returns cleanly without calling the gateway when it is unconfigured', async () => {
    delete env.GATEWAY_INTERNAL_URL;
    delete env.INTERNAL_HMAC_SECRET;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(
      payload.updateGlobal({ slug: 'theme-tokens', data: { ...tokenData, radius: 0.25 }, overrideAccess: true }),
    ).resolves.toBeDefined();
    const gatewayCalls = fetchSpy.mock.calls.filter(([input]) => String(input).includes('/internal/purge'));
    expect(gatewayCalls).toHaveLength(0);
    const read = await payload.findGlobal({ slug: 'theme-tokens', overrideAccess: true });
    expect(read.radius).toBe(0.25);
  });
});
