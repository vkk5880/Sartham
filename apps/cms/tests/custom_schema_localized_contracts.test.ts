import { describe, expect, it } from 'vitest';
import {
  CustomEntryRecordSchema,
  CustomFieldDefinitionSchema,
  CustomSchemaBlueprintSchema,
  CustomSchemaDefinitionSchema,
  DEFAULT_SCHEMA_LOCALE,
  LOCALE_CODE_REGEX,
  LocaleCodeSchema,
  MAX_SCHEMA_LOCALES,
  PluginSchemaDeclarationSchema,
  SupportedLocalesSchema,
  resolveSchemaLocaleConfig,
} from '@sartham/sdk/schemas/customEntryContracts';

const rbac = { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' };

const baseSchema = (extra: Record<string, unknown> = {}, fields: unknown[] = [{ name: 'title', type: 'text' }]) => ({
  slug: 'articles',
  label: 'Articles',
  fields,
  rbacRules: rbac,
  ...extra,
});

describe('V1 backward compatibility', () => {
  it('parses a V1 schema without locale metadata and adds none', () => {
    const r = CustomSchemaDefinitionSchema.safeParse(baseSchema());
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.defaultLocale).toBeUndefined();
    expect(r.data.supportedLocales).toBeUndefined();
    expect('localized' in r.data.fields[0]!).toBe(false);
  });

  it('parses a V1 entry record without translations or locale', () => {
    const r = CustomEntryRecordSchema.safeParse({
      id: 1,
      schemaSlug: 'articles',
      slug: 'hello',
      status: 'published',
      data: { title: 'Hi' },
      createdAt: 'a',
      updatedAt: 'b',
    });
    expect(r.success).toBe(true);
  });
});

