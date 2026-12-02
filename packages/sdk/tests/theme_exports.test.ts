import pkg from '../package.json'
import { describe, expect, it } from 'vitest'
import {
  OklchColorSchema,
  ThemeCustomSettingFieldSchema,
  ThemeManifestSchema,
  ThemeTokensPayloadSchema,
  resolveThemeRuntimeSettings,
  sanitizeCssValue,
  sanitizeFontFamily,
  type ArticleData,
  type NavigationData,
  type ParsedThemeManifest,
  type ThemeArticleData,
  type ThemeAuthorProfile,
  type ThemeManifest,
  type ThemeMediaAsset,
  type ThemePageData,
  type ThemeRuntimeSettings,
} from '../src/index'
import * as direct from '../src/themes/index'
import * as directTokens from '../src/themes/tokens'
import * as directManifest from '../src/themes/manifestSchema'

// Compile-time check that the V1-M1 and theme types coexist under distinct names.
export type _TypeNames = [
  ArticleData,
  ThemeManifest,
  ParsedThemeManifest,
  ThemeArticleData,
  ThemeAuthorProfile,
  ThemeMediaAsset,
  ThemePageData,
  NavigationData,
  ThemeRuntimeSettings,
]

describe('@sartham/sdk theme barrel', () => {
  it('re-exports the same runtime values as the direct modules', () => {
    expect(ThemeManifestSchema).toBe(directManifest.ThemeManifestSchema)
    expect(ThemeCustomSettingFieldSchema).toBe(directManifest.ThemeCustomSettingFieldSchema)
    expect(ThemeTokensPayloadSchema).toBe(directTokens.ThemeTokensPayloadSchema)
    expect(OklchColorSchema).toBe(directTokens.OklchColorSchema)
    expect(sanitizeCssValue).toBe(directTokens.sanitizeCssValue)
    expect(sanitizeFontFamily).toBe(directTokens.sanitizeFontFamily)
    expect(resolveThemeRuntimeSettings).toBe(directTokens.resolveThemeRuntimeSettings)
    expect(direct.ThemeManifestSchema).toBe(ThemeManifestSchema)
  })

  it('parses colors and resolves runtime settings through the root barrel', () => {
    expect(OklchColorSchema.safeParse('oklch(0.205 0 0)').success).toBe(true)
    expect(OklchColorSchema.safeParse('red').success).toBe(false)
    expect(ThemeManifestSchema.safeParse({}).success).toBe(false)
    expect(resolveThemeRuntimeSettings()).toEqual(directTokens.resolveThemeRuntimeSettings())
    expect(sanitizeFontFamily('Inter')).toBe(directTokens.sanitizeFontFamily('Inter'))
  })

  it('keeps the existing root exports', async () => {
    const root = await import('../src/index')
    expect(typeof root.validateTelemetryEvent).toBe('function')
    expect(root.TELEMETRY_SCHEMA_VERSION).toBeDefined()
  })

  it('maps package.json subpath exports and resolves @sartham/sdk/themes', async () => {
    expect(pkg.exports).toMatchObject({
      '.': './src/index.ts',
      './themes': './src/themes/index.ts',
      './deploy/releaseManifest': './src/deploy/releaseManifest.ts',
      './deploy/*': './src/deploy/*.ts',
      './features/migrator': './src/features/migrator.ts',
      './features/*': './src/features/*.ts',
      './schemas/*': './src/schemas/*.ts',
      './backups/*': './src/backups/*.ts',
    })
    const mod = await import('@sartham/sdk/themes')
    expect(mod.ThemeManifestSchema).toBe(ThemeManifestSchema)
  })
})
