/**
 * Test-only: boots the real Payload config on a throwaway SQLite database (schema pushed from the config).
 * Never touches `data/cms.db`. Each call owns its own temp `CMS_DATA_DIR`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'WORKER_INDEX', 'WORKER_TOTAL'] as const;

export interface PayloadHarness {
  payload: any;
  dir: string;
  cleanup(): Promise<void>;
}

let seq = 0;

export async function bootPayload(prefix = 'cms-m3-'): Promise<PayloadHarness> {
  const env = process.env as Record<string, string | undefined>;
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = env[key];
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'h'.repeat(40) });
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  const payload = await getPayload({ config });
  return {
    payload,
    dir,
    async cleanup() {
      try {
        await payload?.db?.destroy?.();
      } catch {
        // already closed
      }
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete env[key];
        else env[key] = saved[key];
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const uniqueEmail = (tag = 'u') => `${tag}${++seq}-${Date.now()}@example.test`;

export async function createUser(payload: any, roles: string[], extra: Record<string, unknown> = {}) {
  return payload.create({
    collection: 'users',
    data: { email: uniqueEmail(roles[0]), password: 'Passw0rd!long-enough', roles, name: roles[0], ...extra },
    overrideAccess: true,
  });
}

/** A Local API request-like user context for `overrideAccess: false` calls. */
export const asUser = (user: unknown) => ({ user, overrideAccess: false as const });
