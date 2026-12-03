/**
 * DashboardView E2E (Task 2B.4.2, Requirements 33.1, 33.11, 6.9).
 *
 * Authored only; runs in CI. Needs an existing standalone build (`pnpm --filter cms build`).
 * Run with: PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_dashboard.spec.ts
 * One isolated server on a port in 3185..3189, never 3000.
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
const PAYLOAD_SECRET = 'e2e-dashboard-secret-0123456789abcdefghij';
const PASSWORD = 'Dashboard-Passw0rd!';
const SUPERADMIN = { email: 'dashboard-superadmin@example.test', password: PASSWORD };
const EDITOR = { email: 'dashboard-editor@example.test', password: PASSWORD };
const BATCH_ID = 'batch-123';
const PORT_MIN = 3185;
const PORT_MAX = 3189;
const READY_TIMEOUT_MS = 120_000;

interface RunningServer {
  baseURL: string;
  dataDir: string;
  child: ChildProcess;
  log: string[];
}

let server: RunningServer | undefined;
let starting: Promise<RunningServer> | undefined;
let dataDirToClean: string | undefined;

async function pickPort(): Promise<number> {
  for (let port = PORT_MIN; port <= PORT_MAX; port += 1) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`no free port in ${PORT_MIN}..${PORT_MAX}`);
}

async function prepareDatabase(dataDir: string): Promise<void> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV'] as const;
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
      for (const [account, roles] of [
        [SUPERADMIN, ['superadmin']],
        [EDITOR, ['editor']],
      ] as const) {
        await payload.create({
          collection: 'users',
          data: { email: account.email, password: account.password, roles: [...roles] },
          overrideAccess: true,
        });
      }
      await payload.create({
        collection: 'posts',
        data: { title: 'Dashboard Published Post', slug: 'dashboard-published-post', _status: 'published' },
        overrideAccess: true,
      });
      await payload.create({
        collection: 'pages',
        data: { title: 'Dashboard Published Page', slug: 'dashboard-published-page', _status: 'published' },
        overrideAccess: true,
      });
      await payload.create({
        collection: 'pages',
        data: { title: 'Dashboard Draft Page', slug: 'dashboard-draft-page', _status: 'draft' },
        draft: true,
        overrideAccess: true,
      });
      await payload.create({
        collection: 'audit-logs',
        data: { action: 'update', entityCollection: 'posts', documentId: '1', aiBatchId: BATCH_ID },
        overrideAccess: true,
      });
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

async function startServer(): Promise<RunningServer> {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-dashboard-')));
  dataDirToClean = dataDir;
  await prepareDatabase(dataDir);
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
      CMS_MODE: 'visual',
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => log.push(String(d)));
  child.stderr?.on('data', (d) => log.push(String(d)));
  const running: RunningServer = { baseURL: `http://127.0.0.1:${port}`, dataDir, child, log };
  server = running;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log.join('').slice(-2000)}`);
    if (Date.now() > deadline) throw new Error(`server not ready:\n${log.join('').slice(-2000)}`);
    try {
      const res = await fetch(`${running.baseURL}/admin/login`, { redirect: 'manual' });
      if (res.status < 500) return running;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function ensureServer(): Promise<RunningServer> {
  starting ??= startServer();
  return starting;
}

function stopServer(s: RunningServer): Promise<void> {
  const { child } = s;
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
  if (server && server.child.exitCode === null) server.child.kill('SIGKILL');
});

async function login(page: Page, baseURL: string, account: { email: string; password: string }): Promise<void> {
  await page.goto(`${baseURL}/admin/login`);
  await page.locator('input#field-email').fill(account.email);
  await page.locator('input#field-password').fill(account.password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });
}

async function countOf(page: Page, id: string): Promise<number> {
  const text = await page.locator(`[data-count="${id}"]`).innerText();
  return Number.parseInt(text, 10);
}

test.describe.configure({ mode: 'serial' });

test.afterAll(async () => {
  try {
    if (server) await stopServer(server);
  } finally {
    if (dataDirToClean) fs.rmSync(dataDirToClean, { recursive: true, force: true });
  }
});

test.describe('admin dashboard', () => {
  test('renders inside the single DefaultTemplate with the sidebar intact', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/admin`);
    await expect(page.locator('[data-admin-dashboard="true"]')).toHaveCount(1);
    await expect(page.locator('.template-default')).toHaveCount(1);
    await expect(page.locator('[data-admin-sidebar]')).toHaveCount(1);
    await expect(page.locator('[data-slot="site-health"]')).toHaveCount(1);
  });

  test('At a Glance shows published and draft counts, including Custom Entries now that V1-M4 registers them', async ({ page }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/admin`);
    await expect(page.getByText('At a Glance')).toBeVisible();
    expect(await countOf(page, 'posts-published')).toBe(1);
    expect(await countOf(page, 'posts-draft')).toBe(0);
    expect(await countOf(page, 'pages-published')).toBe(1);
    expect(await countOf(page, 'pages-draft')).toBe(1);
    // `custom_entries` is a registered collection since V1-M4, so its rows render. Nothing is seeded into it.
    expect(await countOf(page, 'custom-entries-published')).toBe(0);
    expect(await countOf(page, 'custom-entries-draft')).toBe(0);
  });

  test('submitting QuickDraftCard increments the Posts draft count', async ({ page }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/admin`);
    const before = await countOf(page, 'posts-draft');
    await page.locator('[data-slot="quick-draft-card"] input[name="title"]').fill('Dashboard quick draft');
    await page.locator('[data-slot="quick-draft-card"] button[type="submit"]').click();
    await expect(page.locator('[data-count="posts-draft"]')).toHaveText(String(before + 1), { timeout: 30_000 });
  });

  test('shows the batch revert link to a superadmin only', async ({ page, browser }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/admin`);
    await expect(page.getByText('Recent Activity & AI Batches')).toBeVisible();
    await expect(page.locator(`a[href="/admin/custom/undo?batchId=${BATCH_ID}"]`)).toBeVisible();

    const editorContext = await browser.newContext();
    try {
      const editorPage = await editorContext.newPage();
      await login(editorPage, s.baseURL, EDITOR);
      await editorPage.goto(`${s.baseURL}/admin`);
      await expect(editorPage.locator('[data-admin-dashboard="true"]')).toHaveCount(1);
      await expect(editorPage.locator('a[href*="/admin/custom/undo"]')).toHaveCount(0);
      await expect(editorPage.getByText('Recent Activity & AI Batches')).toHaveCount(0);
    } finally {
      await editorContext.close();
    }
  });
});
