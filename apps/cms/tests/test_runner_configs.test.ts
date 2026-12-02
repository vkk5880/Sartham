import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadPlaywright(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const key of ['CI', 'PLAYWRIGHT_BASE_URL', 'PLAYWRIGHT_SKIP_WEBSERVER']) {
    if (env[key] === undefined) vi.stubEnv(key, '');
    else vi.stubEnv(key, env[key]!);
  }
  // stubEnv('') is falsy for every check the config makes
  return (await import('../playwright.config')).default as any;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('postcss.config.mjs', () => {
  it('registers @tailwindcss/postcss', async () => {
    const mod = await import(path.join(root, 'postcss.config.mjs'));
    expect(Object.keys(mod.default.plugins)).toEqual(['@tailwindcss/postcss']);
  });
});

describe('vitest.config.ts', () => {
  it('has the required runner settings', async () => {
    const cfg = (await import('../vitest.config')).default as any;
    expect(cfg.esbuild.jsx).toBe('automatic');
    expect(cfg.test.environment).toBe('node');
    expect(cfg.test.testTimeout).toBe(15000);
    expect(cfg.test.minWorkers).toBe(1);
    expect(cfg.test.maxWorkers).toBe(6);
    expect(cfg.test.exclude).toEqual(
      expect.arrayContaining(['**/*.spec.ts', '**/node_modules/**', '**/.next/**']),
    );
    expect(cfg.resolve.alias['@']).toBe(path.resolve(root, './src'));
    expect(Object.keys(cfg.resolve.alias)).toContain('@delmaredigital/payload-puck/client');
  });

  it('keeps jsx preserve in tsconfig.base.json', () => {
    const base = JSON.parse(fs.readFileSync(path.resolve(root, '../../tsconfig.base.json'), 'utf8'));
    expect(base.compilerOptions.jsx).toBe('preserve');
  });
});

describe('playwright.config.ts', () => {
  it('has the runner defaults', async () => {
    const cfg = await loadPlaywright({});
    expect(cfg.testDir).toBe('./tests');
    expect(cfg.testMatch).toBe('**/*.spec.ts');
    expect(cfg.fullyParallel).toBe(true);
    expect(cfg.use.trace).toBe('on-first-retry');
    expect(cfg.projects).toHaveLength(1);
    expect(cfg.projects[0].name).toBe('chromium');
    expect(cfg.projects[0].use.defaultBrowserType).toBe('chromium');
    expect(cfg.forbidOnly).toBe(false);
    expect(cfg.retries).toBe(0);
    expect(cfg.use.baseURL).toBe('http://127.0.0.1:3000');
  });

  it('drives forbidOnly and retries from CI', async () => {
    const cfg = await loadPlaywright({ CI: '1' });
    expect(cfg.forbidOnly).toBe(true);
    expect(cfg.retries).toBeGreaterThan(0);
  });

  it('uses PLAYWRIGHT_BASE_URL when set', async () => {
    const cfg = await loadPlaywright({ PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:4555' });
    expect(cfg.use.baseURL).toBe('http://127.0.0.1:4555');
  });

  it('omits webServer only when PLAYWRIGHT_SKIP_WEBSERVER is set', async () => {
    expect((await loadPlaywright({ PLAYWRIGHT_SKIP_WEBSERVER: '1' })).webServer).toBeUndefined();
    expect((await loadPlaywright({})).webServer).toBeDefined();
  });
});
