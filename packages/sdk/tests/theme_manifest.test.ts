import { describe, expect, it } from 'vitest'
import * as manifestModule from '../src/themes/manifestSchema'
import {
  LiveSlotModeSchema,
  MAX_THEME_MANIFEST_BYTES,
  RESERVED_LIVE_SLOT_NAMES,
  RESERVED_THEME_SLUGS,
  RoutePolicySchema,
  SafeCssVarNameSchema,
  SafePreviewImageEntrypointSchema,
  SafeRelativeEntrypointSchema,
  SafeStylesEntrypointSchema,
  SafeThemeSlugSchema,
  SafeUiEntrypointSchema,
  ThemeCustomSettingFieldSchema,
  ThemeCustomSlotDefinitionSchema,
  ThemeLicenseSchema,
  ThemeManifestSchema,
  parseThemeManifestJson,
} from '../src/themes/manifestSchema'

const manifest = (): Record<string, any> => ({
  slug: 'editorial-newsroom',
  name: 'Editorial Newsroom',
  version: '1.0.0',
  license: 'MIT',
  author: { name: 'Sartham' },
  engineCompatibility: { cms: '>=1.0.0', react: '19.3.1', tailwind: '4.3.5' },
  entrypoints: { styles: './dist/styles.css', ui: './dist/ui.esm.js', previewImage: './assets/preview.webp' },
  templates: ['home', 'post-classic', 'blog-index'],
  puckBlocks: ['Hero', 'FeatureGrid'],
  settings: {
    colorScheme: { type: 'select', options: ['auto', 'light', 'dark'], default: 'auto' },
    radius: { type: 'range', min: 0, max: 1.25, step: 0.125, unit: 'rem', default: 0.625, cssVar: '--radius' },
    primary: { type: 'oklch', default: 'oklch(0.205 0 0)', darkDefault: 'oklch(0.922 0 0)', cssVar: '--primary' },
    headingFont: { type: 'font', default: 'Newsreader', cssVar: '--font-heading' },
    showReadingProgress: { type: 'boolean', default: true },
  },
  customSettings: {
    gridColumns: { type: 'select', label: 'Columns', options: ['2', '3'], default: '3' },
    breakingNewsBanner: { type: 'boolean', label: 'Banner', default: true, cssVar: '--newsroom-breaking-banner' },
    cardRadiusScale: { type: 'range', label: 'Scale', min: 0, max: 2, default: 1, cssVar: '--newsroom-card-radius-scale' },
    accentHighlight: { type: 'oklch', label: 'Accent', default: 'oklch(0.6 0.2 30)', cssVar: '--newsroom-accent-highlight' },
    brandFont: { type: 'font', label: 'Brand font', default: 'Inter' },
    footerTagline: { type: 'text', label: 'Tagline', group: 'Footer', description: 'Shown in footer', default: 'All the news' },
  },
  customSlots: [{ name: 'trending', sqlTemplate: 'SELECT id, title FROM posts WHERE status = ? LIMIT 5' }],
})

const bad = (mutate: (m: Record<string, any>) => void) => {
  const m = manifest()
  mutate(m)
  return ThemeManifestSchema.safeParse(m).success
}

