import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { rollbackLastMigration, runMigrations, type DatabaseMigrationEntry } from '@/db/migrations';
import type { AdminNavGroupId } from '@/lib/admin/navConfig';
import {
  ADMIN_NAV_CUSTOM_ITEM_ID_REGEX,
  ADMIN_NAV_GROUP_IDS,
  ADMIN_NAV_ITEM_IDS,
  ADMIN_VISIBILITY_MAX_ENTRIES,
  PROTECTED_SUPERADMIN_NAV_GROUP_IDS,
  PROTECTED_SUPERADMIN_NAV_IDS,
  isNavGroupVisible,
  isNavItemVisible,
  navItemId,
  normalizeAdminVisibilityConfig,
  validateVisibilityGroupValue,
  type AdminVisibilityConfig,
} from '@/lib/admin/visibility';
import { DEFAULT_SITE_VISIBILITY_SETTINGS, normalizeSiteVisibilitySettings, SiteSettings } from '@/globals/SiteSettings';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const SQLITE_NAME = '20261204_100000_site_settings_admin_visibility';
const POSTGRES_NAME = '20261204_100001_site_settings_admin_visibility';
const migrationsDir = path.resolve(__dirname, '../migrations');
const COLUMNS = [
  'visibility_hidden_nav_groups',
  'visibility_hidden_nav_items',
  'visibility_hidden_dashboard_cards',
  'visibility_discourage_search_engines',
];

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const groupIdsEqualUnion: Equal<(typeof ADMIN_NAV_GROUP_IDS)[number], AdminNavGroupId> = true;

const DEFAULTS: AdminVisibilityConfig = {
  hiddenNavGroups: [],
  hiddenNavItems: [],
  hiddenDashboardCards: [],
  discourageSearchEngines: false,
};

