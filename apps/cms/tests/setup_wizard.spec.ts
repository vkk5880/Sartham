/**
 * V1-M6 Task 6.3.3b: Playwright WCAG 2.2 AA, keyboard-only wizard and post-install HTTP 404.
 *
 * Runs at Checkpoint 6 only, after `pnpm --filter cms build`:
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/setup_wizard.spec.ts
 * Each viewport gets its own standalone production server, temp CMS_DATA_DIR, migrated SQLite DB and
 * bootstrap token, on a free port in 3215..3225 (never 3000).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const COPY_LOCK = path.join(CMS_ROOT, '.next/standalone/.m6-setup-assets.lock');
const PORT_RANGE = { from: 3215, to: 3225 } as const;
const SERVER_READY_TIMEOUT_MS = 120_000;
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PASSWORD = 'Str0ng!Passphrase-E2E';
const VIEWPORTS = [
  { name: 'mobile', width: 375, height: 812 },
  { name: 'desktop', width: 1280, height: 800 },
] as const;

interface RunningServer {
  baseURL: string;
  dataDir: string;
  token: string;
  child: ChildProcess;
  log: string[];
}

let current: RunningServer | null = null;

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function freePortInRange(): Promise<number> {
  // Start each worker at a different port so parallel workers do not race for the same free port.
  const size = PORT_RANGE.to - PORT_RANGE.from + 1;
  const offset = test.info().workerIndex % size;
  for (let i = 0; i < size; i += 1) {
    const port = PORT_RANGE.from + ((offset + i) % size);
    if (await portIsFree(port)) return port;
  }
  throw new Error(`No free port in ${PORT_RANGE.from}..${PORT_RANGE.to}.`);
}

/** Copies `.next/static` and `public` into the standalone tree once, under a cross-process lock. */
async function copyAssetsUnderLock(): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      fs.writeFileSync(COPY_LOCK, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error('Timed out waiting for the standalone asset copy lock.');
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    for (const [from, to] of [
      [path.join(CMS_ROOT, '.next/static'), path.join(STANDALONE_CMS_DIR, '.next/static')],
      [path.join(CMS_ROOT, 'public'), path.join(STANDALONE_CMS_DIR, 'public')],
    ] as const) {
      if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
    }
  } finally {
    fs.rmSync(COPY_LOCK, { force: true });
  }
}

async function migrate(dataDir: string): Promise<void> {
  const env = process.env as Record<string, string | undefined>;
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite' });
  try {
    const { runMigrations } = await import('../src/db/migrations');
    await runMigrations({ driver: 'sqlite' });
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
  }
}

async function startServer(): Promise<RunningServer> {
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Run pnpm --filter cms build first.`);
  await copyAssetsUnderLock();
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm6-setup-e2e-')));
  await migrate(dataDir);
  const port = await freePortInRange();
  const baseURL = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString('hex');
  const log: string[] = [];
  const child = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies (NextURL normalizes it to localhost)
      CMS_MODE: 'visual',
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET: randomBytes(24).toString('hex'),
      SETUP_BOOTSTRAP_TOKEN: token,
      NEXT_PUBLIC_SERVER_URL: baseURL,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => log.push(String(chunk)));
  child.stderr?.on('data', (chunk) => log.push(String(chunk)));
  const server: RunningServer = { baseURL, dataDir, token, child, log };
  current = server;

  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode}):\n${log.join('').slice(-2000)}`);
    try {
      const res = await fetch(`${baseURL}/api/health`);
      if (res.ok) return server;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Server not ready in ${SERVER_READY_TIMEOUT_MS} ms:\n${log.join('').slice(-2000)}`);
}

async function stopServer(server: RunningServer | null): Promise<void> {
  if (!server) return;
  if (server.child.exitCode === null) {
    server.child.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise<boolean>((r) => server.child.once('exit', () => r(true))),
      new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
    ]);
    if (!exited) server.child.kill('SIGKILL');
  }
  fs.rmSync(server.dataDir, { recursive: true, force: true });
}

test.afterEach(async () => {
  await stopServer(current);
  current = null;
});

async function trackCspViolations(page: Page): Promise<string[]> {
  const violations: string[] = [];
  // axe-core is injected via `page.evaluate` (no source URL) and fetches third-party stylesheets to
  // build its CSSOM. Those fetches are blocked by `connect-src 'self'` and are not application traffic,
  // so violations without a source file are ignored. Every app script, inline or external, has a URL.
  page.on('console', (msg) => {
    if (!msg.location().url) return;
    if (/Content Security Policy|Refused to (execute|load|apply)/i.test(msg.text())) violations.push(msg.text());
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      if (!event.sourceFile) return;
      (window as unknown as { __cspViolations: string[] }).__cspViolations ??= [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return violations;
}

async function expectNoAxeViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`), label).toEqual([]);
}

