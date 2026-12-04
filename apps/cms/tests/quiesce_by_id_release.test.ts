/**
 * Regression: Payload reports `updateByID` and `deleteByID` to `afterOperation`, so the request slot taken in
 * `beforeOperation` ('update' / 'delete') must be released for those names too (versioned `posts` leaked one slot).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getActiveWritersCount, resetLifecycleState } from '@/lib/lifecycle/quiesce';

const env = process.env as Record<string, string | undefined>;
const KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV'] as const;
const saved: Record<string, string | undefined> = {};
let dir = '';
let payload: any;

beforeAll(async () => {
  for (const k of KEYS) saved[k] = env[k];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-quiesce-byid-')));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'w'.repeat(40) });
  const { runMigrations } = await import('@/db/migrations');
  await runMigrations();
  env.NODE_ENV = 'production';
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  payload = await getPayload({ config });
}, 120_000);

afterAll(async () => {
  try {
    await payload?.db?.destroy?.();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete env[k];
      else env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('releases the writer slot after update and delete by id on a versioned collection', async () => {
  resetLifecycleState();
  const post = await payload.create({ collection: 'posts', data: { title: 'T', slug: 'by-id', _status: 'draft' }, overrideAccess: true });
  expect(getActiveWritersCount()).toBe(0);
  await payload.update({ collection: 'posts', id: post.id, data: { title: 'T2' }, overrideAccess: true });
  expect(getActiveWritersCount()).toBe(0);
  await payload.delete({ collection: 'posts', id: post.id, overrideAccess: true });
  expect(getActiveWritersCount()).toBe(0);
}, 60_000);
