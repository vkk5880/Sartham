/**
 * Task 1.5.8 gate (part 2): two real workers sharing one SQLite DB and one PAYLOAD_SECRET,
 * cross-worker JWT/cookie auth, forged/expired/tampered tokens, cookie CSRF, Local API RBAC
 * and nested Posts.author privacy. Node `fetch` only. Never touches `data/cms.db`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const CMS_DIR = path.resolve(here, '..');
const REPO_ROOT = path.resolve(CMS_DIR, '../..');
const STANDALONE_DIR = path.join(CMS_DIR, '.next', 'standalone');
const SERVER_JS = path.join(STANDALONE_DIR, 'apps', 'cms', 'server.js');

const children = new Set<ChildProcess>();
const tempDirs: string[] = [];
process.once('exit', () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
});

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

/** Shares one lock with cms_mode.test.ts so neither suite rebuilds under the other's running servers. */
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
      await new Promise<void>((resolve, reject) => {
        const child = spawn('pnpm', ['--filter', 'cms', 'build'], {
          cwd: REPO_ROOT,
          env: baseEnv({ PAYLOAD_SECRET: randomBytes(32).toString('hex'), CMS_DATA_DIR: buildDataDir, DB_DRIVER: 'sqlite' }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.add(child);
        let output = '';
        child.stdout.on('data', (d) => (output += String(d)));
        child.stderr.on('data', (d) => (output += String(d)));
        const timer = setTimeout(() => child.kill('SIGKILL'), 10 * 60_000);
        child.once('close', (code) => {
          clearTimeout(timer);
          children.delete(child);
          if (code === 0) resolve();
          else reject(new Error(`next build failed (${code}):\n${output.slice(-4000)}`));
        });
      });
    }
    fs.cpSync(path.join(CMS_DIR, '.next', 'static'), path.join(STANDALONE_DIR, 'apps', 'cms', '.next', 'static'), {
      recursive: true,
    });
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

interface Worker {
  child: ChildProcess;
  url: string;
}

async function startWorker(env: Record<string, string>, index: number): Promise<Worker> {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: path.dirname(SERVER_JS),
    env: baseEnv({
      ...env,
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NODE_ENV: 'production',
      WORKER_INDEX: String(index),
      WORKER_TOTAL: '2',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout?.on('data', (d) => (output += String(d)));
  child.stderr?.on('data', (d) => (output += String(d)));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`worker exited early (${child.exitCode}):\n${output.slice(-3000)}`);
    try {
      if ((await fetch(`${url}/api/health`)).status === 200) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      await stopChild(child);
      throw new Error(`worker did not become healthy:\n${output.slice(-3000)}`);
    }
    await sleep(250);
  }
  return { child, url };
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [h, p] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString()),
  };
}

