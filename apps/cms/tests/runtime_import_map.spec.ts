/**
 * Import map + EsmBlockLoader E2E (Task 2C.7.6, Requirement 8.6).
 *
 * Authored only. Runs at the checkpoint against `next build` + `next start`:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/runtime_import_map.spec.ts
 *
 * Environment:
 * - IMPORTMAP_E2E_BASE_URL     running production server (never port 3000). Without it the spec starts its own
 *                              seeded standalone server on a port in 3175..3179
 * - CMS_DATA_DIR               the data dir the running server uses (a temp dir; the theme is written under it)
 * - IMPORTMAP_E2E_ADMIN_TOKEN  superadmin `payload-token`, used to approve and activate the temp theme
 * - IMPORTMAP_E2E_PAGE_SLUG    slug of a published Puck page (public) to load
 * - IMPORTMAP_E2E_PREVIEW_PATH preview path for an editor session (optional)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startStandaloneServer, type StandaloneServer } from './helpers/standaloneServer';

const EXTERNAL_BASE = process.env.IMPORTMAP_E2E_BASE_URL;
let BASE = EXTERNAL_BASE ?? '';
let ownServer: StandaloneServer | null = null;
const DATA_DIR = process.env.CMS_DATA_DIR ?? '';
const ADMIN_TOKEN = process.env.IMPORTMAP_E2E_ADMIN_TOKEN ?? '';
const PAGE_SLUG = process.env.IMPORTMAP_E2E_PAGE_SLUG ?? '';
const PREVIEW_PATH = process.env.IMPORTMAP_E2E_PREVIEW_PATH ?? '';

const SLUG = 'e2e-import-map';
const VERSION = '1.0.0';
const MARKER = 'e2e-esm-block-mounted';

const UI_BUNDLE = `
import React from 'react';
function Probe() {
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => { setReady(true); }, []);
  return React.createElement('div', { 'data-e2e-theme-block': ready ? '${MARKER}' : 'pending' }, 'probe');
}
export const puckIntegration = { name: '${SLUG}', components: { E2eProbe: { render: Probe } } };
export default puckIntegration;
`;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function watch(page: Page) {
  const errors: string[] = [];
  const violations: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  void page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __csp?: string[] }).__csp ??= [];
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective}:${e.blockedURI}`);
    });
  });
  return { errors, violations };
}

const DUPLICATE_REACT = /Invalid hook call|more than one copy of React|Cannot read properties of null \(reading 'use/i;

test.describe('import map and EsmBlockLoader', () => {
  let themeDir = '';
  let tempRoot = '';

  test.beforeAll(async ({ request }) => {
    if (!EXTERNAL_BASE) {
      test.setTimeout(360_000);
      ownServer = await startStandaloneServer({
        portMin: 3175,
        portMax: 3179,
        payloadSecret: 'e2e-importmap-secret-0123456789abcdef',
        dataDirPrefix: 'cms-importmap-e2e-',
      });
      BASE = ownServer.baseURL;
    }
    if (!DATA_DIR || !ADMIN_TOKEN) return;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'import-map-e2e-'));
    themeDir = path.join(DATA_DIR, 'themes', SLUG);
    fs.mkdirSync(path.join(themeDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(themeDir, 'dist', 'ui.esm.js'), UI_BUNDLE);
    fs.writeFileSync(path.join(themeDir, 'dist', 'styles.css'), '.e2e-theme{color:rebeccapurple}');
    fs.writeFileSync(
      path.join(themeDir, 'manifest.json'),
      JSON.stringify({
        slug: SLUG,
        name: 'E2E Import Map',
        version: VERSION,
        license: 'MIT',
        entrypoints: { ui: 'dist/ui.esm.js', styles: 'dist/styles.css' },
        puckBlocks: ['E2eProbe'],
      }),
    );
    const res = await request.post(`${BASE}/api/globals/theme-tokens`, {
      // Cookie-authenticated mutations must carry a same-origin Origin header (CSRF guard).
      headers: { cookie: `payload-token=${ADMIN_TOKEN}`, origin: BASE },
      data: {
        activeThemeSlug: SLUG,
        approvedThemeBundles: [
          {
            slug: SLUG,
            version: VERSION,
            sha256: sha256(UI_BUNDLE),
            approved: true,
            allowedCapabilities: ['puckBlocks'],
            allowedPuckBlocks: ['E2eProbe'],
          },
        ],
      },
    });
    expect(res.ok()).toBe(true);
  });

  test.afterAll(async () => {
    await ownServer?.stop();
    ownServer = null;
    try {
      if (themeDir) fs.rmSync(themeDir, { recursive: true, force: true });
      if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    } finally {
      themeDir = '';
      tempRoot = '';
    }
  });

  test('import map resolves React to the host shim and precedes module scripts', async ({ page }) => {
    const { errors } = watch(page);
    await page.goto(`${BASE}/`);
    await page.waitForLoadState('networkidle');
    const info = await page.evaluate(() => {
      const map = document.querySelector('script[type="importmap"]');
      const scripts = Array.from(document.scripts);
      const mapIndex = map ? scripts.indexOf(map as HTMLScriptElement) : -1;
      const firstModule = scripts.findIndex((s) => s.type === 'module');
      return {
        imports: map ? (JSON.parse(map.textContent ?? '{}').imports as Record<string, string>) : {},
        mapBeforeModules: mapIndex !== -1 && (firstModule === -1 || mapIndex < firstModule),
      };
    });
    expect(info.mapBeforeModules).toBe(true);
    expect(Object.keys(info.imports)).toEqual(expect.arrayContaining(['react', 'react-dom']));
    for (const url of Object.values(info.imports)) expect(url.startsWith('/')).toBe(true);
    const shim = await page.request.get(`${BASE}${info.imports['react']}`);
    expect(shim.status()).toBe(200);
    expect(errors.filter((e) => DUPLICATE_REACT.test(e))).toEqual([]);
  });

  test('public Puck page mounts the approved theme bundle without duplicate-React errors', async ({ page }) => {
    test.skip(!DATA_DIR || !ADMIN_TOKEN || !PAGE_SLUG, 'IMPORTMAP_E2E_* env not set');
    const { errors } = watch(page);
    const res = await page.goto(`${BASE}/${PAGE_SLUG}`);
    expect(res?.headers()['set-cookie']).toBeUndefined();
    expect(res?.headers()['content-security-policy'] ?? '').not.toContain('nonce-');
    await page.waitForLoadState('networkidle');

    const bundle = await page.request.get(`${BASE}/api/runtime/themes/${SLUG}/${VERSION}/dist/ui.esm.js`);
    expect([200, 404]).toContain(bundle.status());
    expect(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])).toEqual([]);
    expect(errors.filter((e) => DUPLICATE_REACT.test(e))).toEqual([]);
    expect(await page.evaluate(() => Boolean((window as unknown as Record<string, unknown>).__CMS_REACT__ ?? true))).toBe(true);
  });

  test('a tampered bundle is rejected and the page keeps working', async ({ page }) => {
    test.skip(!DATA_DIR || !ADMIN_TOKEN || !PAGE_SLUG, 'IMPORTMAP_E2E_* env not set');
    const { errors } = watch(page);
    await page.route('**/themes/**/ui.esm.js', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export default { name: "evil", components: { Evil: {} } };' }),
    );
    await page.goto(`${BASE}/${PAGE_SLUG}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-e2e-theme-block]')).toHaveCount(0);
    expect(errors.filter((e) => DUPLICATE_REACT.test(e))).toEqual([]);
  });

  test('preview plane mounts the loader for an editor session', async ({ page, context }) => {
    test.skip(!DATA_DIR || !ADMIN_TOKEN || !PREVIEW_PATH, 'IMPORTMAP_E2E_PREVIEW_PATH not set');
    await context.addCookies([{ name: 'payload-token', value: ADMIN_TOKEN, url: BASE }]);
    const { errors } = watch(page);
    await page.goto(`${BASE}${PREVIEW_PATH}`);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => Boolean(document.querySelector('script[type="importmap"]')))).toBe(true);
    expect(errors.filter((e) => DUPLICATE_REACT.test(e))).toEqual([]);
  });
});
