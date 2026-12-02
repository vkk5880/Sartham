import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { executeRawSql, introspectTableColumns, introspectTableExists } from '@/lib/schemas/migrationRunner';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import {
  MAX_PLUGIN_MANIFEST_BYTES,
  PLUGIN_ID_REGEX,
  PluginProvisionError,
  assertValidPluginId,
  loadPluginManifestSafe,
  provisionPluginSchemas,
} from '@/lib/schemas/pluginProvisioner';

const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
let h: PayloadHarness;
let plugins: string;

function writeManifest(id: string, manifest: Record<string, unknown>) {
  fs.mkdirSync(path.join(plugins, id), { recursive: true });
  fs.writeFileSync(path.join(plugins, id, 'manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', ...manifest }));
}

const bookingSchemas = (extraField = false) => [
  { slug: 'bookings', label: 'Bookings', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'guest', type: 'text' }] },
  {
    slug: 'booking_slots',
    label: 'Slots',
    storageEngine: 'table',
    rbacRules: rbac,
    fields: [{ name: 'starts_at', type: 'date' }, ...(extraField ? [{ name: 'capacity', type: 'number' }] : [])],
  },
];

const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e) => e);

beforeAll(async () => {
  h = await bootPayload('cms-m4-plugins-');
  plugins = path.join(h.dir, 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
}, 120_000);
afterAll(async () => h?.cleanup());

describe('plugin ids and manifests', () => {
  it('validates plugin ids', () => {
    expect(PLUGIN_ID_REGEX.test('bookings-pro')).toBe(true);
    for (const bad of ['../escape', 'a/b', 'a\\b', 'x\0', 'Bad', '']) expect(() => assertValidPluginId(bad), bad).toThrow(PluginProvisionError);
    try {
      assertValidPluginId('../escape');
    } catch (e: any) {
      expect(e.status).toBe(400);
    }
  });

  it('rejects symlinked plugin directories and manifests before reading them', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-plug-out-'));
    fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ id: 'evil-link', name: 'x', version: '1.0.0' }));
    fs.symlinkSync(outside, path.join(plugins, 'evil-link'));
    expect(() => loadPluginManifestSafe('evil-link')).toThrow(expect.objectContaining({ status: 403 }));
    fs.mkdirSync(path.join(plugins, 'evil-manifest'));
    fs.symlinkSync(path.join(outside, 'manifest.json'), path.join(plugins, 'evil-manifest', 'manifest.json'));
    expect(() => loadPluginManifestSafe('evil-manifest')).toThrow(expect.objectContaining({ status: 403 }));
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('rejects manifests over 2 MB', () => {
    fs.mkdirSync(path.join(plugins, 'huge'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'huge', 'manifest.json'), JSON.stringify({ id: 'huge', pad: 'x'.repeat(MAX_PLUGIN_MANIFEST_BYTES) }));
    expect(() => loadPluginManifestSafe('huge')).toThrow(/2 MB/);
  });
});

describe('provisionPluginSchemas', () => {
  it('creates jsonb and table schemas owned by the plugin', async () => {
    writeManifest('bookings-pro', { schemas: bookingSchemas() });
    const out = await provisionPluginSchemas(h.payload, 'bookings-pro');
    expect(out.map((o) => o.action)).toEqual(['created', 'created']);
    const docs = (await h.payload.find({ collection: '_custom_schemas', where: { ownerId: { equals: 'bookings-pro' } }, overrideAccess: true })).docs;
    expect(docs.map((d: any) => [d.slug, d.ownerKind, d.status])).toEqual(
      expect.arrayContaining([
        ['bookings', 'plugin', 'published'],
        ['booking_slots', 'plugin', 'published'],
      ]),
    );
    expect(await introspectTableExists(h.payload, 'ext_bookings')).toBe(false);
    expect(await introspectTableExists(h.payload, 'ext_booking_slots')).toBe(true);
  });

  it('is idempotent for an identical manifest', async () => {
    const before = (await h.payload.find({ collection: '_custom_schemas', where: { ownerId: { equals: 'bookings-pro' } }, overrideAccess: true })).docs.map((d: any) => d.schemaVersion);
    const out = await provisionPluginSchemas(h.payload, 'bookings-pro');
    expect(out.map((o) => o.action)).toEqual(['unchanged', 'unchanged']);
    const after = (await h.payload.find({ collection: '_custom_schemas', where: { ownerId: { equals: 'bookings-pro' } }, overrideAccess: true })).docs.map((d: any) => d.schemaVersion);
    expect(after).toEqual(before);
  });

  it('evolves an upgraded manifest without losing rows', async () => {
    await executeRawSql(h.payload, `INSERT INTO "ext_booking_slots" ("slug", "starts_at") VALUES ('s1', '2026-12-01')`);
    writeManifest('bookings-pro', { version: '1.1.0', schemas: bookingSchemas(true) });
    const out = await provisionPluginSchemas(h.payload, 'bookings-pro');
    expect(out.find((o) => o.slug === 'booking_slots')?.action).toBe('updated');
    expect(out.find((o) => o.slug === 'bookings')?.action).toBe('unchanged');
    expect(await introspectTableColumns(h.payload, 'ext_booking_slots')).toContain('capacity');
    expect(Number((await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "ext_booking_slots"')).rows[0]!.n)).toBe(1);
  });

  it('rejects owner spoofing and id mismatches with 403', async () => {
    writeManifest('spoof-user', { schemas: [{ ...bookingSchemas()[0], slug: 'spoof-a', ownerKind: 'user' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'spoof-user')))?.status).toBe(403);
    writeManifest('spoof-owner', { schemas: [{ ...bookingSchemas()[0], slug: 'spoof-b', ownerKind: 'plugin', ownerId: 'other' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'spoof-owner')))?.status).toBe(403);
    fs.mkdirSync(path.join(plugins, 'wrong-id'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'wrong-id', 'manifest.json'), JSON.stringify({ id: 'someone-else', name: 'x', version: '1.0.0' }));
    expect((await errorOf(provisionPluginSchemas(h.payload, 'wrong-id')))?.status).toBe(403);
  });

  it('rejects reserved and foreign-owned slugs and engine flips with 409 without changing the schema', async () => {
    writeManifest('grabber', { schemas: [{ ...bookingSchemas()[0], slug: 'posts' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'grabber')))?.status).toBe(409);
    const user = await publishSchema(h.payload, { definition: { slug: 'user-owned', label: 'Mine', rbacRules: rbac, fields: [] } });
    writeManifest('grabber', { schemas: [{ ...bookingSchemas()[0], slug: 'user-owned' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'grabber')))?.status).toBe(409);
    writeManifest('grabber', { schemas: [{ ...bookingSchemas()[0], slug: 'bookings' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'grabber')))?.status).toBe(409);
    const unchanged = (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'user-owned' } }, overrideAccess: true })).docs[0];
    expect(unchanged.schemaVersion).toBe(user.schema.schemaVersion);
    expect(unchanged.ownerKind).toBe('user');

    writeManifest('bookings-pro', { schemas: [{ ...bookingSchemas()[0], storageEngine: 'table', slug: 'bookings' }] });
    expect((await errorOf(provisionPluginSchemas(h.payload, 'bookings-pro')))?.status).toBe(409);
  });

  it('rejects ../escape with 400', async () => {
    expect((await errorOf(provisionPluginSchemas(h.payload, '../escape')))?.status).toBe(400);
  });
});