function signJwt(header: object, payload: object, key: string): string {
  const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

// ---------------------------------------------------------------------------

describe('cross-worker auth, CSRF and Local API RBAC gate', () => {
  const secret = randomBytes(32).toString('hex');
  const passwords = {
    superadmin: randomBytes(12).toString('hex'),
    editor: randomBytes(12).toString('hex'),
    member: randomBytes(12).toString('hex'),
  };
  const emails = {
    superadmin: 'root@example.test',
    editor: 'editor@example.test',
    member: 'member@example.test',
  };
  let dataDir = '';
  let a: Worker;
  let b: Worker;
  let payload: import('payload').Payload;
  let memberUser: { id: string | number; collection: 'users' } & Record<string, unknown>;
  let authorId: number;
  let purgeSink: http.Server | undefined;

  beforeAll(async () => {
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-gate-auth-')));
    tempDirs.push(dataDir);
    Object.assign(process.env, { PAYLOAD_SECRET: secret, CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite' });
    delete process.env.CMS_MODE;

    purgeSink = await startPurgeSink();
    const { runMigrations } = await import('@/db/migrations');
    await runMigrations();

    // Local API in this process. NODE_ENV=production keeps Payload from pushing a dev schema over the migrated DB.
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const { getPayload } = await import('payload');
    const { default: config } = await import('@/payload.config');
    payload = await getPayload({ config });

    const created: Record<string, { id: string | number }> = {};
    for (const role of ['superadmin', 'editor', 'member'] as const) {
      created[role] = await payload.create({
        collection: 'users',
        data: { email: emails[role], password: passwords[role], roles: [role], name: role },
        overrideAccess: true,
      });
    }
    authorId = created.editor.id as number;
    memberUser = { ...(created.member as object), collection: 'users' } as typeof memberUser;
    for (const [slug, isPaid] of [
      ['welcome', false],
      ['members-only', true],
    ] as const) {
      await payload.create({
        collection: 'posts',
        data: { title: slug, slug, isPaid, author: authorId, _status: 'published' },
        overrideAccess: true,
      });
    }

    await ensureStandaloneBuild();
    const env = { PAYLOAD_SECRET: secret, CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite' };
    a = await startWorker(env, 0);
    b = await startWorker(env, 1);
  }, 15 * 60_000);

  afterAll(async () => {
    await Promise.all([...children].map(stopChild));
    await payload?.destroy().catch(() => undefined);
    await new Promise<void>((resolve) => (purgeSink ? purgeSink.close(() => resolve()) : resolve()));
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function login(role: keyof typeof emails, worker: Worker = a) {
    const res = await fetch(`${worker.url}/api/users/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: emails[role], password: passwords[role] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string };
    return { token: body.token, setCookie: res.headers.get('set-cookie') ?? '' };
  }

  it('login on A sets an HttpOnly SameSite payload-token cookie', async () => {
    const { token, setCookie } = await login('editor');
    expect(token.split('.')).toHaveLength(3);
    expect(setCookie).toMatch(/payload-token=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
  });

  it('authenticates the same token on B as Authorization: JWT and as the payload-token cookie', async () => {
    const { token } = await login('editor');
    for (const headers of [{ authorization: `JWT ${token}` }, { cookie: `payload-token=${token}` }] as Array<Record<string, string>>) {
      const res = await fetch(`${b.url}/api/users/me`, { headers });
      expect(res.status).toBe(200);
      const me = (await res.json()) as { user: { email: string; roles: string[] } | null };
      expect(me.user?.email).toBe(emails.editor);
      expect(me.user?.roles).toEqual(['editor']);
    }
  });

  it('rejects forged, expired and role-tampered JWTs on B', async () => {
    const { token } = await login('member');
    const { header, payload: claims } = decodeJwt(token);
    const key = createHash('sha256').update(secret).digest('hex').slice(0, 32);
    const [h, p, s] = token.split('.');

    const forged = signJwt(header, claims, 'f'.repeat(32));
    const expired = signJwt(header, { ...claims, iat: 1, exp: Math.floor(Date.now() / 1000) - 3600 }, key);
    const tamperedClaims = b64url(JSON.stringify({ ...claims, roles: ['superadmin'] }));
    const tampered = `${h}.${tamperedClaims}.${s}`;
    expect(p).not.toBe(tamperedClaims);

    for (const [label, bad] of [
      ['forged', forged],
      ['expired', expired],
      ['role-tampered', tampered],
    ] as const) {
      for (const headers of [{ authorization: `JWT ${bad}` }, { cookie: `payload-token=${bad}` }] as Array<Record<string, string>>) {
        const me = await fetch(`${b.url}/api/users/me`, { headers });
        const body = (await me.json()) as { user?: unknown };
        expect(body.user ?? null, `${label} /me`).toBeNull();

        // Writes go to A: under SQLite only the primary writer (WORKER_INDEX 0) admits writes, and B
        // answers every write with 503 NON_PRIMARY_WRITER before auth runs (task 1.6.1).
        const write = await fetch(`${a.url}/api/posts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ title: label, slug: `${label}-${randomBytes(3).toString('hex')}` }),
        });
        expect([401, 403], `${label} write`).toContain(write.status);
      }
    }
  });

  it('rejects a cookie-authenticated write with a mismatched Origin and accepts a matching one', async () => {
    const { token } = await login('editor');
    const post = (worker: Worker, origin: string | null, extra: Record<string, string> = {}) =>
      fetch(`${worker.url}/api/posts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `payload-token=${token}`,
          ...(origin ? { origin } : {}),
          ...extra,
        },
        body: JSON.stringify({ title: 'csrf', slug: `csrf-${randomBytes(4).toString('hex')}` }),
      });

    const bad = await post(b, 'https://evil.example');
    expect(bad.status).toBe(403);
    expect(bad.headers.get('cache-control')).toBe('no-store');

    const spoofed = await post(b, 'https://evil.example', { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' });
    expect(spoofed.status).toBe(403);

    // The accepted write targets the primary writer A (B is a secondary SQLite worker, see 1.6.1).
    expect((await post(a, a.url)).status).toBe(201);
  });

  it('Local API: member is denied Pages and Posts writes with overrideAccess:false, allowed with true', async () => {
    const slug = () => `local-${randomBytes(4).toString('hex')}`;
    await expect(
      payload.create({ collection: 'posts', data: { title: 't', slug: slug() }, user: memberUser, overrideAccess: false }),
    ).rejects.toThrow();
    await expect(
      payload.create({ collection: 'pages', data: { title: 't', slug: slug() }, user: memberUser, overrideAccess: false }),
    ).rejects.toThrow();

    const post = await payload.create({ collection: 'posts', data: { title: 't', slug: slug() }, overrideAccess: true });
    const page = await payload.create({ collection: 'pages', data: { title: 't', slug: slug() }, overrideAccess: true });
    expect(post.id).toBeDefined();
    expect(page.id).toBeDefined();
  });

  it('never exposes author.email or author.roles to anonymous or member callers (REST and Local API)', async () => {
    const { token } = await login('member');
    const leaks = (value: unknown): boolean => {
      const text = JSON.stringify(value);
      return text.includes(emails.editor) || /"roles"/.test(text) || /"email"/.test(text);
    };

    for (const headers of [{}, { authorization: `JWT ${token}` }] as Array<Record<string, string>>) {
      const res = await fetch(`${b.url}/api/posts?depth=2&limit=50`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { docs: Array<{ author?: unknown }> };
      expect(body.docs.length).toBeGreaterThan(0);
      expect(leaks(body.docs.map((d) => d.author))).toBe(false);
    }

    for (const user of [undefined, memberUser]) {
      const result = await payload.find({ collection: 'posts', depth: 2, limit: 50, user, overrideAccess: false });
      expect(result.docs.length).toBeGreaterThan(0);
      expect(leaks(result.docs.map((d) => d.author))).toBe(false);
    }
  });

  it('terminates both workers with no orphans', async () => {
    const pids = [a.child.pid, b.child.pid].filter((pid): pid is number => typeof pid === 'number');
    await Promise.all([stopChild(a.child), stopChild(b.child)]);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });
});
