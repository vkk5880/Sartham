import { CustomFieldDefinitionSchema } from '@sartham/sdk/schemas/customEntryContracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ZodSchemaCompiler,
  compileCustomSchema,
  hasCustomFieldValidator,
  invalidateSchemaCache,
  isSafeRegexPattern,
  listRegisteredCustomFieldValidators,
  registerCustomFieldValidator,
  resetSchemaCompilerCache,
  schemaCompiler,
} from '@/lib/schemas/validator';

const properties = {
  id: 1,
  slug: 'properties',
  schemaVersion: 1,
  updatedAt: '2026-12-01T00:00:00.000Z',
  fields: [
    { name: 'title', type: 'text', required: true, validation: { minLength: 3 }, liveSlotPublic: false },
    { name: 'price', type: 'number', validation: { min: 0 }, liveSlotPublic: false },
    { name: 'email', type: 'text', validation: { format: 'email' as const }, liveSlotPublic: false },
    {
      name: 'amenities',
      type: 'array',
      liveSlotPublic: false,
      fields: [{ name: 'label', type: 'text', required: true, liveSlotPublic: false }],
    },
    { name: 'type', type: 'select', options: [{ label: 'House', value: 'house' }, { label: 'Flat', value: 'flat' }], liveSlotPublic: false },
  ],
};

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

afterEach(() => resetSchemaCompilerCache());

describe('compileCustomSchema', () => {
  it('rejects bad payloads with field errors and accepts valid ones', () => {
    const c = compileCustomSchema(properties);
    const bad = c.validate({ title: 'Nice house', price: -50 });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.errors.map((e) => e.path)).toContain('price');
    const badEmail = c.validate({ title: 'Nice house', email: 'nope' });
    expect(badEmail.success).toBe(false);
    if (!badEmail.success) expect(badEmail.errors[0]?.path).toBe('email');
    const ok = c.validate({ title: 'Nice house', price: 250000, email: 'a@b.co', amenities: [{ label: 'Pool' }], type: 'house' });
    expect(ok.success).toBe(true);
  });

  it('validates partial payloads', () => {
    const c = compileCustomSchema(properties);
    expect(c.validatePartial({ price: 250000 }).success).toBe(true);
    expect(c.validatePartial({ price: -1 }).success).toBe(false);
  });

  it('rejects unknown and prototype keys at the root and nested', () => {
    const c = compileCustomSchema(properties);
    expect(c.validate({ title: 'abc', extra: 1 }).success).toBe(false);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(c.validate(JSON.parse(`{"title":"abc","${key}":{"x":1}}`)).success, key).toBe(false);
      expect(c.validate(JSON.parse(`{"title":"abc","amenities":[{"label":"a","${key}":1}]}`)).success, `nested ${key}`).toBe(false);
    }
  });

  it('enforces the byte and depth limits', () => {
    const c = compileCustomSchema({ ...properties, fields: [{ name: 'blob', type: 'json', liveSlotPublic: false }] });
    expect(c.validate({ blob: 'x'.repeat(1024 * 1024 + 10) }).success).toBe(false);
    const small = compileCustomSchema({ ...properties, fields: [{ name: 'blob', type: 'json', liveSlotPublic: false }] }, { maxBytes: 100 });
    expect(small.validate({ blob: 'x'.repeat(200) }).success).toBe(false);
    let deep: unknown = 1;
    for (let i = 0; i < 9; i++) deep = { n: deep };
    expect(c.validate({ blob: deep }).success).toBe(false);
    expect(c.validate({ blob: { a: { b: 1 } } }).success).toBe(true);
  });

  it('fails closed on unregistered types and unsafe patterns', () => {
    expect(() => compileCustomSchema({ fields: [{ name: 'p', type: 'ext:geo:unknown', liveSlotPublic: false }] })).toThrow(/No validator/);
    expect(() => compileCustomSchema({ fields: [{ name: 'p', type: 'text', validation: { pattern: '(a+)+' }, liveSlotPublic: false }] })).toThrow(/unsafe/);
  });

  it('supports registered extension validators', () => {
    registerCustomFieldValidator('ext:geo:point', () => z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number() }));
    expect(hasCustomFieldValidator('ext:geo:point')).toBe(true);
    expect(listRegisteredCustomFieldValidators()).toContain('text');
    expect(listRegisteredCustomFieldValidators()).toHaveLength(15);
    const c = compileCustomSchema({ fields: [{ name: 'loc', type: 'ext:geo:point', liveSlotPublic: false }] });
    expect(c.validate({ loc: { lat: 10, lng: 20 } }).success).toBe(true);
    expect(c.validate({ loc: { lat: 100, lng: 20 } }).success).toBe(false);
    expect(() => registerCustomFieldValidator('slider', () => z.any())).toThrow();
  });

  it('validates a warm 20-field schema in under 1 ms', () => {
    const fields = Array.from({ length: 20 }, (_, i) => ({ name: `f${i}`, type: 'text', liveSlotPublic: false }));
    const schema = { id: 9, slug: 'big', schemaVersion: 1, updatedAt: 'x', fields };
    const data = Object.fromEntries(fields.map((f) => [f.name, 'value']));
    const c = schemaCompiler.compile(schema);
    for (let i = 0; i < 50; i++) c.validate(data);
    const runs = 200;
    const start = performance.now();
    for (let i = 0; i < runs; i++) schemaCompiler.compile(schema).validate(data);
    expect((performance.now() - start) / runs).toBeLessThan(1);
  });
});

