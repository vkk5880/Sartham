/**
 * Puck builder E2E (Task 2C.5.5, Requirement 6.5).
 *
 * Authored only. Run later with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/puck_builder.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own CMS_MODE=visual server on a port in 3160..3169.
 */
import { expect, test, type APIRequestContext } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-puck-secret-0123456789abcdef0123';
const PASSWORD = 'PuckE2e-Passw0rd!';
const EDITOR_EMAIL = 'puck-editor@example.test';
const MEMBER_EMAIL = 'puck-member@example.test';
const PORT_MIN = 3160;
const PORT_MAX = 3169;
const READY_TIMEOUT_MS = 120_000;
const SLUG = 'puck-e2e';
const DRAFT_TITLE = 'Draft Headline From Preview';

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
        data: {
          title: 'Puck E2E',
          slug: SLUG,
          _status: 'published',
          puckData: {
            root: { props: {} },
            content: [{ type: 'Hero', props: { id: 'hero-1', heading: 'Published Headline' } }],
          },
        } as never,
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
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-puck-e2e-')));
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

const editorUrl = () => `${baseURL}/admin/puck-editor/pages/${pageId}`;

function isBlocked(status: number, finalUrl: string): boolean {
  return status === 401 || status === 403 || status === 404 || /\/admin\/login|\/login/.test(finalUrl);
}

test('anonymous visitor is locked out of the Puck editor', async ({ page }) => {
  const res = await page.goto(editorUrl());
  expect(isBlocked(res?.status() ?? 0, page.url())).toBe(true);
  await expect(page.locator('iframe#preview-frame')).toHaveCount(0);
});

test('member is locked out of the Puck editor', async ({ page }) => {
  await login(page.request, MEMBER_EMAIL);
  const res = await page.goto(editorUrl());
  expect(isBlocked(res?.status() ?? 0, page.url())).toBe(true);
  await expect(page.locator('iframe#preview-frame')).toHaveCount(0);
});

test('editor canvas iframe carries theme tokens and no admin CSS', async ({ page }) => {
  await login(page.request, EDITOR_EMAIL);
  await page.goto(editorUrl());
  const frame = page.frameLocator('iframe#preview-frame');
  await expect(frame.locator('body')).toBeAttached({ timeout: 30_000 });

  const iframe = await page.locator('iframe#preview-frame').elementHandle();
  const inner = await iframe?.contentFrame();
  expect(inner).toBeTruthy();
  const hasTokens = await inner!.evaluate(
    () => getComputedStyle(document.documentElement).getPropertyValue('--background').trim().length > 0,
  );
  expect(hasTokens).toBe(true);
  const adminLeak = await inner!.evaluate(() => {
    const hrefs = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => l.getAttribute('href') ?? '');
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      hrefs,
      adminVar: rootStyle.getPropertyValue('--admin-bg').trim(),
      payloadVar: rootStyle.getPropertyValue('--theme-bg').trim(),
    };
  });
  expect(adminLeak.adminVar).toBe('');
  expect(adminLeak.payloadVar).toBe('');
  expect(adminLeak.hrefs.some((h) => /custom\.css|\/admin\//.test(h))).toBe(false);
});

test('editor edits a block and publishes, and the preview route reflects the draft', async ({ page, request }) => {
  // Editor load, save, preview fetch, publish and the 30 s publish poll do not fit the default 30 s budget.
  test.setTimeout(120_000);
  await login(page.request, EDITOR_EMAIL);
  await page.goto(editorUrl());
  const frame = page.frameLocator('iframe#preview-frame');
  await frame.getByText('Published Headline').first().click({ timeout: 30_000 });
  const field = page.getByLabel(/heading/i).filter({ visible: true }).first();
  await field.fill(DRAFT_TITLE);
  await expect(frame.getByText(DRAFT_TITLE).first()).toBeVisible();

  // payload-puck 0.12 labels the draft save button "Save"; it stays disabled until the field change lands.
  const save = page.getByRole('button', { name: /^save( draft)?$/i });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled({ timeout: 15_000 });
  await enableDraft(page.request);
  // Direct `/__preview/*` requests are 404 by design; the proxy rewrites `/<slug>` for an editor in draft mode.
  const preview = await page.request.get(`${baseURL}/${SLUG}`);
  expect(preview.status()).toBe(200);
  expect(await preview.text()).toContain(DRAFT_TITLE);

  await page.getByRole('button', { name: /^publish$/i }).click();
  // Anonymous context: proves the published page, not the editor's draft preview.
  await expect
    .poll(async () => (await (await request.get(`${baseURL}/${SLUG}`)).text()).includes(DRAFT_TITLE), { timeout: 30_000 })
    .toBe(true);
});

test('preview route is editor-only and renders the dock target', async ({ page, request }) => {
  const anon = await request.get(`${baseURL}/__preview/${SLUG}`, { maxRedirects: 0 });
  expect([401, 403, 404, 307, 308]).toContain(anon.status());

  await login(page.request, EDITOR_EMAIL);
  const direct = await page.request.get(`${baseURL}/__preview/${SLUG}`, { maxRedirects: 0 });
  expect(direct.status()).toBe(404);
  await enableDraft(page.request);
  await page.goto(`${baseURL}/${SLUG}`);
  await expect(page.locator('[data-admin-frontend-dock="true"]')).toBeVisible();
});

test('public page has zero Set-Cookie headers and no private cache directive', async ({ request }) => {
  const res = await request.get(`${baseURL}/${SLUG}`, { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie')).toHaveLength(0);
  expect((res.headers()['cache-control'] ?? '').toLowerCase()).not.toContain('private');
});

