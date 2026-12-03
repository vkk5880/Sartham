/**
 * Row quick actions E2E (Task 2B.4.6, Requirements 38.1, 39.1).
 *
 * Authored only; runs in CI. Needs an existing standalone build (`pnpm --filter cms build`).
 * Run with: PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_row_actions.spec.ts
 * Servers bind only ports 3130..3139, never 3000.
 */
import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-row-actions-secret-0123456789abcdef';
const ADMIN_EMAIL = 'row-actions-superadmin@example.test';
const ADMIN_PASSWORD = 'RowActions-Passw0rd!';
const PORT_MIN = 3130;
const PORT_MAX = 3139;
const READY_TIMEOUT_MS = 120_000;

type Mode = 'visual' | 'studio';
interface Seeded {
  publishedPageId: string | number;
  draftPageId: string | number;
  paidPostId: string | number;
  publishedPostSlug: string;
}
interface RunningServer {
  mode: Mode;
  baseURL: string;
  dataDir: string;
  child: ChildProcess;
  log: string[];
  seeded: Seeded;
}

const servers: RunningServer[] = [];
const tempDirs: string[] = [];
const starting = new Map<Mode, Promise<RunningServer>>();

async function pickPort(): Promise<number> {
  for (let port = PORT_MIN; port <= PORT_MAX; port += 1) {
    if (servers.some((s) => s.baseURL.endsWith(`:${port}`))) continue;
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`no free port in ${PORT_MIN}..${PORT_MAX}`);
}

let seededTemplate: Promise<{ dir: string; seeded: Seeded }> | undefined;

/**
 * Seeds one template data dir per worker and copies it for every server. `getPayload` caches its instance per
 * process, so a second in-process seed after `db.destroy()` would reuse the destroyed adapter and hang.
 */
async function prepareDatabase(dataDir: string): Promise<Seeded> {
  seededTemplate ??= (async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-row-actions-template-')));
    tempDirs.push(dir);
    return { dir, seeded: await seedDatabase(dir) };
  })();
  const template = await seededTemplate;
  fs.cpSync(template.dir, dataDir, { recursive: true });
  return template.seeded;
}

async function seedDatabase(dataDir: string): Promise<Seeded> {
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
      await payload.create({
        collection: 'users',
        data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, roles: ['superadmin'] },
        overrideAccess: true,
      });
      const publishedPage = await payload.create({
        collection: 'pages',
        data: { title: 'Row Published Page', slug: 'row-published-page', _status: 'published' },
        overrideAccess: true,
      });
      const draftPage = await payload.create({
        collection: 'pages',
        data: { title: 'Row Draft Page', slug: 'row-draft-page', _status: 'draft' },
        draft: true,
        overrideAccess: true,
      });
      const paidPost = await payload.create({
        collection: 'posts',
        data: { title: 'Row Paid Post', slug: 'row-paid-post', isPaid: true, _status: 'published' },
        overrideAccess: true,
      });
      return {
        publishedPageId: publishedPage.id,
        draftPageId: draftPage.id,
        paidPostId: paidPost.id,
        publishedPostSlug: 'row-paid-post',
      };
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

