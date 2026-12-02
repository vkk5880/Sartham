import type { Metadata } from 'next'
import { ThemeGallery, type ThemeGalleryItem } from '@/components/theme-customizer/ThemeGallery'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'
import { scanInstalledThemes } from '@/lib/themes/scanner'
import { activateThemeAction } from './actions'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Themes',
  robots: { index: false, follow: false },
}

export interface ThemesAdminPageProps {
  params?: Promise<RawRouteParams> | RawRouteParams
  searchParams?: Promise<RawRouteParams> | RawRouteParams
}

export default async function ThemesAdminPage(props: ThemesAdminPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/themes',
    segments: ['themes'],
    params: props.params,
    searchParams: props.searchParams,
    // The role check has passed before render runs, so the theme list is never read for other callers.
    render: async ({ payload }) => {
      const discovered = await scanInstalledThemes()
      const themes: ThemeGalleryItem[] = discovered.map((t) => ({
        slug: t.slug,
        name: t.manifest.name,
        version: t.manifest.version,
        license: t.manifest.license,
        zone: t.zone,
        description: t.manifest.description,
      }))
      let activeThemeSlug = ''
      try {
        const doc = (await payload.findGlobal({ slug: 'theme-tokens' as never, depth: 0 })) as unknown as {
          activeThemeSlug?: unknown
        }
        if (typeof doc.activeThemeSlug === 'string') activeThemeSlug = doc.activeThemeSlug
      } catch {
        // no active theme known
      }
      return <ThemeGallery themes={themes} activeThemeSlug={activeThemeSlug} activateAction={activateThemeAction} />
    },
  })
}
