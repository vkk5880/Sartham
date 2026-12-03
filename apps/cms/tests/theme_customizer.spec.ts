/**
 * Theme customizer route E2E (Task 2C.1.10, Requirement 2.10).
 *
 * Authored only; runs at the checkpoint. Needs an existing standalone build.
 * Run with: PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/theme_customizer.spec.ts
 * One isolated server on a port in 3190..3195, never 3000.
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
const PAYLOAD_SECRET = 'e2e-customizer-secret-0123456789abcdefghij';
const PASSWORD = 'Customizer-Passw0rd!';
const SUPERADMIN = { email: 'customizer-superadmin@example.test', password: PASSWORD };
const EDITOR = { email: 'customizer-editor@example.test', password: PASSWORD };
const MEMBER = { email: 'customizer-member@example.test', password: PASSWORD };
const PORT_MIN = 3190;
const PORT_MAX = 3195;
const READY_TIMEOUT_MS = 120_000;
const ROUTE = '/admin/custom/theme-customizer';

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
        [MEMBER, ['member']],
      ] as const) {
        await payload.create({
          collection: 'users',
          data: { email: account.email, password: account.password, roles: [...roles] },
          overrideAccess: true,
        });
      }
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
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-customizer-')));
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

test.describe.configure({ mode: 'serial' });

test.afterAll(async () => {
  try {
    if (server) await stopServer(server);
  } finally {
    if (dataDirToClean) fs.rmSync(dataDirToClean, { recursive: true, force: true });
  }
});

test.describe('theme customizer route', () => {
  test('anonymous visitors get no customizer controls', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    const s = await ensureServer();
    await page.goto(`${s.baseURL}${ROUTE}`);
    await expect(page.getByRole('tab', { name: 'Colors' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Publish' })).toHaveCount(0);
    await expect(page.locator('iframe[title="Theme preview"]')).toHaveCount(0);
  });

  test('member is locked out with zero controls', async ({ page }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, MEMBER);
    await page.goto(`${s.baseURL}${ROUTE}`);
    await expect(page.getByRole('tab', { name: 'Colors' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Publish' })).toHaveCount(0);
    await expect(page.locator('iframe[title="Theme preview"]')).toHaveCount(0);
  });

  for (const [label, account] of [
    ['editor', EDITOR],
    ['superadmin', SUPERADMIN],
  ] as const) {
    test(`${label} sees the customizer inside the Payload template`, async ({ page }) => {
      const s = await ensureServer();
      await login(page, s.baseURL, account);
      await page.goto(`${s.baseURL}${ROUTE}`);
      await expect(page.locator('.template-default')).toHaveCount(1);
      await expect(page.getByRole('tab', { name: 'Colors' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Publish' })).toBeVisible();
      await expect(page.locator('iframe[title="Theme preview"]')).toHaveCount(1);
    });
  }

  test('draft edits reach the preview iframe in under 16 ms and never touch public /', async ({ page, browser }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}${ROUTE}`);
    const frameLocator = page.frameLocator('iframe[title="Theme preview"]');
    await expect(frameLocator.locator('body[data-preview-shell="true"]')).toHaveCount(1, { timeout: 60_000 });

    const frame = page.frames().find((f) => f.url().includes('themePreview=1'));
    expect(frame).toBeTruthy();
    const readPrimary = () =>
      frame!.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim());
    const before = await readPrimary();

    const publicCtx = await browser.newContext();
    const publicPage = await publicCtx.newPage();
    try {
      await publicPage.goto(`${s.baseURL}/`);
      const publicBefore = await publicPage.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
      );

      // Install an observer in the iframe, then change a color token in the admin shell.
      await frame!.evaluate(() => {
        const w = window as unknown as { __tokenChangedAt?: number };
        const style = document.getElementById('cms-theme-tokens');
        if (!style) return;
        new MutationObserver(() => {
          w.__tokenChangedAt ??= performance.now();
        }).observe(style, { childList: true, characterData: true, subtree: true, attributes: true });
        // Pair the first message with the first token mutation; later messages must not overwrite it.
        window.addEventListener('message', () => {
          (window as unknown as { __messageAt?: number }).__messageAt ??= performance.now();
        });
      });

      await page.getByRole('tab', { name: 'Colors' }).click();
      // Token inputs accept OKLCH only and are labelled `<token> (<mode>)`.
      const colorInput = page.getByLabel('primary (light)');
      await colorInput.fill('oklch(0.55 0.22 25)');

      await expect.poll(readPrimary, { timeout: 5_000 }).not.toBe(before);
      const delta = await frame!.evaluate(() => {
        const w = window as unknown as { __tokenChangedAt?: number; __messageAt?: number };
        return w.__tokenChangedAt !== undefined && w.__messageAt !== undefined
          ? w.__tokenChangedAt - w.__messageAt
          : -1;
      });
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(16);

      // Not published yet: public / keeps the old tokens.
      await publicPage.reload();
      const publicAfter = await publicPage.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
      );
      expect(publicAfter).toBe(publicBefore);
    } finally {
      await publicCtx.close();
    }
  });

  test('zero dock nodes inside ?themePreview=1', async ({ page }) => {
    const s = await ensureServer();
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/?themePreview=1`);
    await expect(page.locator('[data-admin-frontend-dock], [data-slot="admin-frontend-dock"]')).toHaveCount(0);
    await expect(page.locator('[data-admin-dock]')).toHaveCount(0);
  });
});
