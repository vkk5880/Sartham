import { describe, expect, it } from 'vitest'
import cmsPackageJson from '../../../apps/cms/package.json'
import * as migrator from '../src/features/migrator'
import * as barrel from '../src/index'

// The SDK has no @types/node, so fs is obtained via process.getBuiltinModule
// (Node 22.3+) with a minimal local type instead of a `node:` import.
const fs = (
  globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }
).process.getBuiltinModule('node:fs') as { readFileSync(path: URL | string, encoding: 'utf8'): string }
const readFileSync = fs.readFileSync

const {
  MIGRATOR_JOB_STATUSES,
  MIGRATOR_SOURCE_TYPES,
  MigratorCptMappingSchema,
  MigratorJobCheckpointSchema,
  MigratorJobStatusSchema,
  MigratorProgressEventSchema,
  MigratorSourceConfigSchema,
  MigratorSourceTypeSchema,
  WxrParsedItemSchema,
} = migrator

const wxr = (over: Record<string, unknown> = {}) => ({ sourceType: 'wxr', stagingFilePath: 'export.xml', ...over })
const rest = (over: Record<string, unknown> = {}) => ({ sourceType: 'rest', siteUrl: 'https://example.com', ...over })
const item = (over: Record<string, unknown> = {}) => ({
  wpId: 12,
  postType: 'post',
  title: 'Hello',
  slug: 'hello',
  status: 'publish',
  link: 'https://example.com/hello/',
  contentHtml: '<p>Hi</p>',
  ...over,
})

describe('constants and enums', () => {
  it('exposes source types and job statuses', () => {
    expect([...MIGRATOR_SOURCE_TYPES]).toEqual(['wxr', 'rest'])
    expect([...MIGRATOR_JOB_STATUSES]).toEqual(['queued', 'processing', 'completed', 'failed', 'cancelled'])
    expect(MigratorSourceTypeSchema.safeParse('wxr').success).toBe(true)
    expect(MigratorSourceTypeSchema.safeParse('csv').success).toBe(false)
    expect(MigratorJobStatusSchema.safeParse('cancelled').success).toBe(true)
    expect(MigratorJobStatusSchema.safeParse('done').success).toBe(false)
  })
})

describe('MigratorSourceConfigSchema', () => {
  it('accepts valid wxr and rest configs and applies defaults', () => {
    const a = MigratorSourceConfigSchema.parse(wxr())
    expect(a.downloadMedia).toBe(true)
    expect(a.createRedirects).toBe(true)
    const b = MigratorSourceConfigSchema.parse(rest({ downloadMedia: false, cptMappings: { product: 'posts' } }))
    expect(b.downloadMedia).toBe(false)
    expect(b.cptMappings).toEqual({ product: 'posts' })
  })

  it('requires stagingFilePath for wxr and siteUrl for rest', () => {
    expect(MigratorSourceConfigSchema.safeParse({ sourceType: 'wxr' }).success).toBe(false)
    expect(MigratorSourceConfigSchema.safeParse({ sourceType: 'rest' }).success).toBe(false)
  })

  it.each([
    '../evil.xml',
    '/etc/passwd',
    '\\evil.xml',
    'C:\\x.xml',
    'C:/x.xml',
    'a\\..\\b.xml',
    'a/../b.xml',
    '%2e%2e/x.xml',
    '%2E%2E/x.xml',
    '%252e%252e/x.xml',
    '..%2fx.xml',
    'a\0b.xml',
    'a%00b.xml',
    '',
  ])('rejects unsafe stagingFilePath %j', (p) => {
    expect(MigratorSourceConfigSchema.safeParse(wxr({ stagingFilePath: p })).success).toBe(false)
  })

  it('accepts a relative nested staging path', () => {
    expect(MigratorSourceConfigSchema.safeParse(wxr({ stagingFilePath: 'abc/export-1.xml' })).success).toBe(true)
  })

  it.each(['ftp://x', 'not a url', 'https://u:p@x.com', 'javascript:alert(1)', 'https://:p@x.com'])(
    'rejects siteUrl %j',
    (u) => {
      expect(MigratorSourceConfigSchema.safeParse(rest({ siteUrl: u })).success).toBe(false)
    },
  )

  it('rejects unknown keys', () => {
    expect(MigratorSourceConfigSchema.safeParse(wxr({ extra: 1 })).success).toBe(false)
  })

  it('rejects an own __proto__ key from JSON.parse', () => {
    const bad = JSON.parse('{"sourceType":"rest","siteUrl":"https://e.com","cptMappings":{"__proto__":"posts"}}')
    expect(MigratorSourceConfigSchema.safeParse(bad).success).toBe(false)
    expect(MigratorCptMappingSchema.safeParse(JSON.parse('{"__proto__":"posts"}')).success).toBe(false)
  })
})