async function startServer(mode: Mode): Promise<RunningServer> {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cms-row-actions-${mode}-`)));
  tempDirs.push(dataDir);
  const seeded = await prepareDatabase(dataDir);
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the CMS first.`);
  const port = await pickPort();
  const log: string[] = [];
  const child = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      NEXT_PUBLIC_SERVER_URL: `http://127.0.0.1:${port}`,
      HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies (NextURL normalizes it to localhost)
      CMS_MODE: mode,
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => log.push(String(d)));
  child.stderr?.on('data', (d) => log.push(String(d)));
  const server: RunningServer = { mode, baseURL: `http://127.0.0.1:${port}`, dataDir, child, log, seeded };
  servers.push(server);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`${mode} server exited early:\n${log.join('').slice(-2000)}`);
    if (Date.now() > deadline) throw new Error(`${mode} server not ready:\n${log.join('').slice(-2000)}`);
    try {
      const res = await fetch(`${server.baseURL}/admin/login`, { redirect: 'manual' });
      if (res.status < 500) return server;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function ensureServer(mode: Mode): Promise<RunningServer> {
  let p = starting.get(mode);
  if (!p) {
    p = startServer(mode);
    starting.set(mode, p);
  }
  return p;
}

function stopServer(server: RunningServer): Promise<void> {
  const { child } = server;
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

process.on('exit', () => {
  for (const s of servers) if (s.child.exitCode === null) s.child.kill('SIGKILL');
});

async function login(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/admin/login`);
  await page.locator('input#field-email').fill(ADMIN_EMAIL);
  await page.locator('input#field-password').fill(ADMIN_PASSWORD);
  await page.locator('form button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });
}

/** Rows also show Payload's native `_status` column text, so status assertions target the quick-action badge. */
function rowOf(page: Page, text: string) {
  return page.locator('tbody tr', { hasText: text }).first();
}

test.describe.configure({ mode: 'serial' });

test.afterAll(async () => {
  try {
    await Promise.all(servers.map(stopServer));
  } finally {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.describe('admin row quick actions', () => {
  test('pages rows show a status badge, Edit and Visual Builder to the Puck editor', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const s = await ensureServer('visual');
    await login(page, s.baseURL);
    await page.goto(`${s.baseURL}/admin/collections/pages`);

    const published = rowOf(page, 'Row Published Page');
    await expect(published.locator('[data-slot="badge"]').getByText('Published', { exact: true })).toBeVisible();
    await expect(published.getByRole('link', { name: 'Edit' })).toHaveAttribute(
      'href',
      `/admin/collections/pages/${s.seeded.publishedPageId}`,
    );
    await expect(published.getByRole('link', { name: 'Visual Builder' })).toHaveAttribute(
      'href',
      `/admin/puck-editor/pages/${s.seeded.publishedPageId}`,
    );

    const draft = rowOf(page, 'Row Draft Page');
    await expect(draft.locator('[data-slot="badge"]').getByText('Draft', { exact: true })).toBeVisible();
    await expect(draft.getByRole('link', { name: 'Visual Builder' })).toHaveAttribute(
      'href',
      `/admin/puck-editor/pages/${s.seeded.draftPageId}`,
    );
  });

  test('a paid post shows Paywalled and Inline Edit to /api/draft', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const s = await ensureServer('visual');
    await login(page, s.baseURL);
    await page.goto(`${s.baseURL}/admin/collections/posts`);
    const row = rowOf(page, 'Row Paid Post');
    await expect(row.getByText('Paywalled', { exact: true })).toBeVisible();
    await expect(row.getByRole('link', { name: 'Inline Edit' })).toHaveAttribute(
      'href',
      `/api/draft?collection=posts&slug=${s.seeded.publishedPostSlug}`,
    );
  });

  test('View shows only on published rows in visual mode', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const visual = await ensureServer('visual');
    await login(page, visual.baseURL);
    await page.goto(`${visual.baseURL}/admin/collections/pages`);
    const view = rowOf(page, 'Row Published Page').getByRole('link', { name: 'View' });
    await expect(view).toHaveAttribute('href', '/row-published-page');
    await expect(view).toHaveAttribute('target', '_blank');
    await expect(view).toHaveAttribute('rel', /noopener/);
    await expect(rowOf(page, 'Row Draft Page').getByRole('link', { name: 'View' })).toHaveCount(0);

    const studio = await ensureServer('studio');
    const studioPage = await page.context().newPage();
    await login(studioPage, studio.baseURL);
    await studioPage.goto(`${studio.baseURL}/admin/collections/pages`);
    await expect(rowOf(studioPage, 'Row Published Page').locator('[data-slot="badge"]').getByText('Published', { exact: true })).toBeVisible();
    await expect(rowOf(studioPage, 'Row Published Page').getByRole('link', { name: 'View' })).toHaveCount(0);
  });

  test('Duplicate on a published row creates a -copy draft with zero validation errors', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const s = await ensureServer('visual');
    await login(page, s.baseURL);
    await page.goto(`${s.baseURL}/admin/collections/pages`);

    const responsePromise = page.waitForResponse(
      (r) => r.url().includes(`/api/pages/${s.seeded.publishedPageId}/duplicate`) && r.request().method() === 'POST',
    );
    await rowOf(page, 'Row Published Page').getByRole('button', { name: 'Duplicate' }).click();
    const response = await responsePromise;
    expect([200, 201]).toContain(response.status());

    await page.reload();
    const copy = page.locator('tbody tr', { hasText: 'row-published-page-copy' }).first();
    await expect(copy).toBeVisible();
    await expect(copy.locator('[data-slot="badge"]').getByText('Draft', { exact: true })).toBeVisible();
    await expect(page.locator('[aria-live="polite"]', { hasText: /could not duplicate/i })).toHaveCount(0);
  });
});
