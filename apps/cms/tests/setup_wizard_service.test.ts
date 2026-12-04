import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { getBootstrapTokenPath, getOrCreateBootstrapToken } from '@/lib/setup/bootstrapToken';
import { getInstalledLockPath, getSetupMutexPath, resetInstalledLockCacheForTests, SetupAlreadyInstalledError, SetupInProgressError } from '@/lib/setup/lockfile';
import {
  SETUP_STATE_KV_KEY,
  SetupBootstrapTokenError,
  executeFirstBootSetup,
  getSetupStatus,
  readDbSetupState,
  recordSetupReplayBlocked,
} from '@/lib/setup/wizard';

let h: PayloadHarness;
let token: string;
const purgeBodies: Array<Record<string, unknown>> = [];
const saved = {
  url: process.env.GATEWAY_INTERNAL_URL,
  secret: process.env.INTERNAL_HMAC_SECRET,
  envToken: process.env.SETUP_BOOTSTRAP_TOKEN,
};

const PASSWORD = 'Str0ng!Passphrase';

const body = (overrides: Record<string, unknown> = {}) => ({
  adminName: 'Root Admin',
  adminEmail: 'Root@Example.com',
  adminPassword: PASSWORD,
  bootstrapToken: token,
  siteName: 'Northstar',
  tagline: 'Agency',
  archetype: 'business-agency',
  ...overrides,
});

beforeAll(async () => {
  delete process.env.SETUP_BOOTSTRAP_TOKEN;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  process.env.GATEWAY_INTERNAL_URL = 'http://127.0.0.1:9';
  process.env.INTERNAL_HMAC_SECRET = 's'.repeat(48);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      purgeBodies.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }),
  );
  h = await bootPayload('cms-m6-wizard-');
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of [
    ['GATEWAY_INTERNAL_URL', saved.url],
    ['INTERNAL_HMAC_SECRET', saved.secret],
    ['SETUP_BOOTSTRAP_TOKEN', saved.envToken],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await h?.cleanup();
});

const count = async (collection: string, where?: unknown) =>
  (await h.payload.count({ collection, overrideAccess: true, ...(where ? { where } : {}) })).totalDocs;

async function setRawState(data: Record<string, unknown>) {
  await h.payload.kv.set(SETUP_STATE_KV_KEY, data);
}

