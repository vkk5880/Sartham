/**
 * AdminFrontendDock E2E (Task 2B.5.3, Requirements 44.1, 45.1, 6.5).
 *
 * Authored only. Run later with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/frontend_admin_dock.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own CMS_MODE=visual server on a port in 3240..3249.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-dock-secret-0123456789abcdef0123';
const PASSWORD = 'DockE2e-Passw0rd!';
const EDITOR_EMAIL = 'dock-editor@example.test';
const MEMBER_EMAIL = 'dock-member@example.test';
const PORT_MIN = 3240;
const PORT_MAX = 3249;
const READY_TIMEOUT_MS = 120_000;

let child: ChildProcess | null = null;
let dataDir = '';
let baseURL = '';
let pageId: number | string = '';
const log: string[] = [];

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort(): Promise<number> {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) if (await isFree(p)) return p;
  throw new Error(`No free port in ${PORT_MIN}..${PORT_MAX}`);
}

async function seed(): Promise<void> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV', 'CMS_MODE'] as const;
  const env = process.env as Record<string, string | undefined>;
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET });
  try {
    const { runMigrations } = await import('../src/db/migrations');
    await runMigrations({ driver: 'sqlite' });
    await markInstalled();
    env.NODE_ENV = 'production';
    const { getPayload } = await import('payload');
    const { default: config } = await import('../src/payload.config');
    const payload = await getPayload({ config });
    try {
      await payload.create({ collection: 'users', data: { email: EDITOR_EMAIL, password: PASSWORD, roles: ['editor'] }, overrideAccess: true });
      await payload.create({ collection: 'users', data: { email: MEMBER_EMAIL, password: PASSWORD, roles: ['member'] }, overrideAccess: true });
      const created = await payload.create({
        collection: 'pages',
        data: { title: 'Home', slug: 'home', _status: 'published' } as never,
        overrideAccess: true,
      });
      pageId = created.id;
    } finally {
      await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
    }
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
  }
}

async function waitReady(): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`Server exited early:\n${log.join('').slice(-2000)}`);
    try {
      const res = await fetch(`${baseURL}/api/health`, { redirect: 'manual' });
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Server not ready:\n${log.join('').slice(-2000)}`);
}

test.beforeAll(async () => {
  test.setTimeout(READY_TIMEOUT_MS + 60_000);
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`);
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-dock-e2e-')));
  await seed();
  const port = await pickPort();
  baseURL = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      NEXT_PUBLIC_SERVER_URL: `http://127.0.0.1:${port}`,
      HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies (NextURL normalizes it to localhost)
      CMS_MODE: 'visual',
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => log.push(String(d)));
  child.stderr?.on('data', (d) => log.push(String(d)));
  await waitReady();
});

test.afterAll(async () => {
  if (child && child.exitCode === null) {
    const c = child;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => c.kill('SIGKILL'), 5_000);
      c.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      c.kill('SIGTERM');
    });
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function login(request: APIRequestContext, email: string): Promise<void> {
  const res = await request.post(`${baseURL}/api/users/login`, {
    data: { email, password: PASSWORD },
    headers: { Origin: baseURL },
  });
  expect(res.ok()).toBeTruthy();
}

async function enableDraft(request: APIRequestContext): Promise<void> {
  const res = await request.post(`${baseURL}/api/draft`, {
    data: { action: 'enable' },
    headers: { Origin: baseURL },
  });
  expect(res.ok()).toBeTruthy();
}

const DOCK = '[data-admin-frontend-dock="true"]';

function luminance([r, g, b]: number[]): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function parseRgb(value: string): number[] {
  return (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
}

async function openAsEditor(page: Page, url = '/'): Promise<void> {
  await login(page.request, EDITOR_EMAIL);
  await enableDraft(page.request);
  await page.goto(`${baseURL}${url}`);
}

test('anonymous / has no dock, no Set-Cookie and no private/no-store cache directive', async ({ request }) => {
  const res = await request.get(`${baseURL}/`, { maxRedirects: 0 });
  const body = await res.text();
  expect(body).not.toContain('data-admin-frontend-dock');
  expect(res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie')).toHaveLength(0);
  const cc = (res.headers()['cache-control'] ?? '').toLowerCase();
  expect(cc).not.toContain('private');
  expect(cc).not.toContain('no-store');
});

test('editor in draft preview sees the dock with exact links and readable contrast', async ({ page }) => {
  await openAsEditor(page);
  const dock = page.locator(DOCK);
  await expect(dock).toBeVisible();
  await expect(dock.getByText('Draft Preview')).toBeVisible();

  const hrefOf = (name: string) => dock.getByRole('link', { name, exact: true }).getAttribute('href');
  expect(await hrefOf('Edit in Admin')).toBe(`/admin/collections/pages/${pageId}`);
  expect(await hrefOf('Edit in Puck')).toBe(`/admin/puck-editor/pages/${pageId}`);
  expect(await hrefOf('Customize')).toBe('/admin/custom/theme-customizer');
  expect(await hrefOf('Dashboard')).toBe('/admin');

  const box = await dock.boundingBox();
  const viewport = page.viewportSize();
  expect(box && viewport).toBeTruthy();
  expect(Math.abs(box!.x + box!.width / 2 - viewport!.width / 2)).toBeLessThan(4);
  expect(box!.y + box!.height).toBeGreaterThan(viewport!.height / 2);

  // Tailwind v4 emits `oklch()` colors, so each computed color is painted on a canvas and read back as sRGB.
  const colors = await dock.getByRole('link', { name: 'Customize', exact: true }).evaluate((el) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const toRgba = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bg = [255, 255, 255, 255];
    for (let n: Element | null = el; n; n = n.parentElement) {
      const rgba = toRgba(getComputedStyle(n).backgroundColor);
      if (rgba[3] > 0) {
        bg = rgba;
        break;
      }
    }
    const fg = toRgba(getComputedStyle(el).color);
    return { fg: `rgb(${fg[0]}, ${fg[1]}, ${fg[2]})`, bg: `rgb(${bg[0]}, ${bg[1]}, ${bg[2]})` };
  });
  expect(contrast(parseRgb(colors.fg), parseRgb(colors.bg))).toBeGreaterThanOrEqual(4.5);
});

test('Purge Cache posts to /api/admin/purge-cache and reports status', async ({ page }) => {
  await openAsEditor(page);
  const dock = page.locator(DOCK);
  await expect(dock).toBeVisible();
  const [req] = await Promise.all([
    page.waitForRequest((r) => r.url().endsWith('/api/admin/purge-cache') && r.method() === 'POST'),
    dock.getByRole('button', { name: 'Purge Cache' }).click(),
  ]);
  expect(new URL(req.url()).origin).toBe(baseURL);
  await expect(dock.locator('[role="status"][aria-live="polite"]')).not.toHaveText('');
});

test('Exit Preview sends DELETE /api/draft and clears draft mode', async ({ page }) => {
  await openAsEditor(page);
  const dock = page.locator(DOCK);
  await expect(dock).toBeVisible();
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'DELETE'),
    dock.getByRole('button', { name: 'Exit Preview' }).click(),
  ]);
  expect(res.status()).toBe(200);
  const cookies = await page.context().cookies(baseURL);
  expect(cookies.find((c) => c.name === '__prerender_bypass')?.value ?? '').toBe('');
});

test('Dashboard link navigates to /admin', async ({ page }) => {
  await openAsEditor(page);
  await page.locator(DOCK).getByRole('link', { name: 'Dashboard', exact: true }).click();
  await expect(page).toHaveURL(/\/admin(\/|$)/);
});

test('dock renders zero nodes inside an iframe with ?themePreview=1', async ({ page }) => {
  await openAsEditor(page);
  await expect(page.locator(DOCK)).toBeVisible();
  await page.setContent(`<iframe id="f" src="${baseURL}/?themePreview=1" width="800" height="600"></iframe>`);
  const frame = page.frameLocator('#f');
  await expect(frame.locator('body')).toBeAttached();
  await expect(frame.locator(DOCK)).toHaveCount(0);
  const html = await frame.locator('html').innerHTML();
  expect(html).not.toContain('data-admin-frontend-dock');
});

test('member session and post-exit anonymous requests receive zero dock bytes', async ({ page, request }) => {
  await login(page.request, MEMBER_EMAIL);
  const memberRes = await page.request.get(`${baseURL}/`);
  expect(await memberRes.text()).not.toContain('data-admin-frontend-dock');
  await page.goto(`${baseURL}/`);
  await expect(page.locator(DOCK)).toHaveCount(0);

  const anon = await request.get(`${baseURL}/`);
  expect(await anon.text()).not.toContain('data-admin-frontend-dock');
  expect(anon.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie')).toHaveLength(0);
});
