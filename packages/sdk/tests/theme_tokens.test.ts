import { describe, expect, it } from 'vitest'
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  OklchColorSchema,
  THEME_COLOR_TOKEN_KEYS,
  ThemeColorTokensSchema,
  ThemeTokensPayloadSchema,
  ThemeTypographySchema,
  assertNoPrototypeKeys,
  parseStoredThemeTokens,
  resolveThemeRuntimeSettings,
  sanitizeCssValue,
  sanitizeFontFamily,
} from '../src/themes/tokens'

const tokens = () => Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, 'oklch(0.205 0 0)']))
const payload = (over: Record<string, unknown> = {}) => ({
  activeThemeSlug: 'editorial-newsroom',
  presetId: 'default',
  lightTokens: tokens(),
  darkTokens: tokens(),
  radius: 0.625,
  typography: { headingFont: 'Inter', bodyFont: '"Open Sans", sans-serif', typesetSize: 'base', typesetLeading: 'normal' },
  layoutSettings: {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
  ...over,
})

describe('OklchColorSchema', () => {
  it('accepts valid oklch values', () => {
    expect(OklchColorSchema.safeParse('oklch(0.205 0 0)').success).toBe(true)
    expect(OklchColorSchema.safeParse('oklch(0.65 0.22 25 / 90%)').success).toBe(true)
  })
  it.each([
    'oklch(0.2 0 0); }</style><script>alert(1)</script>',
    'red',
    '#ff0000',
    'url(javascript:alert(1))',
    'expression(alert(1))',
    'oklch(0.2 0 0) @import',
    'oklch(0.2 0 0)/*x*/',
    'oklch(0.2 0 0)\\',
    'image-set(x)',
    '-webkit-image-set(x)',
    '@charset "x"',
    '@namespace x',
  ])('rejects %s', (v) => {
    expect(OklchColorSchema.safeParse(v).success).toBe(false)
  })
})

describe('ThemeColorTokensSchema', () => {
  it('has 19 keys and is strict', () => {
    expect(THEME_COLOR_TOKEN_KEYS).toHaveLength(19)
    expect(ThemeColorTokensSchema.safeParse(tokens()).success).toBe(true)
    expect(ThemeColorTokensSchema.safeParse({ ...tokens(), extra: 'oklch(0 0 0)' }).success).toBe(false)
    const { ring: _ring, ...missing } = tokens()
    expect(ThemeColorTokensSchema.safeParse(missing).success).toBe(false)
  })
})

describe('ThemeTokensPayloadSchema', () => {
  it('accepts a valid payload with customSettings', () => {
    expect(ThemeTokensPayloadSchema.safeParse(payload({ customSettings: { gridColumns: 3, tag: 'x', on: true } })).success).toBe(true)
  })
  it('rejects bad radius and font', () => {
    expect(ThemeTokensPayloadSchema.safeParse(payload({ radius: -1 })).success).toBe(false)
    expect(ThemeTokensPayloadSchema.safeParse(payload({ radius: 5 })).success).toBe(false)
    const bad = payload()
    ;(bad.typography as Record<string, unknown>).headingFont = 'Inter;</style>'
    expect(ThemeTokensPayloadSchema.safeParse(bad).success).toBe(false)
    expect(ThemeTypographySchema.safeParse(bad.typography).success).toBe(false)
  })
  it('rejects prototype keys and unsafe string values in customSettings', () => {
    const polluted = JSON.parse('{"__proto__":"x"}')
    expect(ThemeTokensPayloadSchema.safeParse(payload({ customSettings: polluted })).success).toBe(false)
    expect(ThemeTokensPayloadSchema.safeParse(payload({ customSettings: { a: '</style>' } })).success).toBe(false)
  })
})

describe('parseStoredThemeTokens', () => {
  it('reads a stored global document, ignoring its bookkeeping fields and null optionals', () => {
    const doc = {
      ...payload(),
      id: 1,
      activeThemeVersion: '1.0.0',
      activeThemeRevision: '',
      approvedThemeBundles: [],
      customSettings: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      globalType: 'theme-tokens',
    }
    // The strict schema alone rejects the stored document.
    expect(ThemeTokensPayloadSchema.safeParse(doc).success).toBe(false)
    expect(parseStoredThemeTokens(doc)).toEqual(payload())
  })

  it('still rejects invalid token values and non-objects', () => {
    expect(parseStoredThemeTokens({ ...payload(), radius: 9 })).toBeNull()
    expect(parseStoredThemeTokens({ ...payload(), lightTokens: { ...tokens(), background: 'red;}' } })).toBeNull()
    expect(parseStoredThemeTokens(null)).toBeNull()
    expect(parseStoredThemeTokens([payload()])).toBeNull()
    expect(parseStoredThemeTokens('tokens')).toBeNull()
  })
})

describe('sanitizeCssValue', () => {
  const bad = ['a\u0000b', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a\nb', '<', '>', '{', '}', ';', '\\', '/*', '*/',
    'url(x)', 'URL(x)', 'image-set(x)', '-WebKit-Image-Set(x)', 'Expression(x)', '@IMPORT x', '@Charset x', '@NAMESPACE x']
  it.each(bad)('throws on %j', (v) => {
    expect(() => sanitizeCssValue(v)).toThrow(Error)
  })
  it('returns trimmed safe values', () => {
    expect(sanitizeCssValue('  oklch(0.2 0 0)  ')).toBe('oklch(0.2 0 0)')
  })
})

describe('sanitizeFontFamily', () => {
  it('accepts safe names', () => {
    expect(sanitizeFontFamily(' "Open Sans", sans-serif ')).toBe('"Open Sans", sans-serif')
  })
  it.each(['', '   ', 'a'.repeat(129), '"Open Sans', "Inter'", 'a(b', 'a)b', 'a:b', 'a/b', 'a*b', 'a!b', 'Inter;'])(
    'rejects %j',
    (v) => {
      expect(() => sanitizeFontFamily(v)).toThrow(Error)
    },
  )
  it('accepts exactly 128 chars', () => {
    expect(sanitizeFontFamily('a'.repeat(128))).toHaveLength(128)
  })
})

describe('assertNoPrototypeKeys', () => {
  it('throws naming the label for own forbidden keys', () => {
    expect(FORBIDDEN_PROTOTYPE_KEYS).toEqual(['__proto__', 'constructor', 'prototype'])
    expect(() => assertNoPrototypeKeys(JSON.parse('{"__proto__":1}'), 'ctx-label')).toThrow(/ctx-label/)
    expect(() => assertNoPrototypeKeys({ constructor: 1 }, 'c2')).toThrow(/c2/)
    expect(() => assertNoPrototypeKeys({ prototype: 1 }, 'c3')).toThrow(/c3/)
    expect(() => assertNoPrototypeKeys({ ok: 1 }, 'c4')).not.toThrow()
  })
})

describe('resolveThemeRuntimeSettings', () => {
  it('returns defaults when nothing given', () => {
    expect(resolveThemeRuntimeSettings()).toEqual({
      colorScheme: 'auto',
      navigationLayout: 'inline',
      feedLayout: 'magazine',
      postLayout: 'post-classic',
      layoutWidth: 'boxed',
      typesetSize: 'base',
      typesetLeading: 'normal',
      showReadingProgress: false,
    })
  })
  it('db overrides win, manifest fills the rest', () => {
    const r = resolveThemeRuntimeSettings(
      { feedLayout: { default: 'grid' }, layoutWidth: { default: 'wide' }, colorScheme: { default: 'dark' } },
      { layoutSettings: { layoutWidth: 'full', showReadingProgress: true }, typography: { typesetSize: 'lg' } },
    )
    expect(r.layoutWidth).toBe('full')
    expect(r.showReadingProgress).toBe(true)
    expect(r.typesetSize).toBe('lg')
    expect(r.feedLayout).toBe('grid')
    expect(r.colorScheme).toBe('dark')
    expect(r.typesetLeading).toBe('normal')
  })
  it('merges sanitized customSettings with db winning', () => {
    const r = resolveThemeRuntimeSettings(
      undefined,
      { customSettings: { gridColumns: 4 } },
      { gridColumns: { default: 3 }, tagline: { default: ' hi ' }, flag: { default: true } },
    )
    expect(r.customSettings).toEqual({ gridColumns: 4, tagline: 'hi', flag: true })
  })
  it('fails closed on unsafe or polluted customSettings', () => {
    expect(() => resolveThemeRuntimeSettings(undefined, null, { a: { default: '</style>' } })).toThrow()
    expect(() => resolveThemeRuntimeSettings(undefined, null, JSON.parse('{"__proto__":{"default":1}}'))).toThrow()
    expect(() => resolveThemeRuntimeSettings(undefined, { customSettings: JSON.parse('{"constructor":1}') })).toThrow()
  })
})