describe('constants', () => {
  it('ADMIN_NAV_GROUP_IDS equals the AdminNavGroupId union', () => {
    expect(groupIdsEqualUnion).toBe(true);
    const src = fs.readFileSync(path.resolve(__dirname, '../src/lib/admin/navConfig.ts'), 'utf8');
    const block = /export type AdminNavGroupId =([^;]+);/.exec(src)?.[1] ?? '';
    const members = [...block.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect([...ADMIN_NAV_GROUP_IDS].sort()).toEqual([...members].sort());
    expect(ADMIN_NAV_GROUP_IDS).toHaveLength(11);
  });

  it('pins the anti-lockout ids and the bound', () => {
    expect(ADMIN_VISIBILITY_MAX_ENTRIES).toBe(64);
    expect([...PROTECTED_SUPERADMIN_NAV_GROUP_IDS]).toEqual(['dashboard', 'settings']);
    expect([...PROTECTED_SUPERADMIN_NAV_IDS]).toEqual(['dashboard-home', 'settings-general']);
    expect(ADMIN_NAV_ITEM_IDS).toHaveLength(28);
    expect(ADMIN_NAV_ITEM_IDS).toContain('tools-backups');
    expect(ADMIN_NAV_CUSTOM_ITEM_ID_REGEX.test('content-types-ext-my_schema')).toBe(true);
    expect(ADMIN_NAV_CUSTOM_ITEM_ID_REGEX.test('tools-ext-x')).toBe(false);
  });
});

describe('navItemId', () => {
  it.each([
    ['posts', 'All Posts', 'posts-all-posts'],
    ['dashboard', 'Dashboard', 'dashboard-dashboard'],
    ['tools', 'WP Importer', 'tools-wp-importer'],
    ['settings', 'AI Models', 'settings-ai-models'],
    ['members-billing', 'Users', 'members-billing-users'],
    ['tools', '  Audit   Logs!! ', 'tools-audit-logs'],
    ['media', 'Café/Library', 'media-caf-library'],
  ] as const)('%s + %j -> %s', (group, label, expected) => {
    expect(navItemId(group, label)).toBe(expected);
  });
});

describe('normalizeAdminVisibilityConfig', () => {
  const valid = {
    hiddenNavGroups: ['media'],
    hiddenNavItems: ['tools-backups'],
    hiddenDashboardCards: ['quick-draft'],
    discourageSearchEngines: true,
  };

  it('returns defaults for undefined and non-objects', () => {
    for (const raw of [undefined, null, 'x', 5, true, [], () => 1]) {
      expect(normalizeAdminVisibilityConfig(raw)).toEqual(DEFAULTS);
    }
  });

  it('accepts the group, the whole doc and a { visibility } wrapper', () => {
    const expected = { ...valid };
    expect(normalizeAdminVisibilityConfig(valid)).toEqual(expected);
    expect(normalizeAdminVisibilityConfig({ siteName: 'x', visibility: valid })).toEqual(expected);
    expect(normalizeAdminVisibilityConfig({ visibility: valid })).toEqual(expected);
  });

  it('keeps defaults for malformed lists and non-boolean flags', () => {
    const out = normalizeAdminVisibilityConfig({
      hiddenNavGroups: 'media',
      hiddenNavItems: { a: 1 },
      hiddenDashboardCards: 7,
      discourageSearchEngines: 'yes',
    });
    expect(out).toEqual(DEFAULTS);
    expect(normalizeAdminVisibilityConfig({ visibility: null })).toEqual(DEFAULTS);
  });

  it('drops non-strings, control chars, prototype keys, bad formats and unknown group ids', () => {
    const out = normalizeAdminVisibilityConfig({
      hiddenNavGroups: ['media', 'nope', 7, null, '__proto__', 'constructor', 'prototype', 'po\u0000sts', 'Media'],
      hiddenNavItems: ['tools-backups', 'bad id', '', 'a\nb', '__proto__', 'constructor', 'prototype', {}, '-x', 'x'.repeat(200)],
      hiddenDashboardCards: ['quick-draft', 'Quick', 'a_b', 'a\u007fb', '__proto__', '-x', 'y'.repeat(65), ['z']],
    });
    expect(out.hiddenNavGroups).toEqual(['media']);
    expect(out.hiddenNavItems).toEqual(['tools-backups']);
    expect(out.hiddenDashboardCards).toEqual(['quick-draft']);
  });

  it('dedupes preserving order and caps at 64', () => {
    const out = normalizeAdminVisibilityConfig({
      hiddenNavGroups: ['tools', 'media', 'tools', 'media', 'posts'],
      hiddenDashboardCards: Array.from({ length: 100 }, (_, i) => `card-${i}`),
    });
    expect(out.hiddenNavGroups).toEqual(['tools', 'media', 'posts']);
    expect(out.hiddenDashboardCards).toHaveLength(64);
    expect(out.hiddenDashboardCards[0]).toBe('card-0');
    expect(out.hiddenDashboardCards[63]).toBe('card-63');
  });

  it('does not throw on hostile input and returns fresh arrays', () => {
    const evil = JSON.parse('{"visibility":{"__proto__":{"hiddenNavGroups":["media"]},"hiddenNavGroups":["tools"]}}');
    expect(normalizeAdminVisibilityConfig(evil).hiddenNavGroups).toEqual(['tools']);
    const a = normalizeAdminVisibilityConfig(undefined);
    a.hiddenNavGroups.push('media');
    expect(normalizeAdminVisibilityConfig(undefined).hiddenNavGroups).toEqual([]);
    const throwing = new Proxy({}, { get: () => { throw new Error('boom'); } });
    expect(() => normalizeAdminVisibilityConfig(throwing)).not.toThrow();
  });
});

describe('validateVisibilityGroupValue', () => {
  it('accepts empty and valid values', () => {
    expect(validateVisibilityGroupValue(undefined)).toBe(true);
    expect(validateVisibilityGroupValue(null)).toBe(true);
    expect(validateVisibilityGroupValue({})).toBe(true);
    expect(validateVisibilityGroupValue({ showAuthorName: false, hiddenNavGroups: null })).toBe(true);
    expect(
      validateVisibilityGroupValue({
        hiddenNavGroups: ['media'],
        hiddenNavItems: ['tools-backups', 'content-types-ext-shop'],
        hiddenDashboardCards: ['quick-draft'],
        discourageSearchEngines: true,
      }),
    ).toBe(true);
    expect(validateVisibilityGroupValue({ hiddenDashboardCards: Array.from({ length: 64 }, (_, i) => `c${i}`) })).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ['non-array groups', { hiddenNavGroups: 'media' }],
    ['object items', { hiddenNavItems: { a: 1 } }],
    ['non-string entry', { hiddenNavGroups: [1] }],
    ['control char', { hiddenDashboardCards: ['a\u0000b'] }],
    ['newline in item', { hiddenNavItems: ['tools-x\n'] }],
    ['prototype key', { hiddenNavItems: ['__proto__'] }],
    ['prototype key in cards', { hiddenDashboardCards: ['constructor'] }],
    ['bad format item', { hiddenNavItems: ['bad id'] }],
    ['bad format card', { hiddenDashboardCards: ['Quick Draft'] }],
    ['unknown group id', { hiddenNavGroups: ['nope'] }],
    ['> 64 groups', { hiddenNavGroups: Array.from({ length: 65 }, () => 'media') }],
    ['> 64 items', { hiddenNavItems: Array.from({ length: 65 }, (_, i) => `tools-${i}`) }],
    ['> 64 cards', { hiddenDashboardCards: Array.from({ length: 65 }, (_, i) => `c${i}`) }],
  ];
  it.each(bad)('rejects %s with a message that does not echo the value', (_name, value) => {
    const result = validateVisibilityGroupValue(value);
    expect(typeof result).toBe('string');
    expect(result as string).not.toMatch(/__proto__|nope|bad id|Quick Draft/);
  });
});

describe('anti-lockout visibility helpers', () => {
  const hidden: AdminVisibilityConfig = {
    hiddenNavGroups: ['settings', 'dashboard', 'media', 'tools'],
    hiddenNavItems: ['settings-general', 'dashboard-home', 'tools-backups', 'settings-seo'],
    hiddenDashboardCards: [],
    discourageSearchEngines: false,
  };

  it('keeps Settings and Dashboard for superadmins whatever the config says', () => {
    expect(isNavGroupVisible('settings', hidden, ['superadmin'])).toBe(true);
    expect(isNavGroupVisible('dashboard', hidden, ['superadmin'])).toBe(true);
    expect(isNavItemVisible('settings-general', hidden, ['superadmin'])).toBe(true);
    expect(isNavItemVisible('dashboard-home', hidden, ['superadmin'])).toBe(true);
  });

  it('hides listed ids for editors and for unprotected ids of superadmins', () => {
    expect(isNavGroupVisible('media', hidden, ['editor'])).toBe(false);
    expect(isNavGroupVisible('settings', hidden, ['editor'])).toBe(false);
    expect(isNavGroupVisible('media', hidden, ['superadmin'])).toBe(false);
    expect(isNavGroupVisible('tools', hidden, ['superadmin', 'editor'])).toBe(false);
    expect(isNavItemVisible('settings-general', hidden, ['editor'])).toBe(false);
    expect(isNavItemVisible('tools-backups', hidden, ['superadmin'])).toBe(false);
    expect(isNavItemVisible('settings-seo', hidden, ['superadmin'])).toBe(false);
  });

  it('shows everything not listed and does not read hiddenNavGroups for items', () => {
    expect(isNavGroupVisible('posts', hidden, ['editor'])).toBe(true);
    expect(isNavItemVisible('posts-all-posts', hidden, ['editor'])).toBe(true);
    expect(isNavItemVisible('media-library', hidden, ['editor'])).toBe(true);
    expect(isNavGroupVisible('media', DEFAULTS, [])).toBe(true);
    expect(isNavGroupVisible('settings', hidden, [])).toBe(false);
  });
});

describe('SiteSettings config', () => {
  it('keeps the V1 helpers and adds the four fields with defaults', () => {
    expect(normalizeSiteVisibilitySettings(undefined)).toEqual(DEFAULT_SITE_VISIBILITY_SETTINGS);
    const group = SiteSettings.fields.find((f) => 'name' in f && f.name === 'visibility') as unknown as {
      fields: Array<{ name: string; type: string; defaultValue?: unknown; access?: { read?: unknown } }>;
    };
    const names = group.fields.map((f) => f.name);
    expect(names).toEqual([
      'showAuthorName',
      'showAuthorAvatar',
      'showPublishDate',
      'allowPublicPublishedVersions',
      'hiddenNavGroups',
      'hiddenNavItems',
      'hiddenDashboardCards',
      'discourageSearchEngines',
    ]);
    for (const n of ['hiddenNavGroups', 'hiddenNavItems', 'hiddenDashboardCards']) {
      const f = group.fields.find((x) => x.name === n)!;
      expect(f.type).toBe('json');
      expect(f.defaultValue).toEqual([]);
      expect(typeof f.access?.read).toBe('function');
    }
    const flag = group.fields.find((x) => x.name === 'discourageSearchEngines')!;
    expect(flag.type).toBe('checkbox');
    expect(flag.defaultValue).toBe(false);
    expect(flag.access).toBeUndefined();
  });
});

describe('site-settings on a real database', () => {
  let h: PayloadHarness;
  let admin: any;
  let editor: any;
  const update = (data: Record<string, unknown>, user: any = admin) =>
    h.payload.updateGlobal({ slug: 'site-settings', data: { visibility: data }, user, overrideAccess: false });

  beforeAll(async () => {
    h = await bootPayload('cms-visibility-');
    admin = await createUser(h.payload, ['superadmin']);
    editor = await createUser(h.payload, ['editor']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('round-trips a valid extended config with the 4 V1 fields intact', async () => {
    const doc = await update({
      showAuthorName: false,
      showAuthorAvatar: true,
      showPublishDate: false,
      allowPublicPublishedVersions: true,
      hiddenNavGroups: ['media'],
      hiddenNavItems: ['tools-backups'],
      hiddenDashboardCards: ['quick-draft'],
      discourageSearchEngines: true,
    });
    expect(doc.visibility).toMatchObject({
      showAuthorName: false,
      showAuthorAvatar: true,
      showPublishDate: false,
      allowPublicPublishedVersions: true,
      hiddenNavGroups: ['media'],
      hiddenNavItems: ['tools-backups'],
      hiddenDashboardCards: ['quick-draft'],
      discourageSearchEngines: true,
    });
    const read = await h.payload.findGlobal({ slug: 'site-settings', user: admin, overrideAccess: false });
    expect(normalizeAdminVisibilityConfig(read)).toEqual({
      hiddenNavGroups: ['media'],
      hiddenNavItems: ['tools-backups'],
      hiddenDashboardCards: ['quick-draft'],
      discourageSearchEngines: true,
    });
    expect(normalizeSiteVisibilitySettings(read)).toEqual({
      showAuthorName: false,
      showAuthorAvatar: true,
      showPublishDate: false,
      allowPublicPublishedVersions: true,
    });
  });

  it('hides the three admin lists from anonymous readers but not discourageSearchEngines', async () => {
    const anon = await h.payload.findGlobal({ slug: 'site-settings', overrideAccess: false });
    expect(anon.visibility).not.toHaveProperty('hiddenNavGroups');
    expect(anon.visibility).not.toHaveProperty('hiddenNavItems');
    expect(anon.visibility).not.toHaveProperty('hiddenDashboardCards');
    expect(anon.visibility.discourageSearchEngines).toBe(true);
    expect(anon.visibility.showAuthorName).toBe(false);
    const signedIn = await h.payload.findGlobal({ slug: 'site-settings', user: editor, overrideAccess: false });
    expect(signedIn.visibility.hiddenNavGroups).toEqual(['media']);
  });

  it.each([
    ['non-array groups', { hiddenNavGroups: 'media' }],
    ['non-string entry', { hiddenNavItems: [1] }],
    ['control char', { hiddenDashboardCards: ['a\u0001b'] }],
    ['prototype key', { hiddenNavItems: ['__proto__'] }],
    ['bad format', { hiddenDashboardCards: ['Bad Id'] }],
    ['unknown group id', { hiddenNavGroups: ['nope'] }],
    ['> 64 entries', { hiddenDashboardCards: Array.from({ length: 65 }, (_, i) => `c${i}`) }],
  ])('rejects %s with APIError 400', async (_name, data) => {
    const err: any = await update(data).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(err.status).toBe(400);
    expect(String(err.message)).not.toMatch(/nope|Bad Id|__proto__/);
  });

  it('leaves the stored config untouched after a rejected write', async () => {
    const read = await h.payload.findGlobal({ slug: 'site-settings', user: admin, overrideAccess: false });
    expect(read.visibility.hiddenNavGroups).toEqual(['media']);
  });

  it('rejects updates from an editor and an anonymous caller (overrideAccess: false)', async () => {
    await expect(update({ hiddenNavGroups: ['tools'] }, editor)).rejects.toThrow();
    await expect(
      h.payload.updateGlobal({ slug: 'site-settings', data: { visibility: { hiddenNavGroups: ['tools'] } }, overrideAccess: false }),
    ).rejects.toThrow();
    const read = await h.payload.findGlobal({ slug: 'site-settings', user: admin, overrideAccess: false });
    expect(read.visibility.hiddenNavGroups).toEqual(['media']);
  });

  it('still schedules the version_bump purge on update', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    process.env.GATEWAY_INTERNAL_URL = 'http://gateway.test';
    process.env.INTERNAL_HMAC_SECRET = 'm'.repeat(48);
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await update({ discourageSearchEngines: false });
      await new Promise((r) => setTimeout(r, 50));
      const bodies = (fetchSpy.mock.calls as unknown as Array<[string, { body: string }]>).map((c) => JSON.parse(c[1].body));
      expect(bodies.some((b) => b.mode === 'version_bump')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      delete process.env.GATEWAY_INTERNAL_URL;
      delete process.env.INTERNAL_HMAC_SECRET;
    }
  });

  it('creates the four physical columns', async () => {
    const result = await h.payload.db.client.execute('PRAGMA table_info(site_settings)');
    expect(result.rows.map((r: any) => r.name)).toEqual(expect.arrayContaining(COLUMNS));
  });
});

describe('SQLite migration', () => {
  type Row = Record<string, unknown>;
  type Client = { execute(sql: string): Promise<{ rows: Row[] }>; close(): void };
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');
  const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;
  const saved: Record<string, string | undefined> = {};
  // Everything up to site settings: later migrations (V2-M7 7.4.2) are out of scope here.
  const all = sqliteMigrations.slice(0, -1) as unknown as readonly DatabaseMigrationEntry[];
  let dir = '';

  async function exec(sql: string): Promise<Row[]> {
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      return (await client.execute(sql)).rows;
    } finally {
      client.close();
    }
  }
  const columns = async () => (await exec('PRAGMA table_info(site_settings)')).map((r) => String(r.name));

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-vis-mig-'));
    Object.assign(process.env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite' });
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else (process.env as Record<string, string>)[k] = saved[k] as string;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is registered second to last, after redirects', () => {
    const names = sqliteMigrations.map((m) => m.name);
    expect(names.at(-2)).toBe(SQLITE_NAME);
    expect(names.at(-3)).toBe('20261203_200000_v2_redirects');
  });

  it('adds the four columns, rolls back, and applies again', async () => {
    await runMigrations({ migrations: all.slice(0, -1) });
    const before = await columns();
    for (const c of COLUMNS) expect(before).not.toContain(c);
    await exec("INSERT INTO site_settings (site_name) VALUES ('keep me')");

    await runMigrations({ migrations: all });
    const after = await columns();
    for (const c of COLUMNS) expect(after).toContain(c);
    expect((await exec('SELECT visibility_hidden_nav_groups AS g FROM site_settings'))[0]!.g).toBeNull();

    const rolled = await rollbackLastMigration();
    expect(rolled.rolledBack).toContain(SQLITE_NAME);
    const down = await columns();
    for (const c of COLUMNS) expect(down).not.toContain(c);
    expect(down).toContain('visibility_show_author_name');
    expect((await exec('SELECT site_name AS n FROM site_settings'))[0]!.n).toBe('keep me');

    await runMigrations({ migrations: all });
    expect(await columns()).toEqual(after);
  }, 50_000);

  it('is idempotent when a column already exists and on a second run', async () => {
    await runMigrations({ migrations: all.slice(0, -1) });
    await exec('ALTER TABLE site_settings ADD COLUMN visibility_hidden_nav_groups text');
    await exec('ALTER TABLE site_settings ADD COLUMN visibility_discourage_search_engines integer DEFAULT false');
    const result = await runMigrations({ migrations: all });
    expect(result.applied).toEqual([SQLITE_NAME]);
    const cols = await columns();
    for (const c of COLUMNS) expect(cols.filter((n) => n === c)).toHaveLength(1);
    const again = await runMigrations({ migrations: all });
    expect(again.applied).toEqual([]);
  }, 50_000);
});

describe('PostgreSQL migration (static)', () => {
  const read = (dialect: 'sqlite' | 'postgres', name: string) => fs.readFileSync(path.join(migrationsDir, dialect, `${name}.ts`), 'utf8');

  it('is registered second to last, after redirects', () => {
    const names = postgresMigrations.map((m) => m.name);
    expect(names.at(-2)).toBe(POSTGRES_NAME);
    expect(names.at(-3)).toBe('20261203_200001_v2_redirects');
    expect(read('postgres', 'index').match(/site_settings_admin_visibility/g)?.length).toBeGreaterThanOrEqual(4);
    expect(read('sqlite', 'index').match(/site_settings_admin_visibility/g)?.length).toBeGreaterThanOrEqual(4);
    expect(sqliteMigrations).toHaveLength(postgresMigrations.length);
  });

  it('adds and drops the same four columns as SQLite with idempotent SQL', () => {
    const pg = read('postgres', POSTGRES_NAME);
    const lite = read('sqlite', SQLITE_NAME);
    for (const c of COLUMNS) {
      expect(pg).toContain(`"${c}"`);
      expect(lite).toContain(c);
    }
    expect(pg).toContain("from '@payloadcms/db-postgres'");
    expect(lite).toContain("from '@payloadcms/db-sqlite'");
    expect(pg.match(/ADD COLUMN IF NOT EXISTS/g)).toHaveLength(4);
    expect(pg.match(/DROP COLUMN IF EXISTS/g)).toHaveLength(4);
    expect(pg).toMatch(/"visibility_hidden_nav_groups" jsonb/);
    expect(pg).toMatch(/"visibility_hidden_nav_items" jsonb/);
    expect(pg).toMatch(/"visibility_hidden_dashboard_cards" jsonb/);
    expect(pg).toMatch(/"visibility_discourage_search_engines" boolean DEFAULT false/);
    expect(lite).toMatch(/PRAGMA table_info\(.{0,3}site_settings.{0,3}\)/);
    expect(lite).toMatch(/DROP COLUMN/);
    expect(lite).toContain("'visibility_discourage_search_engines', 'integer DEFAULT false'");
  });
});
