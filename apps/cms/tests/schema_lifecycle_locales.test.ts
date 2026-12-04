import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { evolveSchema, findSchemaBySlug, publishSchema } from '@/lib/schemas/schemaLifecycle';

const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
let h: PayloadHarness;

const localizedFields = [
  { name: 'title', type: 'text', localized: true },
  { name: 'views', type: 'number' },
];

const rawDoc = async (id: string | number) =>
  (await h.payload.findByID({ collection: '_custom_schemas', id, depth: 0, overrideAccess: true })) as Record<string, unknown>;

beforeAll(async () => {
  h = await bootPayload('cms-m7-lifecycle-locales-');
}, 120_000);
afterAll(async () => h?.cleanup());

describe('schema lifecycle locale metadata', () => {
  const definition = (extra: Record<string, unknown> = {}) => ({
    slug: 'lc_articles',
    label: 'Articles',
    storageEngine: 'jsonb',
    rbacRules: rbac,
    fields: localizedFields,
    defaultLocale: 'en',
    supportedLocales: ['en', 'fr'],
    ...extra,
  });

  it('persists and returns defaultLocale and supportedLocales on publish', async () => {
    const result = await publishSchema(h.payload, { definition: definition() });
    expect(result.created).toBe(true);
    expect(result.schema.defaultLocale).toBe('en');
    expect(result.schema.supportedLocales).toEqual(['en', 'fr']);
    expect(result.schema.fields.find((f) => f.name === 'title')?.localized).toBe(true);

    const doc = await rawDoc(result.schema.id);
    expect(doc.defaultLocale).toBe('en');
    expect(doc.supportedLocales).toEqual(['en', 'fr']);

    const found = await findSchemaBySlug(h.payload, 'lc_articles');
    expect(found?.defaultLocale).toBe('en');
    expect(found?.supportedLocales).toEqual(['en', 'fr']);
  });

  it('treats an unchanged republish as a no-op that still carries the locales', async () => {
    const again = await publishSchema(h.payload, { definition: definition() });
    expect(again.unchanged).toBe(true);
    expect(again.created).toBe(false);
    expect(again.schema.defaultLocale).toBe('en');
    expect(again.schema.supportedLocales).toEqual(['en', 'fr']);
  });

  it('updates the locales when a republish adds a locale', async () => {
    const result = await publishSchema(h.payload, { definition: definition({ supportedLocales: ['en', 'fr', 'es'] }) });
    expect(result.unchanged).toBe(false);
    expect(result.created).toBe(false);
    expect(result.schema.supportedLocales).toEqual(['en', 'fr', 'es']);
    expect((await rawDoc(result.schema.id)).supportedLocales).toEqual(['en', 'fr', 'es']);
  });

  it('keeps the locales when evolveSchema updates other properties', async () => {
    const result = await evolveSchema(h.payload, {
      definition: definition({ supportedLocales: ['en', 'fr', 'es'], label: 'Articles v2' }),
    });
    expect(result.unchanged).toBe(false);
    expect(result.schema.label).toBe('Articles v2');
    expect(result.schema.defaultLocale).toBe('en');
    expect(result.schema.supportedLocales).toEqual(['en', 'fr', 'es']);
  });

  it('stores and returns no locale keys for a V1 schema', async () => {
    const result = await publishSchema(h.payload, {
      definition: { slug: 'lc_plain', label: 'Plain', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'name', type: 'text' }] },
    });
    expect(result.schema).not.toHaveProperty('defaultLocale');
    expect(result.schema).not.toHaveProperty('supportedLocales');
    const doc = await rawDoc(result.schema.id);
    expect(doc.defaultLocale ?? null).toBeNull();
    expect(doc.supportedLocales ?? null).toBeNull();

    const again = await publishSchema(h.payload, {
      definition: { slug: 'lc_plain', label: 'Plain', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'name', type: 'text' }] },
    });
    expect(again.unchanged).toBe(true);
    expect(again.schema).not.toHaveProperty('defaultLocale');
    expect(again.schema).not.toHaveProperty('supportedLocales');
  });
});
