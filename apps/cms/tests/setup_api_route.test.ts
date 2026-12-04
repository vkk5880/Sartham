import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

// Test-only seams around the real orchestrator: each case can swap one function, the default is the real one.
const seams = vi.hoisted(() => ({
  execute: null as null | ((...args: unknown[]) => Promise<unknown>),
  replay: null as null | ((...args: unknown[]) => Promise<void>),
}));
vi.mock('@/lib/setup/wizard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/setup/wizard')>();
  return {
    ...actual,
    executeFirstBootSetup: (...args: Parameters<typeof actual.executeFirstBootSetup>) =>
      seams.execute ? seams.execute(...args) : actual.executeFirstBootSetup(...args),
    recordSetupReplayBlocked: (...args: Parameters<typeof actual.recordSetupReplayBlocked>) =>
      seams.replay ? seams.replay(...args) : actual.recordSetupReplayBlocked(...args),
  };
});

let h: PayloadHarness;
let route: typeof import('@/app/api/setup/route');
let token: string;
let ipSeq = 0;
const PASSWORD = 'Str0ng!Passphrase';
const ORIGIN = 'http://localhost:3000';
const savedTrust = process.env.TRUST_PROXY;

beforeAll(async () => {
  delete process.env.SETUP_BOOTSTRAP_TOKEN;
  delete process.env.GATEWAY_INTERNAL_URL;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  h = await bootPayload('cms-m6-api-');
  route = await import('@/app/api/setup/route');
  const { getOrCreateBootstrapToken } = await import('@/lib/setup/bootstrapToken');
  token = await getOrCreateBootstrapToken();
  process.env.TRUST_PROXY = 'true';
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  if (savedTrust === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = savedTrust;
  await h?.cleanup();
});

afterEach(() => {
  seams.execute = null;
  seams.replay = null;
});

const validBody = (overrides: Record<string, unknown> = {}) => ({
  adminName: 'Root Admin',
  adminEmail: 'root@example.com',
  adminPassword: PASSWORD,
  bootstrapToken: token,
  siteName: 'Northstar',
  archetype: 'business-agency',
  ...overrides,
});

function post(body: unknown, headers: Record<string, string> = {}, ip = `198.51.100.${++ipSeq}`) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest(`${ORIGIN}/api/setup`, {
    method: 'POST',
    body: raw,
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip, ...headers },
  });
}

const get = (ip = `192.0.2.${++ipSeq}`) =>
  new NextRequest(`${ORIGIN}/api/setup`, { method: 'GET', headers: { 'x-forwarded-for': ip } });

async function call(fn: () => Promise<Response>) {
  const res = await fn();
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const text = await res.text();
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain(token);
  expect(text).not.toMatch(/adminUserId|"adminId"|cms\.db|stack/);
  return { res, body: text ? JSON.parse(text) : null };
}