async function expectVisibleFocus(page: Page): Promise<void> {
  const visible = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return false;
    const style = getComputedStyle(el);
    return (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') || (style.boxShadow !== 'none' && style.boxShadow !== '');
  });
  expect(visible).toBe(true);
}

async function tabTo(page: Page, selector: string, maxTabs = 25): Promise<void> {
  for (let i = 0; i < maxTabs; i += 1) {
    if (await page.locator(selector).evaluate((el) => el === document.activeElement).catch(() => false)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Could not reach ${selector} with Tab.`);
}

for (const viewport of VIEWPORTS) {
  test(`keyboard-only setup, WCAG 2.2 AA and post-install 404 (${viewport.name} ${viewport.width}x${viewport.height})`, async ({ page }) => {
    test.setTimeout(240_000);
    const server = await startServer();
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const cspConsole = await trackCspViolations(page);

    const response = await page.goto(`${server.baseURL}/setup`);
    expect(response?.status()).toBe(200);
    expect(response?.headers()['cache-control'] ?? '').toContain('no-store');
    await expect(page.getByRole('heading', { level: 2, name: 'Root superadmin' })).toBeVisible();
    await expectNoAxeViolations(page, 'step 1');

    // Step 1: keyboard only.
    await tabTo(page, '#setup-adminName');
    await expectVisibleFocus(page);
    await page.keyboard.type('Root Superadmin');
    await page.keyboard.press('Tab');
    await page.keyboard.type('root@example.test');
    await page.keyboard.press('Tab');
    await page.keyboard.type(PASSWORD);
    await tabTo(page, '#setup-bootstrapToken');
    await page.keyboard.type(server.token);
    await page.keyboard.press('Enter');

    // Step 2.
    const step2 = page.getByRole('heading', { level: 2, name: 'Site details' });
    await expect(step2).toBeFocused();
    await expectNoAxeViolations(page, 'step 2');
    await tabTo(page, '#setup-siteName');
    await page.keyboard.type('Keyboard Gazette');
    await page.keyboard.press('Enter');

    // Step 3: radiogroup selection.
    const step3 = page.getByRole('heading', { level: 2, name: 'Starter site archetype' });
    await expect(step3).toBeFocused();
    await expectNoAxeViolations(page, 'step 3');
    await tabTo(page, '[role="radio"][aria-checked="true"]');
    await expectVisibleFocus(page);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await expect(page.locator('[role="radio"][data-archetype="business-agency"]')).toHaveAttribute('aria-checked', 'true');
    await tabTo(page, 'button[type="submit"]');
    await page.keyboard.press('Enter');

    // Step 4: review and install.
    const step4 = page.getByRole('heading', { level: 2, name: 'Review and install' });
    await expect(step4).toBeFocused();
    await expectNoAxeViolations(page, 'step 4');
    await expect(page.getByTestId('setup-review')).not.toContainText(PASSWORD);
    await expect(page.getByTestId('setup-review')).not.toContainText(server.token);
    await tabTo(page, 'button[type="submit"]');
    await page.keyboard.press('Enter');

    const done = page.getByRole('heading', { level: 2, name: 'Setup complete' });
    await expect(done).toBeFocused({ timeout: 60_000 });
    await expect(page.locator('body')).not.toContainText(PASSWORD);
    await expect(page.locator('body')).not.toContainText(server.token);

    const cspEvents = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
    expect([...cspConsole, ...cspEvents]).toEqual([]);

    // Follow the completion link to `/` by keyboard.
    await tabTo(page, 'a[href="/"]');
    await Promise.all([page.waitForURL(`${server.baseURL}/`), page.keyboard.press('Enter')]);
    await expect(page.getByTestId('first-boot-onboarding-prompt')).toHaveCount(0);

    // Permanent lock: a real 404 with no wizard bytes, for both the API request and a navigation.
    const apiResponse = await page.request.get(`${server.baseURL}/setup`);
    expect(apiResponse.status()).toBe(404);
    expect(apiResponse.headers()['cache-control'] ?? '').toContain('no-store');
    const apiText = await apiResponse.text();
    for (const text of ['Root Superadmin', 'Bootstrap Token', 'Starter Site Archetype']) expect(apiText).not.toContain(text);

    const nav = await page.goto(`${server.baseURL}/setup`);
    expect(nav?.status()).toBe(404);
    expect(nav?.headers()['cache-control'] ?? '').toContain('no-store');
    const body = (await page.locator('body').textContent()) ?? '';
    for (const text of ['Root Superadmin', 'Bootstrap Token', 'Starter Site Archetype']) expect(body).not.toContain(text);
  });
}
