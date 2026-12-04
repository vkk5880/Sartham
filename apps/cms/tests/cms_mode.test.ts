/**
 * Task 1.5.8 gate (part 1): cookie-mutation CSRF in `proxy`, real `next build` standalone
 * exclusion scan, standalone smoke over HTTP, anonymous SSR purity and the live CMS_MODE matrix.
 * Node `fetch` only. Ephemeral secrets and temp CMS_DATA_DIR. Never touches `data/cms.db`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { proxy } from '@/proxy';

const here = path.dirname(fileURLToPath(import.meta.url));
const CMS_DIR = path.resolve(here, '..');
const REPO_ROOT = path.resolve(CMS_DIR, '../..');
const STANDALONE_DIR = path.join(CMS_DIR, '.next', 'standalone');
const SERVER_JS = path.join(STANDALONE_DIR, 'apps', 'cms', 'server.js');

const PAID_MARKER = `PAID-BODY-${randomBytes(6).toString('hex')}`;
const FREE_MARKER = `FREE-BODY-${randomBytes(6).toString('hex')}`;

// ---------------------------------------------------------------------------
// Unit: cookie-authenticated mutation CSRF in proxy (Requirement 29.1, 29.2)
// ---------------------------------------------------------------------------

const CSRF_ENV = ['CMS_MODE', 'PAYLOAD_CSRF_ORIGINS', 'CMS_PUBLIC_URL', 'NEXT_PUBLIC_SITE_URL', 'TRUST_PROXY_HEADERS', 'TRUST_PROXY'] as const;

describe('proxy cookie-mutation CSRF', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of CSRF_ENV) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of CSRF_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const call = (method: string, headers: Record<string, string>, url = 'http://cms.local:3000/api/posts') =>
    proxy(new NextRequest(url, { method, headers }));
  const cookie = { cookie: 'payload-token=abc.def.ghi' };
  const passed = (res: Response) => res.headers.get('x-middleware-next') === '1';

  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('%s with cookie auth and an untrusted Origin gets 403 no-store', (method) => {
    const res = call(method, { ...cookie, origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects a cross-site Sec-Fetch-Site even without an Origin', () => {
    const res = call('POST', { ...cookie, 'sec-fetch-site': 'cross-site' });
    expect(res.status).toBe(403);
  });

  it('trusts the request own host, CMS_PUBLIC_URL, NEXT_PUBLIC_SITE_URL and PAYLOAD_CSRF_ORIGINS', () => {
    expect(passed(call('POST', { ...cookie, origin: 'http://cms.local:3000' }))).toBe(true);
    process.env.CMS_PUBLIC_URL = 'https://cms.example.com/';
    expect(passed(call('POST', { ...cookie, origin: 'https://cms.example.com' }))).toBe(true);
    process.env.NEXT_PUBLIC_SITE_URL = 'https://www.example.com';
    expect(passed(call('DELETE', { ...cookie, origin: 'https://www.example.com' }))).toBe(true);
    process.env.PAYLOAD_CSRF_ORIGINS = 'https://a.example, https://b.example';
    expect(passed(call('PUT', { ...cookie, origin: 'https://b.example' }))).toBe(true);
    expect(call('PUT', { ...cookie, origin: 'https://c.example' }).status).toBe(403);
  });

  it('ignores x-forwarded-host and x-forwarded-proto unless TRUST_PROXY_HEADERS is exactly true', () => {
    const spoof = {
      ...cookie,
      origin: 'https://evil.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'https',
    };
    expect(call('POST', spoof).status).toBe(403);
    process.env.TRUST_PROXY_HEADERS = '1';
    expect(call('POST', spoof).status).toBe(403);
    process.env.TRUST_PROXY_HEADERS = 'true';
    expect(passed(call('POST', spoof))).toBe(true);
  });

  it('also trusts forwarded headers when TRUST_PROXY is exactly true', () => {
    const spoof = {
      ...cookie,
      origin: 'https://evil.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'https',
    };
    process.env.TRUST_PROXY = '1';
    expect(call('POST', spoof).status).toBe(403);
    process.env.TRUST_PROXY = 'true';
    expect(passed(call('POST', spoof))).toBe(true);
  });

  it('does not gate safe methods or requests without a payload-token cookie', () => {
    expect(passed(call('GET', { ...cookie, origin: 'https://evil.example' }))).toBe(true);
    expect(passed(call('POST', { origin: 'https://evil.example', authorization: 'JWT x.y.z' }))).toBe(true);
    expect(passed(call('POST', { cookie: 'theme=dark', origin: 'https://evil.example' }))).toBe(true);
  });

  it('keeps CMS_MODE blocking ahead of the CSRF check', () => {
    process.env.CMS_MODE = 'headless';
    const res = call('POST', { ...cookie, origin: 'https://evil.example' }, 'http://cms.local:3000/blog/post-1');
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Live harness
// ---------------------------------------------------------------------------

const children = new Set<ChildProcess>();
const tempDirs: string[] = [];
const exitHooks = () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
};
process.once('exit', exitHooks);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Local stand-in for the Gateway purge endpoint so published seed posts can commit under NODE_ENV=production. */
async function startPurgeSink(): Promise<http.Server> {
  const sink = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200).end();
  });
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const { port } = sink.address() as net.AddressInfo;
  process.env.GATEWAY_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_HMAC_SECRET = randomBytes(32).toString('hex');
  return sink;
}

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...extra };
}

