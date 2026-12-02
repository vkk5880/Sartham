import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  class AdminAuthError extends Error {
    readonly status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
  return {
    AdminAuthError,
    requireAdminRole: vi.fn(),
    activateTheme: vi.fn(),
    revalidatePath: vi.fn(),
    scan: vi.fn(),
  }
})

vi.mock('@/lib/admin/requireAdminRole', () => ({
  AdminAuthError: h.AdminAuthError,
  requireAdminRole: h.requireAdminRole,
}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/themes/registry', () => ({ activateTheme: h.activateTheme }))
vi.mock('@/lib/themes/scanner', () => ({ scanInstalledThemes: h.scan }))
vi.mock('@payloadcms/next/templates', () => ({
  DefaultTemplate: (props: { children?: ReactNode }) =>
    createElement('main', { 'data-template': 'default' }, props.children),
}))
vi.mock('@payloadcms/next/utilities', () => ({ getNextRequestI18n: vi.fn() }))
vi.mock('@payloadcms/ui/shared', () => ({ findLocaleFromCode: vi.fn(), getVisibleEntities: vi.fn() }))
vi.mock('next/headers.js', () => ({ headers: vi.fn() }))
vi.mock('payload', () => ({ createLocalReq: vi.fn(), getAccessResults: vi.fn(), parseCookies: vi.fn() }))
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }))
vi.mock('@/app/(payload)/admin/importMap.js', () => ({ importMap: {} }))

import { activateThemeAction } from '@/app/(payload)/admin/custom/themes/actions'
import ThemesAdminPage from '@/app/(payload)/admin/custom/themes/page'
import { ThemeGallery } from '@/components/theme-customizer/ThemeGallery'

const payload = { findGlobal: vi.fn(async () => ({ activeThemeSlug: 'editorial-newsroom' })) }
const THEMES = [
  { slug: 'editorial-newsroom', zone: 'builtin', manifest: { name: 'Editorial Newsroom', version: '1.0.0', license: 'MIT' } },
  { slug: 'shop-demo', zone: 'runtime', manifest: { name: 'Shop Demo', version: '1.2.0', license: 'Apache-2.0' } },
]

beforeEach(() => {
  vi.clearAllMocks()
  h.requireAdminRole.mockResolvedValue({ payload, user: { id: 1, roles: ['superadmin'] }, roles: ['superadmin'] })
  h.scan.mockResolvedValue(THEMES)
  h.activateTheme.mockResolvedValue({
    activeThemeSlug: 'shop-demo',
    activeThemeVersion: '1.2.0',
    activeThemeRevision: 'rev',
    purge: { ok: true, attempts: 1 },
  })
})

describe('activateThemeAction', () => {
  it.each([
    ['anonymous', 401],
    ['member', 403],
    ['editor', 403],
  ])('rejects %s without activating', async (_who, status) => {
    h.requireAdminRole.mockRejectedValue(new h.AdminAuthError(status, 'denied'))
    const result = await activateThemeAction('shop-demo')
    expect(result).toMatchObject({ ok: false, status })
    expect(h.requireAdminRole).toHaveBeenCalledWith(['superadmin'], expect.anything())
    expect(h.activateTheme).not.toHaveBeenCalled()
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it('activates for superadmin and revalidates both views', async () => {
    const result = await activateThemeAction('shop-demo')
    expect(h.activateTheme).toHaveBeenCalledWith(payload, 'shop-demo')
    expect(result).toMatchObject({ ok: true, activeThemeSlug: 'shop-demo', activeThemeRevision: 'rev' })
    expect(h.revalidatePath).toHaveBeenCalledWith('/admin/custom/themes')
    expect(h.revalidatePath).toHaveBeenCalledWith('/admin/custom/theme-customizer')
  })

  it('rejects malformed slugs', async () => {
    expect(await activateThemeAction('../etc')).toMatchObject({ ok: false, status: 400 })
    expect(h.activateTheme).not.toHaveBeenCalled()
  })
})

describe('themes page', () => {
  it.each(['anonymous', 'member', 'editor'])('%s sees no theme list', async (_who) => {
    h.requireAdminRole.mockRejectedValue(new h.AdminAuthError(403, 'denied'))
    const html = renderToStaticMarkup(await ThemesAdminPage({}))
    expect(h.scan).not.toHaveBeenCalled()
    expect(html).not.toContain('Shop Demo')
    expect(html).not.toContain('theme-gallery')
  })
})

describe('ThemeGallery', () => {
  it('renders Zone 1 and Zone 3 themes with licence badges and the active marker', () => {
    const html = renderToStaticMarkup(
      createElement(ThemeGallery, {
        themes: [
          { slug: 'editorial-newsroom', name: 'Editorial Newsroom', version: '1.0.0', license: 'MIT', zone: 'builtin' },
          { slug: 'shop-demo', name: 'Shop Demo', version: '1.2.0', license: 'Apache-2.0', zone: 'runtime' },
        ],
        activeThemeSlug: 'editorial-newsroom',
        activateAction: vi.fn(),
      }),
    )
    expect(html).toContain('Zone 1')
    expect(html).toContain('Zone 3')
    expect(html).toContain('data-license="MIT"')
    expect(html).toContain('data-license="Apache-2.0"')
    expect(html).toContain('Active')
    expect(html).toContain('/admin/custom/theme-customizer')
  })
})
