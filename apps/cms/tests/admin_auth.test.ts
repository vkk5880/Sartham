/**
 * Task 2B.1.1 (slow, CI): real in-process Payload on a migrated temp SQLite DB.
 * A Payload login issues a `payload-token` that authenticates `requireAdminRole`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const hdr = vi.hoisted(() => ({ current: undefined as Headers | undefined }));
vi.mock('next/headers', () => ({ headers: async () => hdr.current ?? new Headers() }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'WORKER_INDEX', 'WORKER_TOTAL', 'NODE_ENV'] as const;
const env = process.env as Record<string, string | undefined>;
const saved: Record<string, string | undefined> = {};
const PASSWORD = 'Passw0rd!long-enough';

let dir = '';
let payload: any;

async function loginCookie(email: string): Promise<string> {
  const res = await payload.login({ collection: 'users', data: { email, password: PASSWORD } });
  expect(typeof res.token).toBe('string');
  return `payload-token=${res.token}`;
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = env[key];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-admin-auth-')));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'a'.repeat(40) });
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  const { runMigrations } = await import('@/db/migrations');
  await runMigrations();
  env.NODE_ENV = 'production';
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  payload = await getPayload({ config });
  for (const role of ['superadmin', 'member']) {
    await payload.create({
      collection: 'users',
      data: { email: `${role}@example.test`, password: PASSWORD, roles: [role], name: role },
      overrideAccess: true,
    });
  }
}, 120_000);

afterEach(() => {
  hdr.current = undefined;
});

afterAll(async () => {
  try {
    await payload?.db?.destroy?.();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('requireAdminRole with real payload-token cookies', () => {
  it('authenticates a superadmin login cookie', async () => {
    const { requireAdminRole } = await import('@/lib/admin/requireAdminRole');
    hdr.current = new Headers({ cookie: await loginCookie('superadmin@example.test') });
    const result = await requireAdminRole(['superadmin', 'editor'], { json: true });
    expect(result.roles).toEqual(['superadmin']);
    expect((result.user as { email: string }).email).toBe('superadmin@example.test');
  }, 60_000);

  it('rejects a member cookie with 403', async () => {
    const { requireAdminRole } = await import('@/lib/admin/requireAdminRole');
    hdr.current = new Headers({ cookie: await loginCookie('member@example.test') });
    await expect(requireAdminRole(['superadmin', 'editor'], { json: true })).rejects.toMatchObject({ status: 403 });
  }, 60_000);

  it('rejects an invalid token with 401 (json) or a login redirect (page)', async () => {
    const { requireAdminRole } = await import('@/lib/admin/requireAdminRole');
    hdr.current = new Headers({ cookie: 'payload-token=not.a.valid.jwt' });
    await expect(requireAdminRole(['superadmin'], { json: true })).rejects.toMatchObject({ status: 401 });
    await expect(requireAdminRole(['superadmin'])).rejects.toThrow('NEXT_REDIRECT:/admin/login');
  });
});