describe('localized schema', () => {
  const localized = baseSchema(
    { defaultLocale: 'en', supportedLocales: ['en', 'fr', 'es-MX'] },
    [{ name: 'title', type: 'text', localized: true, validation: { unique: true } }],
  );

  it('parses the plan schema', () => {
    const r = CustomSchemaDefinitionSchema.safeParse(localized);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.supportedLocales).toEqual(['en', 'fr', 'es-MX']);
    expect(r.data.fields[0]!.localized).toBe(true);
  });

  it('blueprint and plugin declaration inherit locale fields', () => {
    expect(CustomSchemaBlueprintSchema.safeParse(localized).success).toBe(true);
    expect(CustomSchemaBlueprintSchema.safeParse({ ...localized, defaultLocale: 'de' }).success).toBe(false);
    const plugin = { id: 'my-plugin', name: 'P', version: '1.0.0', schemas: [localized] };
    expect(PluginSchemaDeclarationSchema.safeParse(plugin).success).toBe(true);
    expect(
      PluginSchemaDeclarationSchema.safeParse({ ...plugin, schemas: [{ ...localized, supportedLocales: ['en', 'EN'] }] }).success,
    ).toBe(false);
  });

  it('rejects bad locale codes', () => {
    for (const bad of ['../en', 'en/US', 'constructor', '__proto__', 'prototype', 'e', 'en_US', '', 'en\n']) {
      expect(LocaleCodeSchema.safeParse(bad).success, bad).toBe(false);
      expect(CustomSchemaDefinitionSchema.safeParse(baseSchema({ supportedLocales: [bad] })).success, bad).toBe(false);
    }
    expect(LocaleCodeSchema.safeParse(5).success).toBe(false);
    expect(LocaleCodeSchema.safeParse('en-' + 'a'.repeat(40)).success).toBe(false);
  });

  it('rejects duplicate supported locales, case-insensitively', () => {
    expect(SupportedLocalesSchema.safeParse(['en', 'en']).success).toBe(false);
    expect(SupportedLocalesSchema.safeParse(['en', 'EN']).success).toBe(false);
    expect(SupportedLocalesSchema.safeParse(['en-us', 'en-US']).success).toBe(false);
  });

  it('bounds supported locales to 1..32', () => {
    expect(MAX_SCHEMA_LOCALES).toBe(32);
    const mk = (n: number) => Array.from({ length: n }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}-${i + 10}`);
    expect(SupportedLocalesSchema.safeParse(mk(32)).success).toBe(true);
    expect(SupportedLocalesSchema.safeParse(mk(33)).success).toBe(false);
    expect(SupportedLocalesSchema.safeParse([]).success).toBe(false);
  });

  it('requires defaultLocale to be in supportedLocales', () => {
    expect(CustomSchemaDefinitionSchema.safeParse(baseSchema({ defaultLocale: 'de', supportedLocales: ['en', 'fr'] })).success).toBe(false);
    expect(CustomSchemaDefinitionSchema.safeParse(baseSchema({ defaultLocale: 'EN', supportedLocales: ['en', 'fr'] })).success).toBe(true);
    expect(CustomSchemaDefinitionSchema.safeParse(baseSchema({ defaultLocale: 'de' })).success).toBe(true);
  });

  it('rejects localized on relationship and upload', () => {
    const rel = CustomFieldDefinitionSchema.safeParse({ name: 'author', type: 'relationship', relationTo: 'users', localized: true });
    expect(rel.success).toBe(false);
    const up = CustomFieldDefinitionSchema.safeParse({ name: 'cover', type: 'upload', localized: true });
    expect(up.success).toBe(false);
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'cover', type: 'upload', localized: false }).success).toBe(true);
  });

  it('allows localized fields with a single locale', () => {
    const r = CustomSchemaDefinitionSchema.safeParse(baseSchema({}, [{ name: 'title', type: 'text', localized: true }]));
    expect(r.success).toBe(true);
  });
});

describe('locale canonicalization', () => {
  it('canonicalizes case', () => {
    expect(LocaleCodeSchema.parse('en-us')).toBe('en-US');
    expect(LocaleCodeSchema.parse('EN')).toBe('en');
    expect(LocaleCodeSchema.parse('zh-hant-tw')).toBe('zh-Hant-TW');
    expect(LocaleCodeSchema.parse('es-mx')).toBe('es-MX');
    expect(LocaleCodeSchema.parse('de-1996')).toBe('de-1996');
    expect(LocaleCodeSchema.parse('de-CH-1996')).toBe('de-CH-1996');
  });

  it('canonicalizes inside schemas', () => {
    const r = CustomSchemaDefinitionSchema.parse(baseSchema({ defaultLocale: 'EN-us', supportedLocales: ['en-us', 'FR'] }));
    expect(r.defaultLocale).toBe('en-US');
    expect(r.supportedLocales).toEqual(['en-US', 'fr']);
  });

  it('exports the regex and default', () => {
    expect(DEFAULT_SCHEMA_LOCALE).toBe('en');
    expect(LOCALE_CODE_REGEX.test('hi-IN')).toBe(true);
    expect(LOCALE_CODE_REGEX.test('../en')).toBe(false);
  });
});

describe('resolveSchemaLocaleConfig', () => {
  it('nothing set', () => {
    expect(resolveSchemaLocaleConfig({})).toEqual({ defaultLocale: 'en', supportedLocales: ['en'], isMultiLocale: false });
  });
  it('only default', () => {
    expect(resolveSchemaLocaleConfig({ defaultLocale: 'fr' })).toEqual({
      defaultLocale: 'fr',
      supportedLocales: ['fr'],
      isMultiLocale: false,
    });
  });
  it('only supported', () => {
    expect(resolveSchemaLocaleConfig({ supportedLocales: ['de', 'en'] })).toEqual({
      defaultLocale: 'de',
      supportedLocales: ['de', 'en'],
      isMultiLocale: true,
    });
  });
  it('both', () => {
    expect(resolveSchemaLocaleConfig({ defaultLocale: 'en', supportedLocales: ['fr', 'en'] })).toEqual({
      defaultLocale: 'en',
      supportedLocales: ['fr', 'en'],
      isMultiLocale: true,
    });
  });
  it('accepts a parsed schema', () => {
    const s = CustomSchemaDefinitionSchema.parse(baseSchema({ supportedLocales: ['en', 'fr'] }));
    expect(resolveSchemaLocaleConfig(s).isMultiLocale).toBe(true);
  });
});

describe('entry record translations', () => {
  const rec = {
    id: 1,
    schemaSlug: 'articles',
    slug: 'hello',
    status: 'published',
    data: {},
    createdAt: 'a',
    updatedAt: 'b',
  };
  it('accepts translations and locale', () => {
    const r = CustomEntryRecordSchema.safeParse({ ...rec, locale: 'fr', translations: { fr: { title: 'Salut' }, 'es-MX': { title: 'Hola' } } });
    expect(r.success).toBe(true);
  });
  it('rejects bad translation locales and non-object values', () => {
    expect(CustomEntryRecordSchema.safeParse({ ...rec, translations: { '../en': { title: 'x' } } }).success).toBe(false);
    expect(CustomEntryRecordSchema.safeParse({ ...rec, translations: { fr: 'x' } }).success).toBe(false);
    expect(CustomEntryRecordSchema.safeParse({ ...rec, locale: 'constructor' }).success).toBe(false);
    const evil = JSON.parse('{"__proto__": {"title": "x"}}');
    expect(CustomEntryRecordSchema.safeParse({ ...rec, translations: evil }).success).toBe(false);
  });
});
