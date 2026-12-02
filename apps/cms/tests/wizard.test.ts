/**
 * V1-M6 Task 6.3.3a: dual-DB 5x2 first-boot wizard matrix and the < 30 s performance gate.
 * Runs at Checkpoint 6 only. Every case gets its own data directory (SQLite) or disposable `m6_wiz_*`
 * schema (PostgreSQL), its own client IP and a fresh module graph, with real adapters and no mocks.
 * PostgreSQL cases run only when TEST_POSTGRES_URI, TEST_POSTGRES_URL, DATABASE_URI or DATABASE_URL is set,
 * and are reported as skipped otherwise.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

type Driver = 'sqlite' | 'postgres';
type Archetype = 'editorial-newsroom' | 'business-agency' | 'directory-listings' | 'storefront-shop' | 'headless-api';

const ARCHETYPES: readonly Archetype[] = ['editorial-newsroom', 'business-agency', 'directory-listings', 'storefront-shop', 'headless-api'];
const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Str0ng!Passphrase-Matrix';
const PG_URI = process.env.TEST_POSTGRES_URI || process.env.TEST_POSTGRES_URL || process.env.DATABASE_URI || process.env.DATABASE_URL || '';
const ENV_KEYS = [
  'CMS_DATA_DIR',
  'DB_DRIVER',
  'DATABASE_URI',
  'DATABASE_URL',
  'PAYLOAD_SECRET',
  'SETUP_BOOTSTRAP_TOKEN',
  'TRUST_PROXY',
  'GATEWAY_INTERNAL_URL',
  'WORKER_INDEX',
  'WORKER_TOTAL',
  'CMS_MODE',
] as const;

const env = process.env as Record<string, string | undefined>;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
let ipSeq = 0;

interface CaseContext {
  driver: Driver;
  dir: string;
  pgSchema?: string;
  token: string;
  ip: string;
  payload: any;
  setupRoute: typeof import('@/app/api/setup/route');
  rest: typeof import('@/app/(payload)/api/[...slug]/route');
  ext: typeof import('@/app/api/ext/[...slug]/route');
  liveSlots: typeof import('@/app/api/live-slots/route');
  setupPage: typeof import('@/app/(frontend)/setup/page');
}

const openCases: CaseContext[] = [];

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

/** `pg` is a transitive dependency of `@payloadcms/db-postgres`, resolved the same way as the runtime does. */
async function pgClient(): Promise<PgClient> {
  const { resolveRuntimeDbModule } = await import('@/db/resolveRuntimeDbModule');
  const { Client } = resolveRuntimeDbModule<{ Client: new (c: { connectionString: string }) => PgClient }>('pg', '@payloadcms/db-postgres');
  const client = new Client({ connectionString: PG_URI });
  await client.connect();
  return client;
}

function pgUriForSchema(schema: string): string {
  const url = new URL(PG_URI);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

async function bootCase(driver: Driver): Promise<CaseContext> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `m6-wiz-${driver}-`)));
  const token = randomBytes(32).toString('hex');
  const pgSchema = driver === 'postgres' ? `m6_wiz_${randomBytes(6).toString('hex')}` : undefined;
  Object.assign(env, {
    CMS_DATA_DIR: dir,
    DB_DRIVER: driver,
    PAYLOAD_SECRET: randomBytes(24).toString('hex'),
    SETUP_BOOTSTRAP_TOKEN: token,
    TRUST_PROXY: 'true',
  });
  delete env.GATEWAY_INTERNAL_URL;
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  delete env.CMS_MODE;
  if (pgSchema) {
    const admin = await pgClient();
    await admin.query(`CREATE SCHEMA "${pgSchema}"`);
    await admin.end();
    env.DATABASE_URI = pgUriForSchema(pgSchema);
    delete env.DATABASE_URL;
  }

  // Fresh module graph and Payload instance per case.
  vi.resetModules();
  (globalThis as { _payload?: Map<string, unknown> })._payload?.clear();
  const { runMigrations, assertSchemaCurrent } = await import('@/db/migrations');
  await runMigrations({ driver, ...(pgSchema ? { schema: pgSchema } : {}) });
  await assertSchemaCurrent({ driver, ...(pgSchema ? { schema: pgSchema } : {}) });
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  const payload = await getPayload({ config });
  const ctx: CaseContext = {
    driver,
    dir,
    pgSchema,
    token,
    ip: `203.0.113.${(++ipSeq % 250) + 1}`,
    payload,
    setupRoute: await import('@/app/api/setup/route'),
    rest: await import('@/app/(payload)/api/[...slug]/route'),
    ext: await import('@/app/api/ext/[...slug]/route'),
    liveSlots: await import('@/app/api/live-slots/route'),
    setupPage: await import('@/app/(frontend)/setup/page'),
  };
  openCases.push(ctx);
  return ctx;
}

