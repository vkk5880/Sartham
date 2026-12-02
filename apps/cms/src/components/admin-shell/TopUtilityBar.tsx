import * as React from 'react'

import { extractUserRoles } from '@/lib/auth/access'
import { getAdminCapabilities } from '@/lib/admin/capabilities'

const PENDING_APPROVALS_SLUG = 'pending-approvals'

/** Payload `ServerProps` subset read by the utility bar. Other props are ignored. */
export interface TopUtilityBarProps {
  payload?: {
    collections?: Record<string, unknown>
    count?: (args: Record<string, unknown>) => Promise<{ totalDocs?: number }>
  } & Record<string, unknown>
  user?: unknown
  req?: { user?: unknown } | null
  [serverProp: string]: unknown
}

async function countPendingApprovals(props: TopUtilityBarProps, user: unknown): Promise<number> {
  const { payload } = props
  if (!payload || !Boolean(payload.collections?.[PENDING_APPROVALS_SLUG]) || typeof payload.count !== 'function') {
    return 0
  }
  try {
    const result = await payload.count({
      collection: PENDING_APPROVALS_SLUG,
      where: { status: { equals: 'pending_review' } },
      overrideAccess: false,
      user,
    })
    return typeof result.totalDocs === 'number' ? result.totalDocs : 0
  } catch {
    return 0
  }
}

/**
 * Server component for `admin.components.actions`. The client shell is imported lazily so Node and
 * Vitest consumers of `importMap.js` never evaluate `@payloadcms/ui` at module load.
 */
export async function TopUtilityBar(props: TopUtilityBarProps): Promise<React.ReactElement | null> {
  const user = props.user ?? props.req?.user
  const roles = extractUserRoles(user)
  const isSuperadmin = roles.includes('superadmin')
  if (!isSuperadmin && !roles.includes('editor')) return null

  const capabilities = getAdminCapabilities((props.payload ?? {}) as Parameters<typeof getAdminCapabilities>[0])
  const pendingApprovalsCount = isSuperadmin ? await countPendingApprovals(props, user) : 0
  const { TopUtilityBarClient } = await import('@/components/admin-shell/TopUtilityBarClient')
  return (
    <TopUtilityBarClient
      cmsMode={capabilities.cmsMode}
      hasCustomSchemas={capabilities.enabledFeatures.has('schema-builder')}
      isSuperadmin={isSuperadmin}
      pendingApprovalsCount={pendingApprovalsCount}
    />
  )
}