describe('/api/setup before install', () => {
  it('exports force-dynamic', () => {
    expect(route.dynamic).toBe('force-dynamic');
  });

  it('GET returns the uninstalled status', async () => {
    const { res, body } = await call(() => route.GET(get()));
    expect(res.status).toBe(200);
    expect(body).toEqual({ installed: false, requiresBootstrapToken: true });
  });

  it('GET fails closed with 503 on a corrupt marker', async () => {
    const { getInstalledLockPath, resetInstalledLockCacheForTests } = await import('@/lib/setup/lockfile');
    fs.writeFileSync(getInstalledLockPath(), '{corrupt');
    resetInstalledLockCacheForTests(); // the marker is changed behind the in-memory latch
    try {
      const { res } = await call(() => route.GET(get()));
      expect(res.status).toBe(503);
      const { res: postRes } = await call(() => route.POST(post(validBody())));
      expect(postRes.status).toBe(503);
    } finally {
      fs.rmSync(getInstalledLockPath());
      resetInstalledLockCacheForTests();
    }
  });

  it('rejects cross-site requests with 403', async () => {
    const crossSite: Array<Record<string, string>> = [
      { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' },
      { referer: 'https://evil.test/page' },
    ];
    for (const headers of crossSite) {
      const { res } = await call(() => route.POST(post(validBody(), headers)));
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
  });

  it('trusts the public origin from NEXT_PUBLIC_SERVER_URL and RENDER_EXTERNAL_URL', async () => {
    const saved = { next: process.env.NEXT_PUBLIC_SERVER_URL, render: process.env.RENDER_EXTERNAL_URL };
    try {
      for (const [key, url] of [['NEXT_PUBLIC_SERVER_URL', 'https://cms.example.org'], ['RENDER_EXTERNAL_URL', 'https://sartham.onrender.com']] as const) {
        delete process.env.NEXT_PUBLIC_SERVER_URL;
        delete process.env.RENDER_EXTERNAL_URL;
        process.env[key] = url;
        // 415 proves the origin check passed: it runs before the content-type check.
        const ok = await call(() => route.POST(post(validBody(), { origin: url, 'content-type': 'text/plain' })));
        expect(ok.res.status, key).toBe(415);
        const bad = await call(() => route.POST(post(validBody(), { origin: 'https://evil.test', 'content-type': 'text/plain' })));
        expect(bad.res.status, key).toBe(403);
      }
    } finally {
      if (saved.next === undefined) delete process.env.NEXT_PUBLIC_SERVER_URL;
      else process.env.NEXT_PUBLIC_SERVER_URL = saved.next;
      if (saved.render === undefined) delete process.env.RENDER_EXTERNAL_URL;
      else process.env.RENDER_EXTERNAL_URL = saved.render;
    }
  });

  it('requires application/json with 415', async () => {
    for (const type of ['text/plain', 'multipart/form-data; boundary=x']) {
      const { res } = await call(() => route.POST(post(validBody(), { 'content-type': type })));
      expect(res.status).toBe(415);
    }
  });

  it('caps the body at 16384 bytes with 413', async () => {
    const { res } = await call(() => route.POST(post(validBody({ siteName: 'x'.repeat(17_000) }))));
    expect(res.status).toBe(413);
  });

  it('returns 400 for malformed JSON, non-objects and weak passwords without echoing secrets', async () => {
    expect((await call(() => route.POST(post('{not json')))).res.status).toBe(400);
    expect((await call(() => route.POST(post('[1,2]')))).res.status).toBe(400);
    const { res, body } = await call(() => route.POST(post(validBody({ adminPassword: 'weakpass' }))));
    expect(res.status).toBe(400);
    expect(body.error).toBe('Validation failed');
    expect(Object.keys(body.fieldErrors)).toContain('adminPassword');
    expect(JSON.stringify(body)).not.toContain('weakpass');
    const { getInstalledLockPath } = await import('@/lib/setup/lockfile');
    expect(fs.existsSync(getInstalledLockPath())).toBe(false);
  });

  it('returns 403 for an invalid or missing token', async () => {
    expect((await call(() => route.POST(post(validBody({ bootstrapToken: 'f'.repeat(64) }))))).res.status).toBe(403);
    const { bootstrapToken: _t, ...missing } = validBody();
    void _t;
    expect((await call(() => route.POST(post(missing)))).res.status).toBe(400);
    expect((await h.payload.count({ collection: 'users', overrideAccess: true })).totalDocs).toBe(0);
  });

  it('maps in-progress, quiesce and non-primary errors', async () => {
    const { SetupInProgressError } = await import('@/lib/setup/lockfile');
    const { NonPrimaryWriterError, QuiescingError } = await import('@/lib/lifecycle/quiesce');
    seams.execute = async () => {
      throw new SetupInProgressError();
    };
    expect((await call(() => route.POST(post(validBody())))).res.status).toBe(409);
    for (const error of [new QuiescingError(), new NonPrimaryWriterError()]) {
      seams.execute = async () => {
        throw error;
      };
      const { res } = await call(() => route.POST(post(validBody())));
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('30');
    }
    seams.execute = async () => {
      throw new Error('secret path /data/cms.db leaked');
    };
    const { res, body } = await call(() => route.POST(post(validBody())));
    expect(res.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('/data');
  });

  it('rate limits by the connection key and ignores spoofed x-forwarded-for when TRUST_PROXY is off', async () => {
    process.env.TRUST_PROXY = 'false';
    const realNow = Date.now;
    const base = realNow() + 3_600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => base);
    seams.execute = async () => {
      throw new Error('should be rate limited before here');
    };
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 16; i += 1) {
        const { res } = await call(() => route.POST(post('{bad', {}, `10.0.0.${i}`)));
        statuses.push(res.status);
        if (res.status === 429) expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      }
      expect(statuses.slice(0, 15).every((s) => s === 400)).toBe(true);
      expect(statuses[15]).toBe(429);
    } finally {
      vi.mocked(Date.now).mockRestore();
      process.env.TRUST_PROXY = 'true';
    }
  });
});

describe('/api/setup install and replay lockout', () => {
  it('installs business-agency with 201 and no secrets', async () => {
    const { res, body } = await call(() => route.POST(post(validBody(), {}, '203.0.113.10')));
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ ok: true, installed: true, archetype: 'business-agency', redirectTo: '/' });
    expect(body).not.toHaveProperty('adminUserId');
    const users = await h.payload.find({ collection: 'users', overrideAccess: true });
    expect(users.docs.map((u: any) => u.roles)).toEqual([['superadmin']]);
    expect((await h.payload.count({ collection: 'pages', overrideAccess: true })).totalDocs).toBe(3);
    expect((await h.payload.count({ collection: 'forms', overrideAccess: true })).totalDocs).toBe(1);
    const { getInstalledLockPath } = await import('@/lib/setup/lockfile');
    expect(fs.existsSync(getInstalledLockPath())).toBe(true);
  }, 60_000);

  it('GET reports installed with metadata', async () => {
    const { res, body } = await call(() => route.GET(get()));
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ installed: true, requiresBootstrapToken: false, metadata: { archetype: 'business-agency', siteName: 'Northstar' } });
  });

  it('blocks a replay with 403 before reading the body and records the attempt', async () => {
    const { res, body } = await call(() => route.POST(post('{this body is never parsed', {}, '203.0.113.77')));
    expect(res.status).toBe(403);
    expect(body).toEqual({ error: 'Setup is permanently locked after installation.' });
    const logs = await h.payload.find({ collection: 'audit-logs', overrideAccess: true, where: { ipAddress: { equals: '203.0.113.77' } } });
    expect(logs.docs[0]?.diffJson).toEqual({ event: 'setup_replay_blocked', status: 403 });
  });

  it('still blocks when .installed is deleted but the superadmin exists', async () => {
    const { getInstalledLockPath } = await import('@/lib/setup/lockfile');
    fs.rmSync(getInstalledLockPath());
    const { res } = await call(() => route.POST(post(validBody(), {}, '203.0.113.78')));
    expect(res.status).toBe(403);
    expect((await h.payload.count({ collection: 'users', overrideAccess: true })).totalDocs).toBe(1);
  });

  it('returns 403 even when the replay audit write throws', async () => {
    seams.replay = async () => {
      throw new Error('audit store down');
    };
    const { res } = await call(() => route.POST(post(validBody())));
    expect(res.status).toBe(403);
  });
});