async function closeCase(ctx: CaseContext): Promise<void> {
  try {
    await ctx.payload?.db?.destroy?.();
  } catch {
    // already closed
  }
  (globalThis as { _payload?: Map<string, unknown> })._payload?.clear();
  if (ctx.pgSchema) {
    const admin = await pgClient();
    await admin.query(`DROP SCHEMA IF EXISTS "${ctx.pgSchema}" CASCADE`);
    await admin.end();
  }
  fs.rmSync(ctx.dir, { recursive: true, force: true });
  const index = openCases.indexOf(ctx);
  if (index >= 0) openCases.splice(index, 1);
}

afterEach(async () => {
  for (const ctx of [...openCases]) await closeCase(ctx);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete env[key];
    else env[key] = savedEnv[key];
  }
});

const setupBody = (ctx: CaseContext, archetype: Archetype, overrides: Record<string, unknown> = {}) => ({
  adminName: 'Root Superadmin',
  adminEmail: `root+${archetype}@example.test`,
  adminPassword: PASSWORD,
  bootstrapToken: ctx.token,
  siteName: `Matrix ${archetype}`,
  tagline: 'Checkpoint 6',
  archetype,
  ...overrides,
});

function postSetup(ctx: CaseContext, body: unknown) {
  return ctx.setupRoute.POST(
    new NextRequest(`${ORIGIN}/api/setup`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ctx.ip },
    }),
  );
}

