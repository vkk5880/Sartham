/**
 * Per-plane CSP E2E (Task 2C.7.4, Requirement 8.4).
 *
 * Authored only. Runs at the checkpoint against `next build` + `next start`:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/runtime_csp_headers.spec.ts
 * Set CSP_E2E_BASE_URL to use an already running production server (never port 3000). Without it the spec starts
 * its own seeded standalone server on a port in 3170..3174.
 * Set CSP_E2E_PREVIEW_TOKEN to a valid editor `payload-token` to cover `/__preview`.
 */
import { expect, test, type Page } from '@playwright/test';
import { startStandaloneServer, type StandaloneServer } from './helpers/standaloneServer';

const EXTERNAL_BASE = process.env.CSP_E2E_BASE_URL;
let BASE = EXTERNAL_BASE ?? '';
let ownServer: StandaloneServer | null = null;
test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  if (EXTERNAL_BASE) return;
  test.setTimeout(240_000);
  ownServer = await startStandaloneServer({
    portMin: 3170,
    portMax: 3174,
    payloadSecret: 'e2e-csp-secret-0123456789abcdef0123456',
    dataDirPrefix: 'cms-csp-e2e-',
  });
  BASE = ownServer.baseURL;
});

test.afterAll(async () => {
  await ownServer?.stop();
});
const PREVIEW_TOKEN = process.env.CSP_E2E_PREVIEW_TOKEN ?? '';

async function watch(page: Page) {
  const violations: string[] = [];
  const errors: string[] = [];
  await page.exposeFunction('__reportCsp', (v: string) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportCsp: (v: string) => void }).__reportCsp(
        `${e.violatedDirective}:${e.blockedURI}`,
      );
    });
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return { violations, errors };
}

test.describe('per-plane CSP', () => {
  test('public / has a hash-only CSP with no cookies', async ({ request }) => {
    const res = await request.get(`${BASE}/`);
    const csp = res.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("script-src 'self' 'sha256-");
    expect(csp).not.toContain('nonce-');
    expect(csp).not.toContain("'unsafe-eval'");
    expect(res.headers()['set-cookie']).toBeUndefined();
  });

  test('public / runs without CSP violations and blocks injected scripts', async ({ page }) => {
    const { violations, errors } = await watch(page);
    await page.goto(`${BASE}/`);
    await page.waitForLoadState('networkidle');
    expect(violations).toEqual([]);
    expect(errors.filter((e) => !/Failed to load resource/i.test(e))).toEqual([]);
    expect(await page.evaluate(() => Boolean(document.querySelector('script[type="importmap"]')))).toBe(true);

    await page.evaluate(() => {
      const inline = document.createElement('script');
      inline.textContent = 'window.__injected = true;';
      document.head.appendChild(inline);
      const ext = document.createElement('script');
      ext.src = 'https://evil.example/evil.js';
      document.head.appendChild(ext);
    });
    await page.waitForTimeout(500);
    expect(violations.length).toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(() => (window as unknown as { __injected?: boolean }).__injected)).toBeUndefined();
  });

  test('/admin has the admin plane CSP with a nonce', async ({ request }) => {
    const res = await request.get(`${BASE}/admin`, { maxRedirects: 0 });
    const csp = res.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toMatch(/'nonce-[^']+'/);
    expect(csp).not.toContain("'unsafe-eval'");
  });

  test('/setup uses the preview plane and is not cacheable', async ({ request }) => {
    const res = await request.get(`${BASE}/setup`, { maxRedirects: 0 });
    expect(res.headers()['content-security-policy'] ?? '').toContain("frame-ancestors 'self'");
    expect(res.headers()['cache-control']).toContain('no-store');
  });

  test('authenticated preview rewrite uses the preview plane', async ({ request }) => {
    test.skip(!PREVIEW_TOKEN, 'CSP_E2E_PREVIEW_TOKEN not set');
    const res = await request.get(`${BASE}/`, {
      headers: { cookie: `payload-token=${PREVIEW_TOKEN}; __prerender_bypass=1` },
    });
    const csp = res.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toMatch(/'nonce-[^']+'/);
  });
});