describe('isSafeRegexPattern', () => {
  it('rejects ReDoS-prone, oversized and malformed patterns', () => {
    for (const p of ['(a+)+', '([a-zA-Z]+)*', '(a|aa)+', 'a'.repeat(513), '[unclosed', '(abc', '(?=a)+', '(?!a)*', '.*.*', '[^x]+[^x]*', 'a*a*']) {
      expect(isSafeRegexPattern(p), p).toBe(false);
    }
  });
  it('accepts safe patterns', () => {
    for (const p of ['^[A-Z]{2,4}-[0-9]{1,6}$', '(?:-[a-z0-9]+)*', '^[a-z0-9]+(?:-[a-z0-9]+)*$', '\\d{3}', '\\d+.*', '\\S+\\d+', '^[a-z]+@[a-z]+\\.com$']) {
      expect(isSafeRegexPattern(p), p).toBe(true);
    }
  });
});

describe('pattern contract', () => {
  it('rejects unsafe patterns when a schema definition is parsed for publish', () => {
    const field = (pattern: string) => CustomFieldDefinitionSchema.safeParse({ name: 'code', type: 'text', validation: { pattern } });
    expect(field('(a+)+').success).toBe(false);
    expect(field('\\d+.*').success).toBe(true);
  });
});

describe('ZodSchemaCompiler cache', () => {
  it('never serves a stale validator for a recreated schema with the same slug and version', () => {
    const a = schemaCompiler.compile({ ...properties, id: 1 });
    const recreated = { ...properties, id: 2, updatedAt: '2026-12-02T00:00:00.000Z', fields: [{ name: 'other', type: 'text', liveSlotPublic: false }] };
    const b = schemaCompiler.compile(recreated);
    expect(b).not.toBe(a);
    expect(b.validate({ other: 'x' }).success).toBe(true);
  });

  it('invalidates by id, by slug and entirely', () => {
    schemaCompiler.compile({ ...properties, id: 1 });
    schemaCompiler.compile({ ...properties, id: 2, slug: 'other' });
    expect(schemaCompiler.size).toBe(2);
    invalidateSchemaCache(1);
    expect(schemaCompiler.size).toBe(1);
    invalidateSchemaCache('other');
    expect(schemaCompiler.size).toBe(0);
    schemaCompiler.compile({ ...properties, id: 3 });
    invalidateSchemaCache();
    expect(schemaCompiler.size).toBe(0);
  });

  it('recompiles on version or updatedAt bumps', () => {
    const a = schemaCompiler.compile(properties);
    expect(schemaCompiler.compile(properties)).toBe(a);
    expect(schemaCompiler.compile({ ...properties, schemaVersion: 2 })).not.toBe(a);
    const c = schemaCompiler.compile({ ...properties, schemaVersion: 2 });
    expect(schemaCompiler.compile({ ...properties, schemaVersion: 2, updatedAt: 'later' })).not.toBe(c);
  });

  it('evicts the oldest entry past the LRU bound', () => {
    const small = new ZodSchemaCompiler({ maxEntries: 2 });
    const first = small.compile({ ...properties, id: 'a' });
    small.compile({ ...properties, id: 'b' });
    small.compile({ ...properties, id: 'c' });
    expect(small.size).toBe(2);
    expect(small.compile({ ...properties, id: 'a' })).not.toBe(first);
  });
});

describe('properties', () => {
  it('Feature: v1-m4, Property 6: patterns over 512 characters are always rejected', () => {
    const r = rng(6);
    const alphabet = 'abc[]()+*?{}^$\\d-|.';
    for (let i = 0; i < 150; i++) {
      const len = 513 + Math.floor(r() * 400);
      const p = Array.from({ length: len }, () => alphabet[Math.floor(r() * alphabet.length)]).join('');
      expect(isSafeRegexPattern(p)).toBe(false);
    }
  });

  it('Feature: v1-m4, Property 7: the cache never serves a stale schema revision', () => {
    const r = rng(7);
    for (let i = 0; i < 120; i++) {
      const id = Math.floor(r() * 5);
      let version = 0;
      let latest: ReturnType<typeof schemaCompiler.compile> | undefined;
      const steps = 1 + Math.floor(r() * 4);
      for (let s = 0; s < steps; s++) {
        version += 1;
        const min = Math.floor(r() * 10);
        latest = schemaCompiler.compile({
          id,
          slug: `s${id}`,
          schemaVersion: version,
          updatedAt: `i${i}t${version}`,
          fields: [{ name: 'n', type: 'number', required: true, validation: { min }, liveSlotPublic: false }],
        });
        expect(latest.validate({ n: min }).success).toBe(true);
        expect(latest.validate({ n: min - 1 }).success).toBe(false);
      }
      const again = schemaCompiler.compile({ id, slug: `s${id}`, schemaVersion: version, updatedAt: `i${i}t${version}`, fields: [] });
      expect(again).toBe(latest);
      invalidateSchemaCache(r() > 0.5 ? id : `s${id}`);
      const fresh = schemaCompiler.compile({ id, slug: `s${id}`, schemaVersion: version, updatedAt: `i${i}t${version}`, fields: [] });
      expect(fresh).not.toBe(latest);
    }
  });
});