const restContext = (pathname: string) => ({ params: Promise.resolve({ slug: pathname.replace(/^\/api\//, '').split('/') }) });

async function restCall(ctx: CaseContext, method: 'GET' | 'POST', pathname: string, body?: unknown, jwt?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN };
  if (jwt) headers.authorization = `JWT ${jwt}`;
  const req = new NextRequest(`${ORIGIN}${pathname}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const handler = ctx.rest[method] as unknown as (r: Request, c: unknown) => Promise<Response>;
  const res = await handler(req, restContext(pathname.split('?')[0] as string));
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function extGet(ctx: CaseContext, schemaSlug: string) {
  const res = await ctx.ext.GET(new Request(`${ORIGIN}/api/ext/${schemaSlug}`), { params: Promise.resolve({ slug: [schemaSlug] }) });
  return { status: res.status, body: (await res.json()) as { docs: unknown[] } };
}

async function liveSlot(ctx: CaseContext, key: string): Promise<unknown> {
  const res = await ctx.liveSlots.GET(new Request(`${ORIGIN}/api/live-slots?keys=${encodeURIComponent(key)}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { values: Record<string, unknown> };
  return body.values[key];
}

async function pagesBlocksTables(ctx: CaseContext): Promise<string[]> {
  const { executeRawSql } = await import('@/lib/schemas/migrationRunner');
  const res =
    ctx.driver === 'postgres'
      ? await executeRawSql(ctx.payload, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_name LIKE 'pages_blocks_%'", [ctx.pgSchema])
      : await executeRawSql(ctx.payload, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pages_blocks_%'");
  return res.rows.map((r) => String(r.name));
}

async function expectNotFound(ctx: CaseContext) {
  let digest = '';
  try {
    await ctx.setupPage.default();
  } catch (error) {
    digest = String((error as { digest?: string }).digest ?? '');
  }
  expect(digest).toMatch(/404/);
}

async function assertArchetype(ctx: CaseContext, archetype: Archetype, jwt: string) {
  const p = ctx.payload;
  if (archetype === 'editorial-newsroom') {
    const posts = await p.count({ collection: 'posts', overrideAccess: true, where: { _status: { equals: 'published' } } });
    expect(posts.totalDocs).toBe(5);
    const about = await p.find({ collection: 'pages', overrideAccess: true, where: { slug: { equals: 'about' } } });
    expect(about.totalDocs).toBe(1);
    const tokens = await p.findGlobal({ slug: 'theme-tokens', overrideAccess: true });
    expect(tokens.presetId).toBe('newsroom-classic');
  }
  if (archetype === 'business-agency') {
    const forms = await p.find({ collection: 'forms', overrideAccess: true, where: { title: { equals: 'Contact Us' } } });
    expect(forms.totalDocs).toBe(1);
    const submission = await restCall(
      ctx,
      'POST',
      '/api/form-submissions',
      {
        form: forms.docs[0].id,
        submissionData: [
          { field: 'name', value: 'Matrix Tester' },
          { field: 'email', value: 'tester@example.test' },
          { field: 'message', value: 'Hello from the matrix.' },
        ],
      },
      jwt,
    );
    expect(submission.status).toBe(201);
  }
  if (archetype === 'directory-listings') {
    const list = await extGet(ctx, 'listings');
    expect(list.status).toBe(200);
    expect(list.body.docs).toHaveLength(3);
    expect(Number(await liveSlot(ctx, 'listings:price:austin-loft'))).toBe(3200);
  }
  if (archetype === 'storefront-shop') {
    const list = await extGet(ctx, 'products');
    expect(list.status).toBe(200);
    expect(list.body.docs).toHaveLength(3);
    expect(Number(await liveSlot(ctx, 'ext_products:price:starter-kit'))).toBe(49);
    const schemas = await p.find({ collection: '_custom_schemas', overrideAccess: true, limit: 10 });
    expect(JSON.stringify(schemas.docs).toLowerCase()).not.toContain('stripe');
  }
  if (archetype === 'headless-api') {
    expect((await p.count({ collection: 'pages', overrideAccess: true })).totalDocs).toBe(0);
    const list = await extGet(ctx, 'api_items');
    expect(list.status).toBe(200);
    expect(list.body.docs).toHaveLength(1);
  }
}

async function runMatrixCase(driver: Driver, archetype: Archetype) {
  const ctx = await bootCase(driver);
  const started = Date.now();
  const res = await postSetup(ctx, setupBody(ctx, archetype));
  const text = await res.text();
  const totalMs = Date.now() - started;
  expect(res.status, text).toBe(201);
  for (const secret of [PASSWORD, ctx.token, 'adminUserId', '"adminId"', 'adminPassword', 'bootstrapToken']) {
    expect(text).not.toContain(secret);
  }
  const result = JSON.parse(text) as { durationMs: number; archetype: string };
  expect(result.archetype).toBe(archetype);

  const users = await ctx.payload.find({ collection: 'users', overrideAccess: true });
  expect(users.totalDocs).toBe(1);
  expect(users.docs[0].roles).toEqual(['superadmin']);

  const login = await restCall(ctx, 'POST', '/api/users/login', { email: `root+${archetype}@example.test`, password: PASSWORD });
  expect(login.status).toBe(200);
  expect(String(login.body?.token ?? '').length).toBeGreaterThan(20);

  expect(await pagesBlocksTables(ctx)).toEqual([]);
  expect(fs.existsSync(path.join(ctx.dir, '.installed'))).toBe(true);

  await assertArchetype(ctx, archetype, String(login.body.token));
  await expectNotFound(ctx);

  const replay = await postSetup(ctx, setupBody(ctx, archetype));
  expect(replay.status).toBe(403);
  const audit = await ctx.payload.find({ collection: 'audit-logs', overrideAccess: true, where: { entityCollection: { equals: 'setup' } }, limit: 10 });
  expect(audit.docs.some((d: any) => d.diffJson?.event === 'setup_replay_blocked')).toBe(true);
  return { totalMs, seedMs: result.durationMs };
}

describe('uninstalled state, token checks and retry after an aborted setup (SQLite)', () => {
  it('renders the wizard, rejects bad tokens and succeeds after rotation', async () => {
    const ctx = await bootCase('sqlite');
    const { render } = await import('react-dom/server').then((m) => ({ render: m.renderToStaticMarkup }));
    const html = render(await ctx.setupPage.default());
    expect(html).toContain('main-content');

    const status = await ctx.setupRoute.GET(new NextRequest(`${ORIGIN}/api/setup`, { headers: { 'x-forwarded-for': ctx.ip } }));
    expect(await status.json()).toEqual({ installed: false, requiresBootstrapToken: true });

    const { bootstrapToken: _drop, ...noToken } = setupBody(ctx, 'business-agency');
    void _drop;
    expect((await postSetup(ctx, noToken)).status).toBe(400);
    expect((await postSetup(ctx, setupBody(ctx, 'business-agency', { bootstrapToken: 'f'.repeat(64) }))).status).toBe(403);
    expect((await ctx.payload.count({ collection: 'users', overrideAccess: true })).totalDocs).toBe(0);

    // Aborted setup (rollback) then a token rotation and a successful retry.
    const original = ctx.payload.create.bind(ctx.payload);
    const spy = vi.spyOn(ctx.payload, 'create').mockImplementation(async (args: any) => {
      if (args.collection === 'audit-logs') throw new Error('injected abort');
      return original(args);
    });
    expect((await postSetup(ctx, setupBody(ctx, 'business-agency'))).status).toBe(500);
    spy.mockRestore();
    expect((await ctx.payload.count({ collection: 'users', overrideAccess: true })).totalDocs).toBe(0);

    delete env.SETUP_BOOTSTRAP_TOKEN;
    const { resetBootstrapToken } = await import('@/lib/setup/bootstrapToken');
    const rotated = await resetBootstrapToken();
    expect((await postSetup(ctx, setupBody(ctx, 'business-agency', { bootstrapToken: rotated }))).status).toBe(201);
  }, 120_000);
});

describe('5x2 matrix: SQLite', () => {
  it.each(ARCHETYPES)('%s installs end to end', async (archetype) => {
    await runMatrixCase('sqlite', archetype);
  }, 180_000);
});

describe.skipIf(!PG_URI)('5x2 matrix: PostgreSQL', () => {
  it.each(ARCHETYPES)('%s installs end to end', async (archetype) => {
    await runMatrixCase('postgres', archetype);
  }, 180_000);
});

if (!PG_URI) {
  console.warn('[wizard.test] PostgreSQL matrix SKIPPED: set TEST_POSTGRES_URI to a disposable PostgreSQL 17 server. The 5x2 matrix is not passed.');
}

describe('performance gate (SQLite, real adapters)', () => {
  it('seeds in under 10 s and completes POST /api/setup in under 30 s over three runs', async () => {
    const runs: Array<{ totalMs: number; seedMs: number }> = [];
    for (let i = 0; i < 3; i += 1) {
      const ctx = await bootCase('sqlite');
      const started = Date.now();
      const res = await postSetup(ctx, setupBody(ctx, 'storefront-shop'));
      const totalMs = Date.now() - started;
      expect(res.status).toBe(201);
      const body = (await res.json()) as { durationMs: number };
      runs.push({ totalMs, seedMs: body.durationMs });
      await closeCase(ctx);
    }
    console.info(
      JSON.stringify({
        event: 'm6_wizard_perf',
        runs,
        cpu: os.cpus()[0]?.model,
        cores: os.cpus().length,
        os: `${os.platform()} ${os.release()}`,
        node: process.version,
      }),
    );
    for (const run of runs) {
      expect(run.seedMs).toBeLessThan(10_000);
      expect(run.totalMs).toBeLessThan(30_000);
    }
  }, 300_000);
});
