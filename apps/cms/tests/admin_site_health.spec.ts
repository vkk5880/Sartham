/**
 * SiteHealthCard E2E (Task 2B.4.4, Requirement 35).
 *
 * Authored only; runs in CI. Needs an existing standalone build (`pnpm --filter cms build`).
 * Run with: PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_site_health.spec.ts
 * Isolated CMS servers on 3180..3184 and mock telemetry servers on 3240..3249 (scanned downward), never 3000.
 */
import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-site-health-secret-0123456789abcdefghij';
const HMAC_SECRET = 'e2e-site-health-hmac-secret-0123456789';
const PASSWORD = 'SiteHealth-Passw0rd!';
const SUPERADMIN = { email: 'health-superadmin@example.test', password: PASSWORD };
const EDITOR = { email: 'health-editor@example.test', password: PASSWORD };
const CMS_PORT_MIN = 3180;
const CMS_PORT_MAX = 3184;
const MOCK_PORT_MIN = 3240;
const MOCK_PORT_MAX = 3249;
const READY_TIMEOUT_MS = 120_000;
const SHELL_COMMIT_BUDGET_MS = 500;

const METRICS_TEXT = [
  '# TYPE gateway_cache_hits_total counter',
  'gateway_cache_hits_total 95',
  'gateway_cache_misses_total 5',
  'gateway_otter_evictions_total 7',
  '',
].join('\n');
const SUMMARY = { p95TtfbMs: 42, totalRequests: 100 };
const LAYERS = [{ layer: 'L1', requests: 90, p95TtfbMs: 1 }];
const ROUTES = [{ route: '/health-route', requests: 60, p95TtfbMs: 12 }];

interface Mock {
  url: string;
  close: () => Promise<void>;
}

interface RunningServer {
  baseURL: string;
  dataDir: string;
  child: ChildProcess;
  log: string[];
  mocks: Mock[];
}

const servers: RunningServer[] = [];
let online: Promise<RunningServer> | undefined;
let stalled: Promise<RunningServer> | undefined;

function isFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort(min: number, max: number, descending = false): Promise<number> {
  for (let i = 0; i <= max - min; i += 1) {
    const port = descending ? max - i : min + i;
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port in ${min}..${max}`);
}

async function startMock(handler: http.RequestListener): Promise<Mock> {
  const port = await pickPort(MOCK_PORT_MIN, MOCK_PORT_MAX, true);
  const sockets = new Set<net.Socket>();
  const srv = http.createServer(handler);
  srv.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => srv.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

const onlineGateway: http.RequestListener = (req, res) => {
  if (req.url?.startsWith('/internal/metrics')) {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(METRICS_TEXT);
    return;
  }
  res.writeHead(404).end();
};

const onlineAnalytics: http.RequestListener = (req, res) => {
  const body = req.url?.startsWith('/internal/analytics/summary')
    ? SUMMARY
    : req.url?.startsWith('/internal/analytics/layers')
      ? LAYERS
      : req.url?.startsWith('/internal/analytics/routes')
        ? ROUTES
        : undefined;
  if (!body) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/** Accepts the request and never answers, so the CMS client must hit its own timeout. */
const stallingHandler: http.RequestListener = () => {
  // intentionally no response
};

let seededTemplate: Promise<string> | undefined;

/**
 * Seeds one template data dir per worker and copies it for every server. `getPayload` caches its instance per
 * process, so a second in-process seed after `db.destroy()` would reuse the destroyed adapter and hang.
 */
async function prepareDatabase(dataDir: string): Promise<void> {
  seededTemplate ??= (async () => {
    const templateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-health-template-')));
    await seedDatabase(templateDir);
    return templateDir;
  })();
  fs.cpSync(await seededTemplate, dataDir, { recursive: true });
}

async function seedDatabase(dataDir: string): Promise<void> {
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

async function startServer(kind: 'online' | 'stalled'): Promise<RunningServer> {
  const mocks: Mock[] = [];
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cms-health-${kind}-`)));
  const log: string[] = [];
  let child: ChildProcess | undefined;
  const running: RunningServer = { baseURL: '', dataDir, child: undefined as unknown as ChildProcess, log, mocks };
  servers.push(running);
  try {
    if (kind === 'online') {
      mocks.push(await startMock(onlineGateway), await startMock(onlineAnalytics));
    } else {
      mocks.push(await startMock(stallingHandler), await startMock(stallingHandler));
    }
    await prepareDatabase(dataDir);
    const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
    if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the CMS first.`);
    const port = await pickPort(CMS_PORT_MIN, CMS_PORT_MAX);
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
        GATEWAY_INTERNAL_URL: mocks[0]!.url,
        ANALYTICS_INTERNAL_URL: mocks[1]!.url,
        GATEWAY_HMAC_SECRET: HMAC_SECRET,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.child = child;
    running.baseURL = `http://127.0.0.1:${port}`;
    child.stdout?.on('data', (d) => log.push(String(d)));
    child.stderr?.on('data', (d) => log.push(String(d)));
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
  } catch (err) {
    await stopServer(running);
    throw err;
  }
}