describe('ThemeManifestSchema parse', () => {
  it('accepts a full manifest and its JSON round trip, with and without customSettings', () => {
    expect(ThemeManifestSchema.parse(manifest()).slug).toBe('editorial-newsroom')
    expect(parseThemeManifestJson(JSON.stringify(manifest())).name).toBe('Editorial Newsroom')
    const m = manifest()
    delete m.customSettings
    delete m.customSlots
    expect(ThemeManifestSchema.parse(m).customSettings).toBeUndefined()
    expect(parseThemeManifestJson(JSON.stringify(m)).slug).toBe('editorial-newsroom')
  })

  it('does not export a ThemeManifest value and exposes constants', () => {
    expect('ThemeManifest' in manifestModule).toBe(false)
    expect(MAX_THEME_MANIFEST_BYTES).toBe(262_144)
    expect(RESERVED_THEME_SLUGS.has('admin')).toBe(true)
    expect(RESERVED_LIVE_SLOT_NAMES.has('site')).toBe(true)
  })

  it('rejects the requirement 23.23 cases', () => {
    expect(bad((m) => delete m.license)).toBe(false)
    expect(bad((m) => (m.license = 'GPL-3.0'))).toBe(false)
    expect(bad((m) => (m.entrypoints.ui = '../../etc/passwd'))).toBe(false)
    expect(bad((m) => (m.entrypoints.styles = 'https://evil.test/a.css'))).toBe(false)
    expect(bad((m) => (m.slug = '../hack'))).toBe(false)
    expect(bad((m) => (m.settings.primary.default = 'red'))).toBe(false)
    expect(bad((m) => (m.customSettings.accentHighlight.cssVar = '--admin-primary'))).toBe(false)
    expect(bad((m) => (m.customSettings.footerTagline.default = '</style><script>'))).toBe(false)
    expect(bad((m) => (m.customSettings.brandFont.default = '</style><script>'))).toBe(false)
  })
})

describe('enums and licenses', () => {
  it('accepts route policies, live slot modes and licenses', () => {
    for (const v of ['public_cached', 'complete_ssr', 'always_bypass']) expect(RoutePolicySchema.safeParse(v).success).toBe(true)
    for (const v of ['edge', 'client', 'ssr']) expect(LiveSlotModeSchema.safeParse(v).success).toBe(true)
    expect(RoutePolicySchema.safeParse('other').success).toBe(false)
    for (const v of ['MIT', 'Apache-2.0', 'BSD-3-Clause']) expect(ThemeLicenseSchema.safeParse(v).success).toBe(true)
    expect(ThemeLicenseSchema.safeParse('ISC').success).toBe(false)
  })
})

describe('custom slots', () => {
  const slot = (sqlTemplate: string, name = 'trending') => ThemeCustomSlotDefinitionSchema.safeParse({ name, sqlTemplate }).success
  it('accepts a read-only SELECT', () => {
    expect(slot('SELECT id FROM posts')).toBe(true)
    expect(ThemeCustomSlotDefinitionSchema.safeParse({ name: 'x1', sqlTemplate: 'select 1', requiresAuth: true, mode: 'edge', routePolicy: 'public_cached' }).success).toBe(true)
  })
  it('rejects mutating SQL, comments, separators and non-SELECT', () => {
    expect(slot('DROP TABLE posts')).toBe(false)
    expect(slot('DELETE FROM posts')).toBe(false)
    expect(slot('SELECT 1;')).toBe(false)
    expect(slot('SELECT 1 -- x')).toBe(false)
    expect(slot('SELECT 1 /* x')).toBe(false)
    expect(slot('SELECT 1 */')).toBe(false)
    expect(slot('UPDATE posts SET a=1')).toBe(false)
  })
  it('rejects every forbidden keyword in any case', () => {
    const kws = ['DROP', 'DELETE', 'UPDATE', 'INSERT', 'INTO', 'COPY', 'MERGE', 'LOCK', 'LOAD_EXTENSION', 'ALTER', 'CREATE', 'REPLACE', 'TRUNCATE', 'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'GRANT', 'REVOKE', 'EXEC', 'EXECUTE', 'CALL']
    for (const k of kws) {
      expect(slot(`SELECT 1 FROM t WHERE x = ${k}`), k).toBe(false)
      expect(slot(`SELECT 1 FROM t WHERE x = ${k.toLowerCase()}`), k).toBe(false)
    }
  })
  it('rejects reserved slot names in any case', () => {
    for (const n of ['site', 'Posts', 'CATEGORIES', 'navigation', 'custom', '__proto__']) expect(slot('SELECT 1', n), n).toBe(false)
  })
})

describe('bounds', () => {
  it('throws on oversized raw JSON before JSON.parse', () => {
    const big = '{"a":"' + 'x'.repeat(262_144) + '"}'
    expect(() => parseThemeManifestJson(big)).toThrow(/262144|too large|exceeds/i)
    // multi-byte: fewer chars than the cap but more bytes
    const multi = '{"a":"' + '€'.repeat(100_000) + '"}'
    expect(multi.length).toBeLessThan(262_144)
    expect(() => parseThemeManifestJson(multi)).toThrow(/too large|exceeds/i)
    // not valid JSON but oversized: must report size, not a SyntaxError
    expect(() => parseThemeManifestJson('x'.repeat(262_145))).toThrow(/too large|exceeds/i)
  })

  it('enforces count caps', () => {
    const many = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => f(i))
    const settings = (n: number) => Object.fromEntries(many(n, (i) => [`s${i}`, { type: 'boolean', default: true }]))
    const customs = (n: number) => Object.fromEntries(many(n, (i) => [`c${i}`, { type: 'boolean', label: 'L', default: true }]))
    expect(bad((m) => (m.settings = settings(100)))).toBe(true)
    expect(bad((m) => (m.settings = settings(101)))).toBe(false)
    expect(bad((m) => (m.customSettings = customs(100)))).toBe(true)
    expect(bad((m) => (m.customSettings = customs(101)))).toBe(false)
    expect(bad((m) => (m.puckBlocks = many(100, (i) => `Block${i}`)))).toBe(true)
    expect(bad((m) => (m.puckBlocks = many(101, (i) => `Block${i}`)))).toBe(false)
    expect(bad((m) => (m.templates = many(50, (i) => `t${i}`)))).toBe(true)
    expect(bad((m) => (m.templates = many(51, (i) => `t${i}`)))).toBe(false)
    expect(bad((m) => (m.customSlots = many(50, (i) => ({ name: `slot${i}`, sqlTemplate: 'SELECT 1' }))))).toBe(true)
    expect(bad((m) => (m.customSlots = many(51, (i) => ({ name: `slot${i}`, sqlTemplate: 'SELECT 1' }))))).toBe(false)
  })
})

