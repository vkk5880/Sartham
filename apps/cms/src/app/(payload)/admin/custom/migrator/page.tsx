import type { Metadata } from 'next'
import { MigratorConsoleClient, type MigratorCustomSchemaOption } from '@/features/migrator/MigratorConsoleClient'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'WP Importer', robots: { index: false, follow: false } }

const SCHEMA_LIMIT = 200

export interface AdminMigratorPageProps {
  params?: Promise<RawRouteParams>
  searchParams?: Promise<RawRouteParams>
}

export default async function AdminMigratorPage(props: AdminMigratorPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/migrator',
    segments: ['custom', 'migrator'],
    params: props.params,
    searchParams: props.searchParams,
    // Schemas are read only after the superadmin check has passed, with the caller's access rules.
    render: async ({ payload, user }) => {
      const result = await payload.find({
        collection: '_custom_schemas' as never,
        where: { status: { equals: 'published' } },
        depth: 0,
        limit: SCHEMA_LIMIT,
        sort: 'slug',
        user,
        overrideAccess: false,
      })
      const schemas: MigratorCustomSchemaOption[] = []
      for (const doc of result.docs as unknown as Array<Record<string, unknown>>) {
        if (typeof doc.slug !== 'string' || doc.slug === '') continue
        schemas.push({ slug: doc.slug, label: typeof doc.label === 'string' && doc.label !== '' ? doc.label : doc.slug })
      }
      return (
        <section className="grid gap-6" data-admin-migrator>
          <header className="grid gap-1">
            <h1 className="text-2xl font-semibold">WP Importer</h1>
            <p className="text-sm text-muted-foreground">
              Import posts, pages and custom post types from a WordPress export file or a live site.
            </p>
          </header>
          {/* The client loads recent jobs from GET /api/migrator/jobs on mount. */}
          <MigratorConsoleClient schemas={schemas} initialJobs={[]} />
        </section>
      )
    },
  })
}
