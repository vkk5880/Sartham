import * as React from 'react'

import { extractUserRoles } from '@/lib/auth/access'
import { getAdminCapabilities } from '@/lib/admin/capabilities'
import { getAdminNavGroups, type CustomSchemaNavDescriptor } from '@/lib/admin/navConfig'
import { normalizeAdminVisibilityConfig, type AdminVisibilityConfig } from '@/lib/admin/visibility'

/** Admin-scoped cookie (`Path=/admin`). `'1'` collapsed, `'0'` expanded. */
export const ADMIN_NAV_COLLAPSED_COOKIE_NAME = 'cms_admin_nav_collapsed'

const CUSTOM_SCHEMAS_SLUG = '_custom_schemas'
const CUSTOM_SCHEMAS_LIMIT = 100

/** Payload `ServerProps` subset read by the sidebar. Other props are ignored. */
export interface AdminSidebarProps {
  payload?: {
    collections?: Record<string, unknown>
    find?: (args: Record<string, unknown>) => Promise<{ docs?: unknown[] }>
    findGlobal?: (args: Record<string, unknown>) => Promise<unknown>
  } & Record<string, unknown>
  user?: unknown
  req?: { headers?: { get?: (name: string) => string | null } | null; user?: unknown } | null
  [serverProp: string]: unknown
}

function parseCollapsed(raw: string | null | undefined): boolean {
  return raw === '1'
}

function readCookieFromHeader(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

async function readInitialCollapsed(req: AdminSidebarProps['req']): Promise<boolean> {
  try {
    const { cookies } = await import('next/headers')
    const store = await cookies()
    const value = store.get(ADMIN_NAV_COLLAPSED_COOKIE_NAME)?.value
    if (value !== undefined) return parseCollapsed(value)
  } catch {
    // Outside a Next request scope: fall back to the request headers.
  }
  const header = req?.headers?.get?.('cookie')
  return parseCollapsed(readCookieFromHeader(header, ADMIN_NAV_COLLAPSED_COOKIE_NAME))
}

async function loadCustomSchemas(
  props: AdminSidebarProps,
): Promise<CustomSchemaNavDescriptor[]> {
  const { payload } = props
  if (!payload || !Boolean(payload.collections?.[CUSTOM_SCHEMAS_SLUG]) || typeof payload.find !== 'function') {
    return []
  }
  try {
    const result = await payload.find({
      collection: CUSTOM_SCHEMAS_SLUG,
      where: { status: { equals: 'published' } },
      limit: CUSTOM_SCHEMAS_LIMIT,
      depth: 0,
      pagination: false,
      overrideAccess: false,
      user: props.user ?? props.req?.user,
    })
    const out: CustomSchemaNavDescriptor[] = []
    for (const doc of result.docs ?? []) {
      const d = doc as { slug?: unknown; label?: unknown; name?: unknown; status?: unknown }
      if (typeof d.slug !== 'string') continue
      const label = typeof d.label === 'string' ? d.label : typeof d.name === 'string' ? d.name : d.slug
      out.push({ slug: d.slug, label, status: typeof d.status === 'string' ? d.status : 'published' })
    }
    return out
  } catch {
    return []
  }
}

async function loadVisibility(props: AdminSidebarProps): Promise<AdminVisibilityConfig> {
  try {
    if (typeof props.payload?.findGlobal !== 'function') return normalizeAdminVisibilityConfig(undefined)
    const doc = await props.payload.findGlobal({ slug: 'site-settings', depth: 0 })
    return normalizeAdminVisibilityConfig(doc)
  } catch {
    return normalizeAdminVisibilityConfig(undefined)
  }
}

/**
 * Server component for `admin.components.Nav`. The client shell is imported lazily so Node and
 * Vitest consumers of `importMap.js` never evaluate `@payloadcms/ui` at module load.
 */
export async function AdminSidebar(props: AdminSidebarProps): Promise<React.ReactElement> {
  const user = props.user ?? props.req?.user
  const roles = extractUserRoles(user)
  const capabilities = getAdminCapabilities((props.payload ?? {}) as Parameters<typeof getAdminCapabilities>[0])
  const customSchemas = await loadCustomSchemas({ ...props, user })
  const visibility = await loadVisibility(props)
  const groups = getAdminNavGroups({ roles, capabilities, customSchemas, visibility })
  const initialCollapsed = await readInitialCollapsed(props.req)
  const { AdminSidebarClient } = await import('@/components/admin-shell/AdminSidebarClient')
  return <AdminSidebarClient groups={groups} initialCollapsed={initialCollapsed} />
}