describe('uniqueness and reserved names', () => {
  it('rejects collisions and duplicates', () => {
    expect(bad((m) => (m.customSettings.colorScheme = { type: 'boolean', label: 'x', default: true }))).toBe(false)
    expect(bad((m) => (m.customSettings.accentHighlight.cssVar = '--primary'))).toBe(false)
    expect(bad((m) => (m.customSettings.a = { type: 'boolean', label: 'x', default: true, cssVar: '--dup' }, m.customSettings.b = { type: 'boolean', label: 'x', default: true, cssVar: '--dup' }))).toBe(false)
    expect(bad((m) => (m.puckBlocks = ['Hero', 'hero']))).toBe(false)
    expect(bad((m) => (m.templates = ['home', 'home']))).toBe(false)
    expect(bad((m) => (m.customSlots = [{ name: 'a1', sqlTemplate: 'SELECT 1' }, { name: 'A1', sqlTemplate: 'SELECT 2' }]))).toBe(false)
  })

  it('rejects reserved and prototype names in any case', () => {
    for (const n of ['__proto__', 'constructor', 'prototype', 'admin', 'API', 'System', 'internal']) {
      expect(bad((m) => (m.puckBlocks = [n])), `puck ${n}`).toBe(false)
      expect(bad((m) => (m.templates = [n])), `tpl ${n}`).toBe(false)
      expect(bad((m) => (m.customSlots = [{ name: n, sqlTemplate: 'SELECT 1' }])), `slot ${n}`).toBe(false)
    }
    for (const n of ['site', 'Posts', 'categories', 'NAVIGATION', 'custom']) {
      expect(bad((m) => (m.customSlots = [{ name: n, sqlTemplate: 'SELECT 1' }])), n).toBe(false)
    }
    for (const n of ['constructor', 'prototype', 'CONSTRUCTOR']) {
      expect(bad((m) => (m.customSettings = { [n]: { type: 'boolean', label: 'x', default: true } })), n).toBe(false)
    }
    const raw = JSON.parse(JSON.stringify(manifest()))
    raw.customSettings = JSON.parse('{"__proto__":{"type":"boolean","label":"x","default":true}}')
    expect(ThemeManifestSchema.safeParse(raw).success).toBe(false)
  })
})