describe('MigratorCptMappingSchema', () => {
  it('accepts valid mappings', () => {
    expect(MigratorCptMappingSchema.safeParse({ product: 'posts', 'my_type-2': 'pages' }).success).toBe(true)
  })

  it.each(['constructor', 'prototype'])('rejects prototype key %s', (k) => {
    expect(MigratorCptMappingSchema.safeParse({ [k]: 'posts' }).success).toBe(false)
  })

  it('rejects prototype values', () => {
    expect(MigratorCptMappingSchema.safeParse({ product: '__proto__' }).success).toBe(false)
    expect(MigratorCptMappingSchema.safeParse({ product: 'constructor' }).success).toBe(false)
  })

  it.each([
    'users',
    'audit-logs',
    '_custom_schemas',
    'custom_schemas',
    'site-settings',
    'system-settings',
    'theme-tokens',
    'header',
    'footer',
    'seo-settings',
    'billing-settings',
    'email-settings',
    'ai-settings',
    'jobs',
    'media',
    'redirects',
    'pending-approvals',
    'plugin-records',
  ])('rejects protected target %s', (t) => {
    expect(MigratorCptMappingSchema.safeParse({ product: t }).success).toBe(false)
  })

  it('rejects bad key and target shapes', () => {
    expect(MigratorCptMappingSchema.safeParse({ 'Bad Key': 'posts' }).success).toBe(false)
    expect(MigratorCptMappingSchema.safeParse({ product: 'Bad/Target' }).success).toBe(false)
    expect(MigratorCptMappingSchema.safeParse({ product: '' }).success).toBe(false)
    expect(MigratorCptMappingSchema.safeParse({ product: 5 }).success).toBe(false)
  })
})

describe('MigratorJobCheckpointSchema', () => {
  it('accepts a full checkpoint', () => {
    expect(
      MigratorJobCheckpointSchema.safeParse({
        sourceType: 'rest',
        byteOffset: 0,
        wpPostType: 'post',
        wpPage: 1,
        processedCount: 10,
        skippedCount: 1,
        redirectCount: 2,
        mediaCount: 3,
        warnings: ['w'],
        lastWpId: 'abc',
      }).success,
    ).toBe(true)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'wxr' }).success).toBe(true)
  })

  it.each(['byteOffset', 'processedCount', 'skippedCount', 'redirectCount', 'mediaCount'])('rejects bad %s', (k) => {
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'wxr', [k]: -1 }).success).toBe(false)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'wxr', [k]: 1.5 }).success).toBe(false)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'wxr', [k]: '1' }).success).toBe(false)
  })

  it('rejects wpPage < 1, bad wpPostType and oversized warnings', () => {
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'rest', wpPage: 0 }).success).toBe(false)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'rest', wpPostType: 'Bad Type' }).success).toBe(false)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'rest', warnings: Array(101).fill('w') }).success).toBe(false)
    expect(MigratorJobCheckpointSchema.safeParse({ sourceType: 'rest', warnings: ['x'.repeat(301)] }).success).toBe(false)
  })
})

describe('MigratorProgressEventSchema', () => {
  const ev = {
    jobId: 'j1',
    status: 'processing',
    processedCount: 1,
    skippedCount: 0,
    mediaCount: 0,
    redirectCount: 0,
    updatedAt: '2025-01-01T00:00:00.000Z',
  }
  it('accepts a valid event', () => {
    expect(MigratorProgressEventSchema.safeParse(ev).success).toBe(true)
    expect(MigratorProgressEventSchema.safeParse({ ...ev, message: 'ok' }).success).toBe(true)
  })
  it('rejects bad status and negative counters', () => {
    expect(MigratorProgressEventSchema.safeParse({ ...ev, status: 'x' }).success).toBe(false)
    expect(MigratorProgressEventSchema.safeParse({ ...ev, processedCount: -1 }).success).toBe(false)
    expect(MigratorProgressEventSchema.safeParse({ ...ev, mediaCount: 0.5 }).success).toBe(false)
  })
})

