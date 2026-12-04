import type { Metadata } from 'next'
import { SchemaBuilderShell, type SchemaBuilderSchema } from '@/components/schema-builder/SchemaBuilderShell'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Schema Builder',
  robots: { index: false, follow: false },
}

export interface SchemaBuilderAdminPageProps {
  params?: Promise<RawRouteParams> | RawRouteParams
  searchParams?: Promise<RawRouteParams> | RawRouteParams
}

const FIELDS = ['id', 'slug', 'label', 'description', 'storageEngine', 'ownerKind', 'ownerId', 'fields', 'rbacRules', 'indexes', 'puckTemplateSlug', 'liveSlotTemplate', 'defaultLocale', 'supportedLocales', 'status', 'schemaVersion'] as const

export default async function SchemaBuilderAdminPage(props: SchemaBuilderAdminPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/schema-builder',
    segments: ['schema-builder'],
    params: props.params,
    searchParams: props.searchParams,
    // Schemas are read only after the superadmin check has passed.
    render: async ({ payload }) => {
      const result = await payload.find({
        collection: '_custom_schemas' as never,
        where: { status: { not_equals: 'archived' } },
        depth: 0,
        limit: 500,
        sort: 'slug',
        overrideAccess: true,
      })
      const schemas = (result.docs as unknown as Array<Record<string, unknown>>).map((doc) => {
        const out: Record<string, unknown> = {}
        for (const key of FIELDS) if (doc[key] !== undefined && doc[key] !== null) out[key] = doc[key]
        return out as unknown as SchemaBuilderSchema
      })
      return <SchemaBuilderShell schemas={schemas} />
    },
  })
}