describe('entrypoints and slugs', () => {
  it('enforces extension allowlists', () => {
    expect(SafeStylesEntrypointSchema.safeParse('./a.css').success).toBe(true)
    for (const v of ['./a.js', './a.scss']) expect(SafeStylesEntrypointSchema.safeParse(v).success).toBe(false)
    for (const v of ['./a.js', './a.mjs', './a.ts', './a.tsx']) expect(SafeUiEntrypointSchema.safeParse(v).success).toBe(true)
    for (const v of ['./a.css', './a.html', './a.sh']) expect(SafeUiEntrypointSchema.safeParse(v).success).toBe(false)
    for (const v of ['./a.png', './a.jpg', './a.jpeg', './a.webp', './a.avif']) expect(SafePreviewImageEntrypointSchema.safeParse(v).success).toBe(true)
    for (const v of ['./a.svg', './a.html']) expect(SafePreviewImageEntrypointSchema.safeParse(v).success).toBe(false)
  })

  it('rejects unsafe entrypoints', () => {
    const unsafe = ['a.css', '/a.css', '../a.css', './../a.css', './a/../b.css', '.\\a.css', './a\0.css', './a.css?x', './a.css#x', './%', './%2e%2e%2f', './%2f', './%5c', './%zz', 'https://x/a.css', 'http://x/a.css', 'javascript:alert(1)', 'data:text/css,a']
    for (const v of unsafe) expect(SafeRelativeEntrypointSchema.safeParse(v).success, v).toBe(false)
    expect(SafeRelativeEntrypointSchema.safeParse('./dist/a.css').success).toBe(true)
  })

  it('validates slugs', () => {
    expect(SafeThemeSlugSchema.safeParse('editorial-newsroom').success).toBe(true)
    expect(SafeThemeSlugSchema.safeParse('a'.repeat(64)).success).toBe(true)
    expect(SafeThemeSlugSchema.safeParse('a'.repeat(65)).success).toBe(false)
    for (const v of ['%', '%2e%2e%2f', '%2f', '%5c', '%zz', '../hack', 'a/b', 'a b', 'a\0b', 'Upper', 'a--b', '-a', 'a-']) {
      expect(SafeThemeSlugSchema.safeParse(v).success, v).toBe(false)
    }
    for (const r of RESERVED_THEME_SLUGS) {
      expect(SafeThemeSlugSchema.safeParse(r).success, r).toBe(false)
      expect(SafeThemeSlugSchema.safeParse(r.toUpperCase()).success, r).toBe(false)
    }
    expect([...RESERVED_THEME_SLUGS].sort()).toEqual(['admin', 'api', 'assets', 'core', 'default', 'dist', 'internal', 'preview', 'sartham', 'setup', 'system'])
  })

  it('validates css var names', () => {
    expect(SafeCssVarNameSchema.safeParse('--newsroom-accent').success).toBe(true)
    for (const v of ['--admin-x', '--theme-x', '--ADMIN-x', 'primary', '--', '--Bad']) expect(SafeCssVarNameSchema.safeParse(v).success, v).toBe(false)
  })
})

describe('custom setting fields', () => {
  it('validates typed defaults', () => {
    expect(ThemeCustomSettingFieldSchema.safeParse({ type: 'select', label: 'x', options: ['a'], default: 'b' }).success).toBe(false)
    expect(ThemeCustomSettingFieldSchema.safeParse({ type: 'range', label: 'x', min: 0, max: 1, default: 2 }).success).toBe(false)
    expect(ThemeCustomSettingFieldSchema.safeParse({ type: 'range', label: 'x', min: 0, max: 1, step: 0, default: 0.5 }).success).toBe(false)
    expect(ThemeCustomSettingFieldSchema.safeParse({ type: 'text', label: 'x', default: 5 }).success).toBe(false)
    expect(ThemeCustomSettingFieldSchema.safeParse({ type: 'oklch', label: 'x', default: 'oklch(0.5 0.1 20)', darkDefault: 'nope' }).success).toBe(false)
  })
})