describe('first-boot orchestrator (sequential lifecycle on one SQLite DB)', () => {
  it('reports uninstalled and creates a bootstrap token', async () => {
    expect(await getSetupStatus({ payload: h.payload })).toEqual({ installed: false, requiresBootstrapToken: true });
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(true);
    token = await getOrCreateBootstrapToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects invalid input with ZodError and bad tokens before any lock or DB write', async () => {
    await expect(executeFirstBootSetup({ payload: h.payload, input: body({ adminPassword: 'weak' }) })).rejects.toBeInstanceOf(ZodError);
    for (const bad of ['wrong-token', ' ']) {
      const attempt = executeFirstBootSetup({ payload: h.payload, input: body({ bootstrapToken: bad }) });
      await expect(attempt).rejects.toSatisfy((e: unknown) => e instanceof SetupBootstrapTokenError || e instanceof ZodError);
    }
    await expect(executeFirstBootSetup({ payload: h.payload, input: body({ bootstrapToken: 'x'.repeat(64) }) })).rejects.toMatchObject({
      status: 403,
      code: 'INVALID_BOOTSTRAP_TOKEN',
    });
    expect(fs.existsSync(getSetupMutexPath())).toBe(false);
    expect(await readDbSetupState(h.payload)).toBeNull();
    expect(await count('users')).toBe(0);
  });

  it('refuses while another host holds a fresh in_progress claim', async () => {
    const now = new Date().toISOString();
    await setRawState({ state: 'in_progress', claimToken: 'other-host', claimedAt: now, updatedAt: now });
    await expect(executeFirstBootSetup({ payload: h.payload, input: body() })).rejects.toBeInstanceOf(SetupInProgressError);
    expect(fs.existsSync(getSetupMutexPath())).toBe(false);
  });

  it('reclaims a stale claim, rolls back on failure, resets to fresh and keeps the token', async () => {
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await setRawState({ state: 'in_progress', claimToken: 'dead-host', claimedAt: old, updatedAt: old });
    const original = h.payload.create.bind(h.payload);
    const spy = vi.spyOn(h.payload, 'create').mockImplementation(async (args: any) => {
      if (args.collection === 'audit-logs') throw new Error('injected failure');
      return original(args);
    });
    const before = purgeBodies.length;
    try {
      await expect(executeFirstBootSetup({ payload: h.payload, input: body() })).rejects.toThrow('injected failure');
    } finally {
      spy.mockRestore();
    }
    expect(await count('users')).toBe(0);
    expect(await count('pages')).toBe(0);
    expect(await count('forms')).toBe(0);
    expect((await readDbSetupState(h.payload))?.state).toBe('fresh');
    expect(fs.existsSync(getInstalledLockPath())).toBe(false);
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(true);
    expect(fs.existsSync(getSetupMutexPath())).toBe(false);
    expect(purgeBodies.length).toBe(before);
  }, 60_000);

  it('lets exactly one of two concurrent setups win', async () => {
    const results = await Promise.allSettled([
      executeFirstBootSetup({ payload: h.payload, input: body(), ipAddress: '203.0.113.5' }),
      executeFirstBootSetup({ payload: h.payload, input: body(), ipAddress: '203.0.113.5' }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.reason).toSatisfy((e: unknown) => e instanceof SetupInProgressError || e instanceof SetupAlreadyInstalledError);
    expect(await count('users')).toBe(1);

    const result = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof executeFirstBootSetup>>>).value;
    expect(result).toMatchObject({
      ok: true,
      installed: true,
      version: 1,
      archetype: 'business-agency',
      presetId: 'minimal-saas',
      siteName: 'Northstar',
      redirectTo: '/',
    });
    expect(result.seededCounts.pages).toBe(3);
    const serialized = JSON.stringify(result);
    for (const forbidden of [PASSWORD, token, 'adminId', 'adminUserId', 'adminPassword', 'bootstrapToken']) {
      expect(serialized).not.toContain(forbidden);
    }
  }, 60_000);

  it('committed the superadmin, the seed, the audit record and the installed state, then ran post-commit steps', async () => {
    const users = await h.payload.find({ collection: 'users', overrideAccess: true, showHiddenFields: true });
    expect(users.docs[0].roles).toEqual(['superadmin']);
    expect(users.docs[0].email).toBe('root@example.com');
    expect(await count('pages')).toBe(3);
    expect(await count('forms')).toBe(1);

    const state = await readDbSetupState(h.payload);
    expect(state?.state).toBe('installed');
    expect(state?.metadata?.archetype).toBe('business-agency');

    const marker = JSON.parse(fs.readFileSync(getInstalledLockPath(), 'utf8'));
    expect(marker).toMatchObject({ version: 1, archetype: 'business-agency', siteName: 'Northstar' });
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(false);

    const logs = await h.payload.find({ collection: 'audit-logs', overrideAccess: true, where: { entityCollection: { equals: 'setup' } } });
    const completed = logs.docs.find((d: any) => d.diffJson?.event === 'first_boot_setup_completed');
    expect(completed).toBeTruthy();
    expect(completed.actorId).toBe('system:first-boot-setup');
    expect(completed.ipAddress).toBe('203.0.113.5');
    const stored = JSON.stringify(logs.docs) + JSON.stringify(marker) + JSON.stringify(state);
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(token);
    expect(stored).not.toMatch(/adminUserId|adminId/);

    expect(purgeBodies).toEqual([{ mode: 'version_bump', paths: [], reason: 'setup_completed', reloadRoutes: true }]);
  });

  it('locks every later attempt', async () => {
    await expect(executeFirstBootSetup({ payload: h.payload, input: body() })).rejects.toBeInstanceOf(SetupAlreadyInstalledError);
    const status = await getSetupStatus({ payload: h.payload });
    expect(status).toMatchObject({ installed: true, requiresBootstrapToken: false, metadata: { archetype: 'business-agency' } });
  });

  it('repairs a missing .installed from the DB state without reseeding', async () => {
    fs.rmSync(getInstalledLockPath());
    resetInstalledLockCacheForTests(); // marker removed behind the in-memory latch
    const pages = await count('pages');
    const status = await getSetupStatus({ payload: h.payload });
    expect(status.installed).toBe(true);
    expect(fs.existsSync(getInstalledLockPath())).toBe(true);
    expect((fs.statSync(getInstalledLockPath()).mode & 0o777).toString(8)).toBe(process.platform === 'win32' ? expect.any(String) : '600');
    expect(await count('pages')).toBe(pages);
  });

  it('records an immutable setup_replay_blocked audit entry', async () => {
    await recordSetupReplayBlocked({ payload: h.payload, ipAddress: '198.51.100.7' });
    const logs = await h.payload.find({ collection: 'audit-logs', overrideAccess: true, where: { ipAddress: { equals: '198.51.100.7' } } });
    expect(logs.docs).toHaveLength(1);
    expect(logs.docs[0]).toMatchObject({ actorId: 'anonymous', documentId: 'setup', diffJson: { event: 'setup_replay_blocked', status: 403 } });
    await expect(
      h.payload.update({ collection: 'audit-logs', id: logs.docs[0].id, data: { ipAddress: 'x' }, overrideAccess: true }),
    ).rejects.toBeTruthy();
  });

  it('treats a DB with users but no setup record as installed', async () => {
    await h.payload.kv.delete(SETUP_STATE_KV_KEY);
    fs.rmSync(getInstalledLockPath());
    resetInstalledLockCacheForTests(); // marker removed behind the in-memory latch
    const status = await getSetupStatus({ payload: h.payload });
    expect(status).toMatchObject({ installed: true, requiresBootstrapToken: false, metadata: { siteName: 'Northstar' } });
    // The token was consumed by the first setup. Validation now runs before the DB state check, so mint a fresh one.
    const fresh = await getOrCreateBootstrapToken();
    await expect(executeFirstBootSetup({ payload: h.payload, input: body({ bootstrapToken: fresh }) })).rejects.toBeInstanceOf(SetupAlreadyInstalledError);
    expect(await count('users')).toBe(1);
  });

  it('keeps the orchestrator free of HTTP objects and secret logging', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/setup/wizard.ts'), 'utf8');
    expect(source).not.toMatch(/NextRequest|NextResponse|next\/server/);
    expect(source).not.toMatch(/console\.\w+\([^)]*(adminPassword|bootstrapToken)/);
  });
});
