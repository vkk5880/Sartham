import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Field } from 'payload';
import {
  ADMIN_SKINS,
  ADMIN_SKIN_OPTIONS,
  Users,
  isSelfOrAdminUpdateAccess,
  isSelfOrSuperAdminNonMemberField,
  preventRoleEscalationHook,
  preventUnauthorizedAdminSkinHook,
  resolveValidAdminSkin,
} from '@/collections/Users';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../src/app');
const adminCss = path.join(appDir, '(payload)', 'custom.css');
const adminLayout = path.join(appDir, '(payload)', 'layout.tsx');
const read = (f: string) => readFileSync(f, 'utf8');

const SKINS = ['default', 'midnight', 'paper', 'contrast'] as const;
const ELEVATIONS = [0, 50, 100, 150, 200, 300, 400, 500, 600, 700, 800, 900, 1000];

const field = Users.fields.find((f: Field) => 'name' in f && f.name === 'adminSkin') as Record<string, any>;
const user = (roles: string[], id: string | number) => ({ id, roles });
const hookArgs = (u: unknown, data: Record<string, unknown>, originalDoc: Record<string, unknown>) =>
  ({ req: { user: u }, data, originalDoc, operation: 'update' }) as any;

describe('Users.adminSkin field (2B.1.3)', () => {
  it('is a select defaulting to default with the four exact options', () => {
    expect(field.type).toBe('select');
    expect(field.defaultValue).toBe('default');
    expect(field.options.map((o: any) => o.value)).toEqual(['default', 'midnight', 'paper', 'contrast']);
    expect(field.options.map((o: any) => o.label)).toEqual(['Default Neutral', 'Midnight Slate', 'Warm Paper', 'High Contrast']);
    expect([...ADMIN_SKINS]).toEqual(['default', 'midnight', 'paper', 'contrast']);
    expect(ADMIN_SKIN_OPTIONS).toHaveLength(4);
  });

  it('resolveValidAdminSkin falls back to default for anything else', () => {
    for (const s of SKINS) expect(resolveValidAdminSkin(s)).toBe(s);
    for (const bad of [undefined, null, '', 'Midnight', 'neon', 42, {}, ['paper']]) expect(resolveValidAdminSkin(bad)).toBe('default');
  });

  it('isSelfOrSuperAdminNonMemberField: superadmin and own-record editor only', () => {
    expect(isSelfOrSuperAdminNonMemberField({ req: { user: user(['superadmin'], 1) }, id: 9 })).toBe(true);
    expect(isSelfOrSuperAdminNonMemberField({ req: { user: user(['editor'], 2) }, id: 2 })).toBe(true);
    expect(isSelfOrSuperAdminNonMemberField({ req: { user: user(['editor'], 2) }, doc: { id: '2' } })).toBe(true);
    expect(isSelfOrSuperAdminNonMemberField({ req: { user: user(['editor'], 2) }, id: 3 })).toBe(false);
    expect(isSelfOrSuperAdminNonMemberField({ req: { user: user(['member'], 3) }, id: 3 })).toBe(false);
    expect(isSelfOrSuperAdminNonMemberField({ req: {} , id: 3 })).toBe(false);
  });

  it('applies field access read/update and create: isAdminField', () => {
    const self = { req: { user: user(['editor'], 2) }, id: 2 } as any;
    const other = { req: { user: user(['editor'], 2) }, id: 5 } as any;
    const member = { req: { user: user(['member'], 7) }, id: 7 } as any;
    expect(field.access.read(self)).toBe(true);
    expect(field.access.update(self)).toBe(true);
    expect(field.access.read(other)).toBe(false);
    expect(field.access.update(other)).toBe(false);
    expect(field.access.read(member)).toBe(false);
    expect(field.access.update(member)).toBe(false);
    expect(field.access.create({ req: { user: user(['editor'], 2) } })).toBe(false);
    expect(field.access.create({ req: { user: user(['superadmin'], 1) } })).toBe(true);
  });

  it('wires isSelfOrAdminUpdateAccess and both hooks, roles hook first', () => {
    expect(Users.access?.update).toBe(isSelfOrAdminUpdateAccess);
    // V1-M3 3.4.1 appends the billing-field lock after these two.
    expect(Users.hooks?.beforeChange?.slice(0, 2)).toEqual([preventRoleEscalationHook, preventUnauthorizedAdminSkinHook]);
    expect((isSelfOrAdminUpdateAccess as any)({ req: { user: user(['editor'], 4) } })).toEqual({ id: { equals: 4 } });
    expect((isSelfOrAdminUpdateAccess as any)({ req: {} })).toBe(false);
  });
});

describe('preventUnauthorizedAdminSkinHook', () => {
  const run = (u: unknown, data: Record<string, unknown>, orig: Record<string, unknown>) =>
    (preventUnauthorizedAdminSkinHook as any)(hookArgs(u, data, orig));

  it('lets an editor change the own skin and a superadmin change any', () => {
    expect(run(user(['editor'], 2), { adminSkin: 'midnight' }, { id: 2, adminSkin: 'default' })).toEqual({ adminSkin: 'midnight' });
    expect(run(user(['superadmin'], 1), { adminSkin: 'paper' }, { id: 2, adminSkin: 'default' })).toEqual({ adminSkin: 'paper' });
  });

  it('passes trusted writes without req.user and payloads without adminSkin', () => {
    expect(run(undefined, { adminSkin: 'paper' }, { id: 2 })).toEqual({ adminSkin: 'paper' });
    expect(run(user(['member'], 3), { name: 'x' }, { id: 3 })).toEqual({ name: 'x' });
  });

  it('throws 403 for a member and for an editor targeting another user', () => {
    for (const [u, orig] of [
      [user(['member'], 3), { id: 3, adminSkin: 'default' }],
      [user(['editor'], 2), { id: 5, adminSkin: 'default' }],
    ] as const) {
      try {
        run(u, { adminSkin: 'midnight' }, orig);
        expect.unreachable('hook should throw');
      } catch (err) {
        expect((err as { status?: number }).status).toBe(403);
      }
    }
  });

  it('still rejects roles escalation in the same patch (roles hook runs first)', () => {
    const args = hookArgs(user(['editor'], 2), { adminSkin: 'midnight', roles: ['superadmin'] }, { id: 2, adminSkin: 'default', roles: ['editor'] });
    try {
      (preventRoleEscalationHook as any)(args);
      expect.unreachable('roles hook should throw');
    } catch (err) {
      expect((err as { status?: number }).status).toBe(403);
    }
  });
});

