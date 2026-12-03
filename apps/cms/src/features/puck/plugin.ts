import type { Access, Plugin } from 'payload'
import { createPuckPlugin } from '@delmaredigital/payload-puck/plugin'
import { extractUserRoles, isEditorOrAdmin } from '@/lib/auth/access'

export interface CreateCmsPuckPluginOptions {
  /** Collection slug the Puck editor targets. Defaults to `pages`. */
  pagesCollection?: string
  /** Isolated canvas stylesheet URLs (from `resolvePuckEditorStylesheets`). Never admin styles. */
  editorStylesheets?: string[]
}

/** Former name of `CreateCmsPuckPluginOptions`. */
export type CmsPuckPluginOptions = CreateCmsPuckPluginOptions

export type PuckAccessStatus = 401 | 403 | null

/** 401 for anonymous, 403 for any signed-in user who is not `superadmin` or `editor`, else null. */
export function getPuckAccessStatus(user: unknown): PuckAccessStatus {
  if (user === null || user === undefined) return 401
  return extractUserRoles(user).some((role) => role === 'superadmin' || role === 'editor') ? null : 403
}

/** `true` for `superadmin` and `editor` users. */
export function canAccessPuckEditor({ req }: { req: Parameters<typeof isEditorOrAdmin>[0]['req'] }): boolean {
  return Boolean(isEditorOrAdmin({ req }))
}

const editorOnly: Access = ({ req }) => canAccessPuckEditor({ req })

/** Deny-by-default access set used for every Puck access callback. */
export function createCmsPuckAccess(): {
  read: Access
  create: Access
  update: Access
  delete: Access
  readVersions: Access
} {
  return {
    read: editorOnly,
    create: editorOnly,
    update: editorOnly,
    delete: editorOnly,
    readVersions: editorOnly,
  }
}

/**
 * Wraps `@delmaredigital/payload-puck` for the existing `Pages` collection (no collection is
 * generated) and restricts every access callback to `superadmin` and `editor`.
 */
export function createCmsPuckPlugin(options: CreateCmsPuckPluginOptions = {}): Plugin {
  return createPuckPlugin({
    pagesCollection: options.pagesCollection ?? 'pages',
    autoGenerateCollection: false,
    access: createCmsPuckAccess(),
    editorStylesheets: options.editorStylesheets ?? [],
  })
}

/**
 * Resolves the operator-approved Zone 3 bundle of the active theme for `EsmBlockLoader`.
 * Server-only and cache-pure (no cookies, headers or draftMode). Fails closed to `null`:
 * built-in themes, missing approval, capability mismatch or a digest mismatch all return `null`.
 */
export async function resolveCmsPuckThemeBundle(
  activeThemeSlug: string,
): Promise<import('@/lib/runtime/themeBundleTrust').ApprovedThemeBundleDescriptor | null> {
  try {
    const [{ getPayload }, { default: payloadConfig }, { getThemeRegistry }, { resolveApprovedThemeBundle }] =
      await Promise.all([
        import('payload'),
        import('@/payload.config'),
        import('@/lib/themes/registry'),
        import('@/lib/runtime/themeBundleTrust'),
      ])
    const theme = (await getThemeRegistry()).get(activeThemeSlug)
    if (!theme || theme.zone !== 'runtime') return null
    const payload = await getPayload({ config: payloadConfig })
    const doc = (await payload.findGlobal({ slug: 'theme-tokens' as never })) as unknown as Record<string, unknown>
    return resolveApprovedThemeBundle({
      slug: theme.slug,
      version: theme.manifest.version,
      approvals: doc?.approvedThemeBundles,
      manifest: theme.manifest,
    })
  } catch {
    return null
  }
}
