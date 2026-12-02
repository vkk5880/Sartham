import type { Access, Plugin } from 'payload'
import { createPuckPlugin } from '@delmaredigital/payload-puck/plugin'
import { extractUserRoles, isEditorOrAdmin } from '@/lib/auth/access'

export interface CmsPuckPluginOptions {
  /** Collection slug the Puck editor targets. Defaults to `pages`. */
  pagesCollection?: string
  /** Isolated canvas stylesheet URLs (from `resolvePuckEditorStylesheets`). Never admin styles. */
  editorStylesheets?: string[]
}

export type PuckAccessStatus = 401 | 403 | null

/** 401 for anonymous, 403 for any signed-in user who is not `superadmin` or `editor`, else null. */
export function getPuckAccessStatus(user: unknown): PuckAccessStatus {
  if (user === null || user === undefined) return 401
  return extractUserRoles(user).some((role) => role === 'superadmin' || role === 'editor') ? null : 403
}

const editorOnly: Access = ({ req }) => isEditorOrAdmin({ req })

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
export function createCmsPuckPlugin(options: CmsPuckPluginOptions = {}): Plugin {
  return createPuckPlugin({
    pagesCollection: options.pagesCollection ?? 'pages',
    autoGenerateCollection: false,
    access: createCmsPuckAccess(),
    editorStylesheets: options.editorStylesheets ?? [],
  })
}