function runToCompletion(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let output = '';
    child.stdout.on('data', (d) => (output += String(d)));
    child.stderr.on('data', (d) => (output += String(d)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ code, output });
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

function newestMtime(target: string): number {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of fs.readdirSync(target)) newest = Math.max(newest, newestMtime(path.join(target, entry)));
  return newest;
}

function buildIsFresh(): boolean {
  if (!fs.existsSync(SERVER_JS)) return false;
  const builtAt = fs.statSync(SERVER_JS).mtimeMs;
  const inputs = ['src', 'migrations', 'next.config.ts', 'package.json'].map((p) => path.join(CMS_DIR, p));
  return inputs.every((p) => newestMtime(p) <= builtAt);
}

/** Builds once per source state. Both live suites share the lock so they never rebuild under a running server. */
async function ensureStandaloneBuild(): Promise<void> {
  const lock = path.join(os.tmpdir(), 'sartham-cms-gate-build.lock');
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 15 * 60_000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* lock vanished */
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for the shared build lock.');
      await sleep(500);
    }
  }
  try {
    if (!buildIsFresh()) {
      const buildDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-gate-build-'));
      tempDirs.push(buildDataDir);
      const result = await runToCompletion(
        'pnpm',
        ['--filter', 'cms', 'build'],
        REPO_ROOT,
        baseEnv({ PAYLOAD_SECRET: randomBytes(32).toString('hex'), CMS_DATA_DIR: buildDataDir, DB_DRIVER: 'sqlite' }),
        10 * 60_000,
      );
      if (result.code !== 0) throw new Error(`next build failed (${result.code}):\n${result.output.slice(-4000)}`);
    }
    const staticSrc = path.join(CMS_DIR, '.next', 'static');
    fs.cpSync(staticSrc, path.join(STANDALONE_DIR, 'apps', 'cms', '.next', 'static'), { recursive: true });
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function scanForbidden(root: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (/^(data|starters|spikes)$/.test(entry.name) || entry.name.startsWith('.env')) {
        hits.push(path.relative(root, full));
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(root);
  return hits;
}

interface Server {
  child: ChildProcess;
  port: number;
  url: string;
  logs: () => string;
}

async function startServer(env: Record<string, string>): Promise<Server> {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.dirname(SERVER_JS),
    env: baseEnv({ ...env, PORT: String(port), HOSTNAME: '127.0.0.1', NODE_ENV: 'production' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout?.on('data', (d) => (output += String(d)));
  child.stderr?.on('data', (d) => (output += String(d)));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${output.slice(-3000)}`);
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.status === 200) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      await stopChild(child);
      throw new Error(`server did not become healthy:\n${output.slice(-3000)}`);
    }
    await sleep(250);
  }
  return { child, port, url, logs: () => output };
}

// ---------------------------------------------------------------------------
// Live gate
// ---------------------------------------------------------------------------

describe('live gate: standalone build, SSR purity, CMS_MODE matrix', () => {
  let dataDir = '';
  let secret = '';
  let purgeSink: http.Server | undefined;

  const serverEnv = (mode?: string): Record<string, string> => ({
    PAYLOAD_SECRET: secret,
    CMS_DATA_DIR: dataDir,
    DB_DRIVER: 'sqlite',
    WORKER_INDEX: '0',
    WORKER_TOTAL: '1',
    ...(mode ? { CMS_MODE: mode } : {}),
  });

  beforeAll(async () => {
    secret = randomBytes(32).toString('hex');
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-gate-mode-')));
    tempDirs.push(dataDir);

    // Provision the temp database and seed content in this process with the same ephemeral settings.
    Object.assign(process.env, { PAYLOAD_SECRET: secret, CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite' });
    purgeSink = await startPurgeSink();
    const { runMigrations } = await import('@/db/migrations');
    await runMigrations();
    await seed();
    await ensureStandaloneBuild();
  }, 15 * 60_000);

  async function seed(): Promise<void> {
    const previousEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production'; // no dev schema push on a migrated DB
    try {
      const { getPayload } = await import('payload');
      const { default: config } = await import('@/payload.config');
      const payload = await getPayload({ config });
      const author = await payload.create({
        collection: 'users',
        data: { email: 'author@example.test', password: randomBytes(12).toString('hex'), roles: ['editor'], name: 'Author' },
        overrideAccess: true,
      });
      const body = (text: string) => ({
        root: {
          type: 'root',
          format: '' as const,
          indent: 0,
          version: 1,
          direction: null,
          children: [
            {
              type: 'paragraph',
              format: '',
              indent: 0,
              version: 1,
              direction: null,
              children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }],
            },
          ],
        },
      });
      for (const [slug, isPaid, text] of [
        ['welcome', false, FREE_MARKER],
        ['members-only', true, PAID_MARKER],
      ] as const) {
        await payload.create({
          collection: 'posts',
          data: { title: slug, slug, isPaid, content: body(text), author: author.id, _status: 'published' },
          overrideAccess: true,
        });
      }
      await payload.destroy();
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = previousEnv;
    }
  }

  afterAll(async () => {
    await Promise.all([...children].map(stopChild));
    await new Promise<void>((resolve) => (purgeSink ? purgeSink.close(() => resolve()) : resolve()));
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('emits .next/standalone with zero data, starters, spikes and .env entries', () => {
    expect(fs.existsSync(SERVER_JS)).toBe(true);
    expect(scanForbidden(STANDALONE_DIR)).toEqual([]);
  });

  it('serves /api/health, / and every referenced /_next/static asset with 200; / is anonymous-pure', async () => {
    const server = await startServer(serverEnv('visual'));
    try {
      expect((await fetch(`${server.url}/api/health`)).status).toBe(200);

      const home = await fetch(`${server.url}/`);
      expect(home.status).toBe(200);
      const html = await home.text();

      const assets = [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map((m) => m[1]);
      expect(assets.length).toBeGreaterThan(0);
      for (const asset of new Set(assets)) {
        const res = await fetch(`${server.url}${asset}`);
        expect(res.status, asset).toBe(200);
        await res.arrayBuffer();
      }

      const rsc = await fetch(`${server.url}/`, { headers: { RSC: '1', Accept: 'text/x-component' } });
      const rscBody = await rsc.text();

      for (const res of [home, rsc]) {
        expect(res.headers.get('set-cookie')).toBeNull();
        for (const name of res.headers.keys()) {
          expect(name).not.toMatch(/^(x-user|x-payload|x-auth|x-member|x-forwarded-user)/i);
        }
      }
      for (const text of [html, rscBody]) {
        expect(text).not.toMatch(/@payloadcms|payloadcms|payload-admin|payload-token/i);
        expect(text).not.toContain(PAID_MARKER);
      }
      for (const asset of assets) expect(asset).not.toMatch(/payload|admin/i);

      const posts = await (await fetch(`${server.url}/api/posts?depth=1&limit=50`)).text();
      expect(posts).not.toContain(PAID_MARKER);
    } finally {
      await stopChild(server.child);
    }
  }, 180_000);

  it.each([
    ['headless', 404, 404],
    ['studio', 404, 404],
    ['visual', 200, null],
  ] as const)('CMS_MODE=%s live matrix', async (mode, homeStatus, welcomeStatus) => {
    const server = await startServer(serverEnv(mode));
    try {
      const status = async (p: string) => (await fetch(`${server.url}${p}`, { redirect: 'manual' })).status;
      expect(await status('/')).toBe(homeStatus);
      if (welcomeStatus !== null) expect(await status('/posts/welcome')).toBe(welcomeStatus);

      const admin = await status('/admin');
      expect(admin).not.toBe(404);
      expect(admin).toBeLessThan(500);

      const api = await fetch(`${server.url}/api/posts`);
      expect(api.status).toBe(200);
      const apiBody = await api.text();
      expect(apiBody).toContain(FREE_MARKER);
      expect(apiBody).not.toContain(PAID_MARKER);

      expect(await status('/api/health')).toBe(200);
    } finally {
      await stopChild(server.child);
    }
  }, 180_000);

  it('leaves no live child processes', async () => {
    await Promise.all([...children].map(stopChild));
    for (const child of children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
  });
});