function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function stopServer(s: RunningServer): Promise<void> {
  try {
    await stopChild(s.child);
  } finally {
    await Promise.all(s.mocks.map((m) => m.close()));
    fs.rmSync(s.dataDir, { recursive: true, force: true });
  }
}

process.on('exit', () => {
  for (const s of servers) if (s.child && s.child.exitCode === null) s.child.kill('SIGKILL');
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
  await Promise.all(servers.map((s) => stopServer(s)));
  if (seededTemplate) fs.rmSync(await seededTemplate, { recursive: true, force: true });
});

test.describe('site health card', () => {
  test('superadmin sees hit ratio, evictions and p95 TTFB with telemetry online', async ({ page }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    online ??= startServer('online');
    const s = await online;
    await login(page, s.baseURL, SUPERADMIN);
    await page.goto(`${s.baseURL}/admin`);
    const card = page.locator('[data-slot="site-health"] [data-slot="site-health-card"]');
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('[data-slot="site-health-status"]')).toHaveText('Online — Telemetry Active');
    await expect(card.locator('[data-metric="hit-ratio"] dd')).toHaveText('95%');
    await expect(card.locator('[data-metric="evictions"] dd')).toHaveText('7');
    await expect(card.locator('[data-metric="p95-ttfb"] dd')).toHaveText('42 ms');
    await expect(card.locator('[data-layer="L1"]')).toBeVisible();
    await expect(card.getByText('/health-route')).toBeVisible();
  });

  test('editor sees only the safe summary without infrastructure metrics', async ({ page }) => {
    online ??= startServer('online');
    const s = await online;
    await login(page, s.baseURL, EDITOR);
    await page.goto(`${s.baseURL}/admin`);
    const card = page.locator('[data-slot="site-health"] [data-slot="site-health-card"]');
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveAttribute('data-detailed', 'false');
    await expect(card.locator('[data-slot="site-health-summary"]')).toBeVisible();
    await expect(card.locator('[data-metric]')).toHaveCount(0);
    await expect(card.getByText('95%')).toHaveCount(0);
    await expect(card.getByText('p95 TTFB')).toHaveCount(0);
    await expect(card.getByText('/health-route')).toHaveCount(0);
  });

  test('stalled telemetry streams the shell promptly and resolves to the standalone badge with zero errors', async ({
    page,
  }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3);
    stalled ??= startServer('stalled');
    const s = await stalled;
    await login(page, s.baseURL, SUPERADMIN);
    // Warm the route so compilation or cold caches do not count against the shell budget.
    await page.goto(`${s.baseURL}/admin`);
    await expect(page.locator('[data-slot="site-health-card"]')).toBeVisible({ timeout: 30_000 });

    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });

    const started = Date.now();
    await page.goto(`${s.baseURL}/admin`, { waitUntil: 'commit' });
    expect(Date.now() - started).toBeLessThan(SHELL_COMMIT_BUDGET_MS);

    const card = page.locator('[data-slot="site-health"] [data-slot="site-health-card"]');
    await expect(card.locator('[data-slot="site-health-status"]')).toHaveText('Offline — Standalone Mode', {
      timeout: 10_000,
    });
    await expect(card.locator('[data-metric]')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
