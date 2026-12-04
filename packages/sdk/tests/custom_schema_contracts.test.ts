import { describe, expect, it } from 'vitest'
import {
  ALLOWED_SYSTEM_RELATION_TARGETS,
  BUILTIN_CUSTOM_FIELD_TYPES,
  BUILTIN_STORAGE_ENGINES,
  CustomEntryRecordSchema,
  CustomFieldDefinitionSchema,
  CustomFieldTypeIdSchema,
  CustomFieldTypeSchema,
  CustomSchemaDefinitionSchema,
  CustomSchemaSlugSchema,
  PluginCapabilityScopeSchema,
  PluginRecordSchema,
  PluginRuntimeSchema,
  PluginSchemaDeclarationSchema,
  RESERVED_COLLECTION_SLUGS,
  StorageEngineSchema,
  parseCustomEntryData,
  validateCustomEntryData,
} from '@sartham/sdk/schemas/customEntryContracts'

const rbac = { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' } as const

function schema(extra: Record<string, unknown> = {}) {
  return {
    slug: 'job-listings',
    label: 'Job listings',
    storageEngine: 'jsonb',
    rbacRules: rbac,
    fields: [{ name: 'jobTitle', type: 'text', required: true }],
    ...extra,
  }
}

/** Small seeded generator (mulberry32) so property cases are reproducible. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = <T,>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T
const word = (r: () => number, n = 6) => 'f' + Array.from({ length: n }, () => 'abcdefghij'[Math.floor(r() * 10)]).join('')

describe('storage engine and field types', () => {
  it('lists builtin engines and 14 field types', () => {
    expect([...BUILTIN_STORAGE_ENGINES]).toEqual(['jsonb', 'table'])
    expect(BUILTIN_CUSTOM_FIELD_TYPES).toHaveLength(14)
  })

  it('defaults storage engine and accepts custom ids', () => {
    expect(StorageEngineSchema.parse(undefined)).toBe('jsonb')
    for (const id of ['postgres-partitioned', 'duckdb_local']) expect(StorageEngineSchema.parse(id)).toBe(id)
    for (const bad of ['MyDriver', 'bad driver', '../escape', '', 'a'.repeat(33)]) {
      expect(StorageEngineSchema.safeParse(bad).success, bad).toBe(false)
    }
  })

  it('rejects unknown field types and malformed extension types', () => {
    for (const bad of ['slider', 'markdown', 'ext:']) expect(CustomFieldTypeSchema.safeParse(bad).success).toBe(false)
    for (const ok of ['ext:acme:color-picker', 'ext:commerce:skuRef']) expect(CustomFieldTypeIdSchema.safeParse(ok).success).toBe(true)
    for (const bad of ['ext:', 'ext:acme', 'ext:acme:', 'ext::type', 'ext:BadNs:type']) {
      expect(CustomFieldTypeIdSchema.safeParse(bad).success, bad).toBe(false)
    }
  })
})

describe('schema slugs and field names', () => {
  it('rejects all 31 reserved slugs, custom, ext_ prefix and keys', () => {
    expect(RESERVED_COLLECTION_SLUGS).toHaveLength(31)
    for (const slug of [...RESERVED_COLLECTION_SLUGS, 'custom', 'ext_test', 'ext_', '__proto__', 'constructor', 'prototype']) {
      expect(CustomSchemaSlugSchema.safeParse(slug).success, slug).toBe(false)
    }
    expect(CustomSchemaSlugSchema.safeParse('job-listings').success).toBe(true)
  })

  it('rejects prototype and envelope keys as field names at top level and nested', () => {
    for (const name of ['__proto__', 'constructor', 'prototype', 'id', 'slug', 'status', 'aiBatchId', 'createdAt', 'updatedAt', 'schemaSlug']) {
      expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [{ name, type: 'text' }] })).success, name).toBe(false)
      const nested = { name: 'rows', type: 'array', fields: [{ name, type: 'text' }] }
      expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [nested] })).success, `nested ${name}`).toBe(false)
    }
  })

  it('validates table-mode identifiers', () => {
    const table = (slug: string, fields: unknown[] = [{ name: 'ticket_price', type: 'number' }]) =>
      CustomSchemaDefinitionSchema.safeParse(schema({ slug, storageEngine: 'table', fields }))
    expect(table('events').success).toBe(true)
    for (const bad of ['events; DROP TABLE users--', '123bad', 'my-table', 'select', 'a'.repeat(60)]) {
      expect(table(bad).success, bad).toBe(false)
    }
    expect(table('a'.repeat(59)).success).toBe(true)
    expect(table('events', [{ name: 'price";--', type: 'number' }]).success).toBe(false)
    expect(table('events', [{ name: 'order', type: 'number' }]).success).toBe(false)
    expect(table('events', [{ name: 'camelCase', type: 'number' }]).success).toBe(false)
  })
})

describe('fields', () => {
  it('parses all 14 types including nested arrays', () => {
    const fields = [
      { name: 'a1', type: 'text' },
      { name: 'a2', type: 'textarea' },
      { name: 'a3', type: 'number' },
      { name: 'a4', type: 'boolean' },
      { name: 'a5', type: 'date' },
      { name: 'a6', type: 'select', options: [{ label: 'One', value: 'one' }] },
      { name: 'a7', type: 'radio', options: [{ label: 'One', value: 'one' }] },
      { name: 'a8', type: 'checkboxGroup', options: [{ label: 'One', value: 'one' }] },
      { name: 'a9', type: 'tags' },
      { name: 'b1', type: 'richText' },
      { name: 'b2', type: 'relationship', relationTo: 'users', hasMany: true },
      { name: 'b3', type: 'upload', mediaPreset: 'image' },
      { name: 'b4', type: 'array', fields: [{ name: 'inner', type: 'array', fields: [{ name: 'leaf', type: 'text' }] }] },
      { name: 'b5', type: 'json' },
      { name: 'b6', type: 'ext:acme:color-picker' },
    ]
    const parsed = CustomSchemaDefinitionSchema.safeParse(schema({ fields }))
    expect(parsed.success).toBe(true)
  })

  it('rejects duplicates, excess depth, excess fields and excess options', () => {
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [{ name: 'a', type: 'text' }, { name: 'a', type: 'text' }] })).success).toBe(false)
    let deep: Record<string, unknown> = { name: 'leaf', type: 'text' }
    for (let i = 0; i < 8; i++) deep = { name: `n${i}`, type: 'array', fields: [deep] }
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [deep] })).success).toBe(false)
    let ok: Record<string, unknown> = { name: 'leaf', type: 'text' }
    for (let i = 0; i < 7; i++) ok = { name: `n${i}`, type: 'array', fields: [ok] }
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [ok] })).success).toBe(true)
    const many = Array.from({ length: 501 }, (_, i) => ({ name: `f${i}`, type: 'text' }))
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: many })).success).toBe(false)
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: many.slice(0, 100) })).success).toBe(true)
    const options = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: `v${i}` }))
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'pick', type: 'select', options: options(200) }).success).toBe(true)
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'pick', type: 'select', options: options(10_001) }).success).toBe(false)
  })

  it('gates unique and format by type and never stores none', () => {
    for (const type of ['text', 'number', 'date', 'select', 'radio']) {
      const extra = type === 'select' || type === 'radio' ? { options: [{ label: 'A', value: 'a' }] } : {}
      expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type, validation: { unique: true }, ...extra }).success, type).toBe(true)
    }
    for (const type of ['textarea', 'boolean', 'richText', 'checkboxGroup', 'tags', 'array', 'json']) {
      expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type, validation: { unique: true } }).success, type).toBe(false)
    }
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type: 'text', validation: { format: 'none' } }).success).toBe(false)
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type: 'number', validation: { format: 'email' } }).success).toBe(false)
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type: 'text', validation: { format: 'email' } }).success).toBe(true)
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'x', type: 'text', notAKnownKey: true }).success).toBe(false)
  })

  it('defaults liveSlotPublic to false and validates relation targets and presets', () => {
    expect(CustomFieldDefinitionSchema.parse({ name: 'x', type: 'text' }).liveSlotPublic).toBe(false)
    for (const t of [...ALLOWED_SYSTEM_RELATION_TARGETS, 'job-listings']) {
      expect(CustomFieldDefinitionSchema.safeParse({ name: 'r', type: 'relationship', relationTo: t }).success, t).toBe(true)
    }
    for (const t of ['audit-logs', 'billing-events', 'ext_test']) {
      expect(CustomFieldDefinitionSchema.safeParse({ name: 'r', type: 'relationship', relationTo: t }).success, t).toBe(false)
    }
    expect(CustomFieldDefinitionSchema.safeParse({ name: 'u', type: 'upload', mediaPreset: 'gif' }).success).toBe(false)
  })

  it('defaults ownerKind and requires ownerId for plugins', () => {
    expect(CustomSchemaDefinitionSchema.parse(schema()).ownerKind).toBe('user')
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ ownerKind: 'plugin' })).success).toBe(false)
    expect(CustomSchemaDefinitionSchema.safeParse(schema({ ownerKind: 'plugin', ownerId: 'bookings-pro' })).success).toBe(true)
  })
})

describe('validateCustomEntryData', () => {
  const def = CustomSchemaDefinitionSchema.parse(
    schema({
      fields: [
        { name: 'jobTitle', type: 'text', required: true, validation: { minLength: 3 } },
        { name: 'salary', type: 'number', validation: { min: 0 } },
        { name: 'level', type: 'select', options: [{ label: 'Jr', value: 'jr' }], defaultValue: 'jr' },
        { name: 'notes', type: 'json' },
        { name: 'perks', type: 'array', fields: [{ name: 'label', type: 'text', required: true }] },
      ],
    }),
  )

  it('applies defaults on create only and accepts explicit null for optional fields', () => {
    const created = validateCustomEntryData(def, { jobTitle: 'Engineer', salary: null })
    expect(created).toEqual({ success: true, data: { jobTitle: 'Engineer', salary: null, level: 'jr' } })
    expect(validateCustomEntryData(def, { salary: 5 }, 'update')).toEqual({ success: true, data: { salary: 5 } })
  })

  it('enforces required fields, nested arrays and unknown keys', () => {
    expect(validateCustomEntryData(def, {}).success).toBe(false)
    expect(validateCustomEntryData(def, { jobTitle: null }).success).toBe(false)
    expect(validateCustomEntryData(def, { jobTitle: 'ab' }).success).toBe(false)
    expect(validateCustomEntryData(def, { jobTitle: 'Engineer', perks: [{ label: 'Gym' }] }).success).toBe(true)
    const bad = validateCustomEntryData(def, { jobTitle: 'Engineer', perks: [{}] })
    expect(bad.success).toBe(false)
    if (!bad.success) expect(bad.errors[0]?.path).toBe('perks.0.label')
    expect(validateCustomEntryData(def, { jobTitle: 'Engineer', extra: 1 }).success).toBe(false)
  })

  it('rejects BigInt and prototype keys inside json values', () => {
    expect(validateCustomEntryData(def, { jobTitle: 'Engineer', notes: { n: BigInt(1) } }).success).toBe(false)
    const polluted = JSON.parse('{"jobTitle":"Engineer","notes":{"__proto__":{"x":1}}}')
    expect(validateCustomEntryData(def, polluted).success).toBe(false)
    expect(() => parseCustomEntryData(def, { salary: -1 })).toThrow(/Invalid custom entry data/)
  })
})

describe('plugin and entry records', () => {
  it('parses plugin contracts', () => {
    expect(PluginRuntimeSchema.parse(undefined)).toBe('wasm')
    expect(PluginRuntimeSchema.safeParse('native').success).toBe(false)
    expect(PluginCapabilityScopeSchema.safeParse('content:read').success).toBe(true)
    expect(PluginCapabilityScopeSchema.safeParse('root').success).toBe(false)
    const decl = PluginSchemaDeclarationSchema.parse({
      id: 'bookings-pro',
      name: 'Bookings',
      version: '1.0.0',
      networkAllowlist: ['api.example.com'],
      marketplaceSignature: 'sig',
      schemas: [schema({ ownerKind: 'plugin', ownerId: 'bookings-pro' })],
    })
    expect(decl.runtime).toBe('wasm')
    expect(PluginSchemaDeclarationSchema.safeParse({ id: 'X', name: 'n', version: '1' }).success).toBe(false)
    expect(PluginRecordSchema.safeParse({ pluginId: 'bookings-pro', namespace: 'n', recordKey: 'k', payload: {} }).success).toBe(true)
    expect(PluginRecordSchema.safeParse({ pluginId: 'bookings-pro', namespace: 'n', recordKey: '', payload: {} }).success).toBe(false)
    const now = new Date().toISOString()
    expect(CustomEntryRecordSchema.safeParse({ id: 1, schemaSlug: 'job-listings', slug: 'a', status: 'draft', data: {}, createdAt: now, updatedAt: now }).success).toBe(true)
  })

  it('resolves through the subpath import', async () => {
    const mod = await import('@sartham/sdk/schemas/customEntryContracts')
    expect(mod.CustomSchemaDefinitionSchema).toBeDefined()
  })
})

describe('properties', () => {
  it('Feature: v1-m4, Property 1: schema JSON round trip', () => {
    const r = rng(11)
    const types = ['text', 'number', 'boolean', 'date', 'tags', 'json', 'textarea'] as const
    for (let i = 0; i < 120; i++) {
      const fields = Array.from({ length: 1 + Math.floor(r() * 6) }, (_, j) => ({
        name: `${word(r)}${j}`,
        type: pick(r, types),
        required: r() > 0.5,
        liveSlotPublic: r() > 0.5,
      }))
      const parsed = CustomSchemaDefinitionSchema.parse(schema({ slug: `s-${word(r)}`, fields }))
      expect(CustomSchemaDefinitionSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
    }
  })

  it('Feature: v1-m4, Property 3: reserved and prototype keys rejected at every depth', () => {
    const r = rng(33)
    const keys = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'id', 'schemaSlug', 'slug', 'status', 'aiBatchId', 'createdAt', 'updatedAt']
    for (let i = 0; i < 130; i++) {
      const bad = pick(r, keys)
      let node: Record<string, unknown> = { name: bad, type: 'text' }
      const depth = Math.floor(r() * 6)
      for (let d = 0; d < depth; d++) node = { name: `w${d}`, type: 'array', fields: [node] }
      expect(CustomSchemaDefinitionSchema.safeParse(schema({ fields: [node] })).success, `${bad}@${depth}`).toBe(false)
    }
    for (let i = 0; i < 100; i++) {
      const slug = pick(r, [...RESERVED_COLLECTION_SLUGS, 'custom', `ext_${word(r)}`, ...keys])
      expect(CustomSchemaSlugSchema.safeParse(slug).success, slug).toBe(false)
    }
  })

  it('Feature: v1-m4, Property 4: unique and format gated by type, liveSlotPublic defaults false', () => {
    const r = rng(44)
    for (let i = 0; i < 200; i++) {
      const type = pick(r, BUILTIN_CUSTOM_FIELD_TYPES)
      const validation = { ...(r() > 0.5 ? { unique: true } : {}), ...(r() > 0.5 ? { format: 'email' as const } : {}) }
      const field: Record<string, unknown> = { name: word(r), type, validation }
      if (type === 'select' || type === 'radio' || type === 'checkboxGroup') field.options = [{ label: 'A', value: 'a' }]
      if (type === 'relationship') field.relationTo = 'users'
      const res = CustomFieldDefinitionSchema.safeParse(field)
      if (res.success) {
        if (res.data.validation?.unique) expect(['text', 'number', 'date', 'select', 'radio']).toContain(type)
        if (res.data.validation?.format) expect(type).toBe('text')
        expect(res.data.liveSlotPublic).toBe(false)
      }
    }
  })
})