describe('WxrParsedItemSchema', () => {
  it('accepts a valid item and optional fields', () => {
    expect(WxrParsedItemSchema.safeParse(item()).success).toBe(true)
    expect(
      WxrParsedItemSchema.safeParse(
        item({
          wpId: 'x1',
          link: '/hello/',
          pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000',
          excerptHtml: '<p>e</p>',
          categories: ['a'],
          tags: ['b'],
          parentWpId: 3,
        }),
      ).success,
    ).toBe(true)
  })

  it('allows an empty slug only for attachments', () => {
    expect(WxrParsedItemSchema.safeParse(item({ slug: '' })).success).toBe(false)
    expect(
      WxrParsedItemSchema.safeParse(
        item({ slug: '', postType: 'attachment', attachmentUrl: 'https://example.com/a.png' }),
      ).success,
    ).toBe(true)
  })

  it.each(['a/b', 'a\\b', '..', 'a..b/c', 'a\0b', '../x'])('rejects slug %j', (slug) => {
    expect(WxrParsedItemSchema.safeParse(item({ slug })).success).toBe(false)
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.com/x', 'ftp://x/y', 'relative/path', '/a\\b', ''])(
    'rejects link %j',
    (link) => {
      expect(WxrParsedItemSchema.safeParse(item({ link })).success).toBe(false)
    },
  )

  it('rejects non-http attachmentUrl and unknown keys', () => {
    expect(WxrParsedItemSchema.safeParse(item({ attachmentUrl: 'javascript:1' })).success).toBe(false)
    expect(WxrParsedItemSchema.safeParse(item({ attachmentUrl: 'ftp://x/a.png' })).success).toBe(false)
    expect(WxrParsedItemSchema.safeParse(item({ extra: 1 })).success).toBe(false)
  })
})

describe('root barrel', () => {
  it('re-exports every migrator runtime contract with identical references', () => {
    for (const name of Object.keys(migrator)) {
      expect((barrel as Record<string, unknown>)[name]).toBe((migrator as Record<string, unknown>)[name])
    }
    expect(Object.keys(migrator).sort()).toEqual(
      [
        'MIGRATOR_JOB_STATUSES',
        'MIGRATOR_SOURCE_TYPES',
        'MigratorCptMappingSchema',
        'MigratorJobCheckpointSchema',
        'MigratorJobStatusSchema',
        'MigratorProgressEventSchema',
        'MigratorSourceConfigSchema',
        'MigratorSourceTypeSchema',
        'WxrParsedItemSchema',
      ].sort(),
    )
  })

  it('does not collide with other feature exports', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(src).toContain("export * from './features/migrator'")
  })
})

describe('browser safety', () => {
  it('imports no Node built-ins or payload', () => {
    const src = readFileSync(new URL('../src/features/migrator.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/from\s+['"]node:/)
    expect(src).not.toMatch(/from\s+['"](fs|path|stream|crypto|os|url|buffer)['"]/)
    expect(src).not.toMatch(/from\s+['"]payload/)
    expect(src).not.toMatch(/require\(/)
  })
})

describe('apps/cms migrator pins', () => {
  const pkg = cmsPackageJson as unknown as {
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  const pins = [
    pkg.dependencies.sax,
    pkg.devDependencies['@types/sax'],
    pkg.dependencies['@payloadcms/plugin-redirects'],
  ]
  it('uses the exact target versions', () => {
    expect(pkg.dependencies.sax).toBe('1.6.1')
    expect(pkg.devDependencies['@types/sax']).toBe('1.2.7')
    expect(pkg.dependencies['@payloadcms/plugin-redirects']).toBe('3.94.2')
  })
  it('has no ranges or latest', () => {
    for (const v of pins) {
      expect(v).toBeTypeOf('string')
      expect(v.startsWith('^')).toBe(false)
      expect(v.startsWith('~')).toBe(false)
      expect(v).not.toBe('latest')
    }
  })
})
