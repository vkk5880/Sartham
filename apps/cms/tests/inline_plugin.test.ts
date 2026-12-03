/**
 * Task 2C.6.1: payload-inline-visual-editor 1.0.1 registration.
 * Real in-process Payload on a migrated temp SQLite DB. Requests go through Payload's own
 * endpoint dispatcher (`handleEndpoints`), so the registered PATCH handler is what runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'WORKER_INDEX', 'WORKER_TOTAL', 'NODE_ENV'] as const;
const env = process.env as Record<string, string | undefined>;
const saved: Record<string, string | undefined> = {};
const PASSWORD = 'Passw0rd!long-enough';

let dir = '';
let payload: any;
let handleEndpoints: any;
const tokens: Record<string, string> = {};
let postId: string | number;

async function patch(
  collection: string,
  id: string | number,
  body: unknown,
  opts: { role?: string; headers?: Record<string, string>; raw?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-inline-editor-preview': '1',
    ...opts.headers,
  };
  if (opts.role) headers.authorization = `JWT ${tokens[opts.role]}`;
  const request = new Request(`http://localhost:3000/api/inline-editor/${collection}/${id}`, {
    method: 'PATCH',
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  return handleEndpoints({ config: payload.config, request });
}

async function currentPost(): Promise<any> {
  return payload.findByID({ collection: 'posts', id: postId, draft: true, depth: 0, overrideAccess: true });
}

const validBody = async (data: Record<string, unknown>) => ({
  preview: true,
  data,
  expectedUpdatedAt: (await currentPost()).updatedAt,
});

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = env[key];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-inline-plugin-')));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'a'.repeat(40) });
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  const { runMigrations } = await import('@/db/migrations');
  await runMigrations();
  env.NODE_ENV = 'production';
  const payloadModule = await import('payload');
  handleEndpoints = payloadModule.handleEndpoints;
  const { default: config } = await import('@/payload.config');
  payload = await payloadModule.getPayload({ config });
  // Production only matters for adapter setup (push off). Afterwards, behave like a non-production run so the
  // M2B purge hook skips the unset gateway instead of failing the post-commit drain.
  env.NODE_ENV = saved.NODE_ENV;
  for (const role of ['superadmin', 'editor', 'member']) {
    await payload.create({
      collection: 'users',
      data: { email: `${role}@example.test`, password: PASSWORD, roles: [role], name: role },
      overrideAccess: true,
    });
    const res = await payload.login({ collection: 'users', data: { email: `${role}@example.test`, password: PASSWORD } });
    tokens[role] = res.token;
  }
  const post = await payload.create({
    collection: 'posts',
    data: { title: 'Original', slug: 'original', _status: 'published' },
    overrideAccess: true,
  });
  postId = post.id;
}, 120_000);

afterAll(async () => {
  try {
    await payload?.db?.destroy?.();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('plugin boot and configuration', () => {
  it('boots next to the Puck plugin and registers the endpoint and the editor view once', () => {
    const config = payload.config;
    const endpoints = (config.endpoints ?? []).filter(
      (e: any) => e.path === '/inline-editor/:collection/:id' && e.method === 'patch',
    );
    expect(endpoints).toHaveLength(1);
    expect(config.admin.components.views['visual-editor']).toBeTruthy();
    expect(config.collections.some((c: any) => c.slug === 'pages')).toBe(true);
  });

  it('targets posts and leaves its access on isEditorOrAdmin', async () => {
    const { Posts } = await import('@/collections/Posts');
    const { isEditorOrAdmin } = await import('@/lib/auth/access');
    expect(Posts.access?.create).toBe(isEditorOrAdmin);
    expect(Posts.access?.update).toBe(isEditorOrAdmin);
    const runtime = payload.config.admin.custom['payload-inline-visual-editor'];
    expect(runtime.collections).toContain('posts');
  });

  it('lists header and footer as global targets when those globals exist', async () => {
    const { createInlineVisualEditorPlugin } = await import('@/features/inline-editor/plugin');
    const base = {
      ...payload.config,
      globals: [
        { slug: 'header', fields: [] },
        { slug: 'footer', fields: [] },
      ],
      admin: { ...payload.config.admin, custom: {} },
    };
    const out: any = createInlineVisualEditorPlugin()(base);
    expect(out.admin.custom['payload-inline-visual-editor'].globals).toEqual(['header', 'footer']);
  });

  it('exposes the contract constants', async () => {
    const mod = await import('@/features/inline-editor/plugin');
    expect(mod.MAX_INLINE_EDITOR_BODY_BYTES).toBeGreaterThan(0);
    expect(mod.INLINE_EDITOR_PROTECTED_FIELDS).toEqual(expect.arrayContaining(['id', 'createdAt', 'updatedAt', 'roles']));
    expect(mod.canAccessInlineEditor({ req: { user: { roles: ['editor'] } } })).toBe(true);
    expect(mod.canAccessInlineEditor({ req: { user: { roles: ['member'] } } })).toBe(false);
    expect(mod.canAccessInlineEditor({ req: { user: null } })).toBe(false);
  });
});

describe('PATCH /api/inline-editor/:collection/:id', () => {
  it('accepts an editor preview edit as a draft without touching the published version', async () => {
    const res = await patch('posts', postId, await validBody({ title: 'Edited' }), { role: 'editor' });
    expect(res.status).toBe(200);
    const draft = await currentPost();
    expect(draft.title).toBe('Edited');
    const published = await payload.findByID({ collection: 'posts', id: postId, depth: 0, overrideAccess: true });
    expect(published.title).toBe('Original');
    expect(published._status).toBe('published');
  });

  it('rejects anonymous callers with 401 and leaves the record unchanged', async () => {
    const before = await currentPost();
    const res = await patch('posts', postId, await validBody({ title: 'Anon' }));
    expect(res.status).toBe(401);
    expect((await currentPost()).title).toBe(before.title);
  });

  it('rejects member callers with 403 and leaves the record unchanged', async () => {
    const before = await currentPost();
    const res = await patch('posts', postId, await validBody({ title: 'Member' }), { role: 'member' });
    expect(res.status).toBe(403);
    expect((await currentPost()).title).toBe(before.title);
  });

  it('rejects non-preview mutations with 403', async () => {
    const before = await currentPost();
    const body = { ...(await validBody({ title: 'Live' })), preview: false };
    expect((await patch('posts', postId, body, { role: 'editor' })).status).toBe(403);
    const noHeader = await validBody({ title: 'Live' });
    const res = await patch('posts', postId, noHeader, { role: 'editor', headers: { 'x-inline-editor-preview': '0' } });
    expect(res.status).toBe(403);
    expect((await currentPost()).title).toBe(before.title);
  });

  it('rejects live-published mutations with 403', async () => {
    const before = await currentPost();
    const publish = await patch('posts', postId, await validBody({ _status: 'published' }), { role: 'editor' });
    expect(publish.status).toBe(403);
    const notDraft = { ...(await validBody({ title: 'Live' })), draft: false };
    expect((await patch('posts', postId, notDraft, { role: 'editor' })).status).toBe(403);
    expect((await currentPost()).title).toBe(before.title);
  });

  it('rejects protected fields', async () => {
    const before = await currentPost();
    for (const data of [{ id: 999 }, { createdAt: '2020-01-01T00:00:00.000Z' }, { updatedAt: '2020-01-01T00:00:00.000Z' }, { author: 1 }, { roles: ['superadmin'] }]) {
      const res = await patch('posts', postId, await validBody(data), { role: 'editor' });
      expect(res.status).toBe(403);
    }
    expect((await currentPost()).updatedAt).toBe(before.updatedAt);
  });

  it('rejects a stale expectedUpdatedAt with 409 and does not overwrite', async () => {
    const stale = (await currentPost()).updatedAt;
    await payload.update({ collection: 'posts', id: postId, data: { title: 'Newer' }, draft: true, overrideAccess: true });
    const res = await patch('posts', postId, { preview: true, data: { title: 'Stale' }, expectedUpdatedAt: stale }, { role: 'editor' });
    expect(res.status).toBe(409);
    expect((await currentPost()).title).toBe('Newer');
  });

  it('rejects bodies over MAX_INLINE_EDITOR_BODY_BYTES with 413', async () => {
    const { MAX_INLINE_EDITOR_BODY_BYTES } = await import('@/features/inline-editor/plugin');
    const before = await currentPost();
    const big = JSON.stringify({ preview: true, data: { title: 'x'.repeat(MAX_INLINE_EDITOR_BODY_BYTES + 1) } });
    const res = await patch('posts', postId, null, { role: 'editor', raw: big });
    expect(res.status).toBe(413);
    expect((await currentPost()).title).toBe(before.title);
  });

  it('rejects cross-site and untrusted-origin requests with 403', async () => {
    const body = await validBody({ title: 'Cross' });
    expect((await patch('posts', postId, body, { role: 'editor', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await patch('posts', postId, body, { role: 'editor', headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('refuses unknown targets and malformed JSON', async () => {
    expect((await patch('users', 1, { preview: true, data: { name: 'x' }, expectedUpdatedAt: new Date().toISOString() }, { role: 'editor' })).status).toBe(404);
    expect((await patch('posts', postId, null, { role: 'editor', raw: '{not json' })).status).toBe(400);
  });
});
