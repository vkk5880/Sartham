import type { Metadata } from 'next'
import { PluginConsentManager } from '@/components/plugins/PluginConsentManager'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'
import { listInstalledPluginsWithConsent } from '@/lib/plugins/consentGate'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'Installed Plugins', robots: { index: false, follow: false } }

export interface AdminPluginsPageProps {
  params?: Promise<RawRouteParams>
  searchParams?: Promise<RawRouteParams>
}

export default async function AdminPluginsConsentPage(props: AdminPluginsPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/plugins',
    segments: ['plugins'],
    params: props.params,
    searchParams: props.searchParams,
    render: async ({ payload }) => {
      const plugins = await listInstalledPluginsWithConsent(payload)
      return (
        <section className="grid gap-6" data-admin-plugins>
          <header className="grid gap-1">
            <h1 className="text-2xl font-semibold">Installed plugins</h1>
            <p className="text-sm text-muted-foreground">
              Turn plugins on, choose what each one may do, and preview a hook before you allow it.
            </p>
          </header>
          <PluginConsentManager plugins={plugins} />
        </section>
      )
    },
  })
}