describe('skin migrations (2B.1.3)', () => {
  it('register in sorted order after the baselines', () => {
    expect(sqliteMigrations.map((m) => m.name).slice(0, 2)).toEqual(['20261128_224002_baseline_v1_m1', '20261129_080407_users_admin_skin']);
    expect(postgresMigrations.map((m) => m.name).slice(0, 2)).toEqual(['20261129_002153_baseline_v1_m1', '20261129_080437_users_admin_skin']);
    for (const list of [sqliteMigrations, postgresMigrations]) {
      const names = list.map((m) => m.name);
      expect(names).toEqual([...names].sort());
    }
  });

  it('are hand-written: no Drizzle snapshot, text column and enum type, down drops', () => {
    const sqlite = read(path.resolve(here, '../migrations/sqlite/20261129_080407_users_admin_skin.ts'));
    const pg = read(path.resolve(here, '../migrations/postgres/20261129_080437_users_admin_skin.ts'));
    expect(existsSync(path.resolve(here, '../migrations/sqlite/20261129_080407_users_admin_skin.json'))).toBe(false);
    expect(existsSync(path.resolve(here, '../migrations/postgres/20261129_080437_users_admin_skin.json'))).toBe(false);
    expect(sqlite).toMatch(/ADD `?\\?`?admin_skin\\?`? text DEFAULT 'default'/);
    expect(sqlite).toMatch(/DROP COLUMN/);
    expect(pg).toContain("CREATE TYPE \"enum_users_admin_skin\" AS ENUM('default', 'midnight', 'paper', 'contrast')");
    expect(pg).toMatch(/ADD COLUMN "admin_skin" "enum_users_admin_skin" DEFAULT 'default'/);
    expect(pg).toMatch(/DROP COLUMN "admin_skin"/);
    expect(pg).toMatch(/DROP TYPE "enum_users_admin_skin"/);
  });
});

describe('admin layout (2B.1.3)', () => {
  const src = read(adminLayout);
  it('imports Payload CSS before custom.css and sets html props on RootLayout', () => {
    expect(src.indexOf("@payloadcms/next/css'")).toBeGreaterThanOrEqual(0);
    expect(src.indexOf("./custom.css'")).toBeGreaterThan(src.indexOf("@payloadcms/next/css'"));
    expect(src).toMatch(/htmlProps=\{\{ 'data-admin-skin': skin, suppressHydrationWarning: true \}/);
  });
  it('resolves auth in try/catch with a default fallback and reads the path hint', () => {
    expect(src).toMatch(/try \{[\s\S]*payload\.auth\(\{ headers \}\)[\s\S]*\} catch/);
    expect(src).toContain("'x-sartham-admin-path'");
    expect(src).toContain('resolveValidAdminSkin');
    expect(src).toMatch(/redirect\(/);
    expect(src).toMatch(/notFound\(\)/);
    expect(src).not.toMatch(/<div[^>]*data-admin-skin/);
  });
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe('4x2 skin CSS matrix (2B.1.3)', () => {
  const css = read(adminCss);
  const between = css.slice(css.indexOf('/* @admin-skins:start */'), css.indexOf('/* @admin-skins:end */'));

  it('keeps the skin rules inside the @admin-skins markers', () => {
    expect(between.length).toBeGreaterThan(0);
    expect(css.replace(between, '')).not.toContain('data-admin-skin');
  });

  it('defines four light and four (0,2,0) dark rules', () => {
    for (const s of SKINS) {
      expect(between).toContain(`:root[data-admin-skin="${s}"] {`);
      expect(between).toContain(`[data-admin-skin="${s}"][data-theme="dark"] {`);
    }
  });

  it('re-binds the Payload theme variables', () => {
    for (const v of ['--theme-bg', '--theme-input-bg', '--theme-border-color', '--theme-text']) expect(between).toContain(`${v}: var(--admin-`);
    for (const n of ELEVATIONS) expect(between).toMatch(new RegExp(`--theme-elevation-${n}:\\s*[^;]*--admin-`));
  });

  it('compiles with PostCSS and zero warnings', async () => {
    const req = createRequire(import.meta.url);
    const twReq = createRequire(realpathSync(req.resolve('@tailwindcss/postcss')));
    const postcss = twReq('postcss') as (p: unknown[]) => { process: (c: string, o: object) => Promise<{ css: string; warnings: () => unknown[] }> };
    const tailwind = req('@tailwindcss/postcss') as (o?: object) => unknown;
    const out = await postcss([tailwind({ optimize: false })]).process(css, { from: adminCss });
    expect(out.warnings()).toHaveLength(0);
    for (const s of SKINS) expect(out.css).toContain(`[data-admin-skin="${s}"][data-theme="dark"]`);
  });

  it('keeps data-admin-skin out of every (frontend) file', () => {
    for (const f of walk(path.join(appDir, '(frontend)'))) expect(read(f), f).not.toContain('data-admin-skin');
  });
});
