/**
 * Islands and LiveSlot E2E (Task 2C.4.6, Requirements 5.6).
 *
 * Authored only. Run at the checkpoint with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/islands_and_liveslots.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own server on a port in 3140..3149 (never 3000).
 */
import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-islands-secret-0123456789abcdef01';
const PORT_MIN = 3140;
const PORT_MAX = 3149;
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
      const created = await payload.create({
        collection: 'pages',
        data: { title: 'Islands Home', slug: 'islands-home', _status: 'published' } as never,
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
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-islands-e2e-')));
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

test('anonymous public / has no Set-Cookie and no private/no-store cache directives', async ({ request }) => {
  const res = await request.get(`${baseURL}/`, { maxRedirects: 0 });
  expect(res.status()).toBeLessThan(400);
  const headers = res.headersArray();
  expect(headers.filter((h) => h.name.toLowerCase() === 'set-cookie')).toHaveLength(0);
  const cacheControl = res.headers()['cache-control'] ?? '';
  expect(cacheControl).not.toMatch(/private/i);
  expect(cacheControl).not.toMatch(/no-store/i);
});

test('public / hydrates with zero console errors and zero hydration warnings', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error' || /hydrat/i.test(text)) problems.push(text);
  });
  page.on('pageerror', (err) => problems.push(err.message));
  await page.goto(`${baseURL}/`);
  await page.waitForLoadState('networkidle');
  await page.reload();
  await page.waitForLoadState('networkidle');
  expect(problems).toEqual([]);
});

test('batched GET /api/live-slots resolves a published page title and stays no-store', async ({ request }) => {
  const key = `pages:title:${pageId}`;
  const res = await request.get(`${baseURL}/api/live-slots?keys=${encodeURIComponent(key)}`);
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toMatch(/no-store/i);
  const body = (await res.json()) as { values?: Record<string, unknown> };
  expect(body.values?.[key]).toBe('Islands Home');
});

test('anonymous /api/live-query is rejected with 401', async ({ request }) => {
  const res = await request.get(`${baseURL}/api/live-query?keys=${encodeURIComponent('users:email:auth')}`);
  expect(res.status()).toBe(401);
});

test('search endpoint used by SearchModalIsland returns published pages anonymously', async ({ request }) => {
  const res = await request.get(
    `${baseURL}/api/pages?where[title][like]=Islands&where[_status][equals]=published&limit=10&depth=0`,
  );
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { docs?: Array<{ slug?: string }> };
  expect(body.docs?.some((d) => d.slug === 'islands-home')).toBe(true);
});
