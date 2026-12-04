import fs from 'node:fs'
import path from 'node:path'
import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import type { Payload } from 'payload'
import { PluginSandboxFrame } from '@/components/admin-shell/PluginSandboxFrame'
import { DynamicEntryManager, type DynamicEntry } from '@/components/schema-builder/DynamicEntryManager'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'
import { getCmsDataDir } from '@/lib/paths'
import { getPluginPermissionCache, syncPluginPermissionCache } from '@/lib/plugins/consentGate'
import { PluginPathError, readContainedPluginManifest } from '@/lib/plugins/paths'
import { verifyTrustedBundleSignature } from '@/lib/plugins/trustedLoader'
import { actorFromUser, listEntries, parseRbacRules, policyAllows } from '@/lib/schemas/extQueryExecutor'
import { findSchemaBySlug } from '@/lib/schemas/schemaLifecycle'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Custom content',
  robots: { index: false, follow: false },
}

const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,62}$/
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024

type PluginInspection =
  | { kind: 'none' }
  | { kind: 'escape' }
  | { kind: 'plugin'; name: string; version: string; runtime: string }

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

/** Never follows a symlink. The id is validated and contained before any filesystem access. */
function inspectPluginDirectory(pluginId: string): PluginInspection {
  const root = path.join(getCmsDataDir(), 'plugins')
  const dir = path.join(root, pluginId)
  if (path.dirname(dir) !== root || !dir.startsWith(root + path.sep)) return { kind: 'escape' }
  const rootStat = lstatOrNull(root)
  if (!rootStat) return { kind: 'none' }
  if (rootStat.isSymbolicLink()) return { kind: 'escape' }
  const dirStat = lstatOrNull(dir)
  if (!dirStat) return { kind: 'none' }
  if (dirStat.isSymbolicLink()) return { kind: 'escape' }
  if (!dirStat.isDirectory()) return { kind: 'none' }
  const realRoot = fs.realpathSync(root)
  if (!fs.realpathSync(dir).startsWith(realRoot + path.sep)) return { kind: 'escape' }
  const manifestPath = path.join(dir, 'manifest.json')
  const manifestStat = lstatOrNull(manifestPath)
  if (!manifestStat) return { kind: 'none' }
  if (manifestStat.isSymbolicLink()) return { kind: 'escape' }
  if (!manifestStat.isFile() || manifestStat.size > MAX_MANIFEST_BYTES) return { kind: 'none' }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown; runtime?: unknown }
    return {
      kind: 'plugin',
      name: typeof parsed.name === 'string' ? parsed.name.slice(0, 200) : pluginId,
      version: typeof parsed.version === 'string' ? parsed.version.slice(0, 40) : 'unknown',
      runtime: parsed.runtime === 'trusted' ? 'trusted' : 'wasm',
    }
  } catch {
    return { kind: 'none' }
  }
}

function StatusPanel({ status, title, children }: { status: '403' | '404' | '409'; title: string; children?: ReactNode }) {
  return (
    <section role="alert" data-door3-status={status} className="cms-admin-surface m-8 rounded-md border border-border p-6">
      <h1 className="text-lg font-semibold">{title}</h1>
      {children}
      <p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- /admin is the Payload-owned plane outside the Next pages router; a full page load is intended. */}
        <a href="/admin">Return to dashboard</a>
      </p>
    </section>
  )
}

/**
 * Mounts a Tier-2 plugin UI only when it is consented, its signature is trusted (or a superadmin set the
 * local trust override for a trusted-runtime plugin) and it ships a UI entrypoint. Every check fails closed
 * before any plugin asset is referenced.
 */
async function renderPluginFrame(payload: Payload, pluginId: string): Promise<ReactNode> {
  let contained
  try {
    contained = readContainedPluginManifest(pluginId)
  } catch (err) {
    if (err instanceof PluginPathError && err.status === 409) {
      return (
        <StatusPanel status="409" title="Security warning">
          <p>The plugin “{pluginId}” failed its containment check. Nothing was loaded.</p>
        </StatusPanel>
      )
    }
    return <StatusPanel status="404" title="Not found" />
  }
  const manifest = contained.manifest
  const cache = getPluginPermissionCache()
  const consent = await syncPluginPermissionCache(payload, pluginId, cache)
  if (!consent || !consent.enabled) {
    return (
      <StatusPanel status="403" title="Plugin not enabled">
        <p>Enable “{manifest.name ?? pluginId}” and approve its capabilities in Installed Plugins first.</p>
      </StatusPanel>
    )
  }
  const signature = verifyTrustedBundleSignature({ pluginId, contained })
  if (manifest.runtime === 'trusted' && !signature.valid && !consent.localTrustOverride) {
    return (
      <StatusPanel status="403" title="Untrusted plugin">
        <p>This plugin’s signature could not be verified. Nothing was loaded.</p>
      </StatusPanel>
    )
  }
  if (!manifest.entrypoints.ui) {
    return (
      <StatusPanel status="404" title="No interface">
        <p>“{manifest.name ?? pluginId}” has no admin interface.</p>
      </StatusPanel>
    )
  }
  const permissions = [...(cache.getCompiled(pluginId)?.allAllowedScopes ?? [])]
  return (
    <section data-door3-plugin={pluginId} className="flex flex-col gap-4 p-6">
      <p className="text-sm text-muted-foreground">
        Version {manifest.version} · runtime {manifest.runtime}
      </p>
      <PluginSandboxFrame
        pluginId={pluginId}
        pluginName={manifest.name ?? pluginId}
        permissions={permissions}
        consentVersion={consent.consentVersion}
      />
    </section>
  )
}

export interface CustomExtAdminPageProps {
  params?: Promise<RawRouteParams> | RawRouteParams
  searchParams?: Promise<RawRouteParams> | RawRouteParams
}

export default async function CustomExtAdminPage(props: CustomExtAdminPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin', 'editor'],
    route: '/admin/custom/ext',
    segments: ['ext'],
    params: props.params,
    searchParams: props.searchParams,
    render: async ({ params, payload, user, roles }) => {
      const raw = params.pluginId
      const pluginId = Array.isArray(raw) ? raw[0] : raw
      if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) {
        return <StatusPanel status="404" title="Not found" />
      }
      const plugin = inspectPluginDirectory(pluginId)
      if (plugin.kind === 'escape') {
        return (
          <StatusPanel status="409" title="Security warning">
            <p>The plugin directory for “{pluginId}” is a symlink or resolves outside the plugins folder. Nothing was loaded.</p>
          </StatusPanel>
        )
      }
      const found = await findSchemaBySlug(payload, pluginId)
      const schema = found && found.status !== 'archived' ? found : null
      if (schema && plugin.kind === 'plugin') {
        return (
          <StatusPanel status="409" title="Security warning">
            <p>“{pluginId}” matches both a custom schema and an installed plugin. Resolve the collision before editing.</p>
          </StatusPanel>
        )
      }
      if (plugin.kind === 'plugin') {
        if (!roles.includes('superadmin')) return <StatusPanel status="403" title="Forbidden" />
        return renderPluginFrame(payload, pluginId)
      }
      if (!schema) return <StatusPanel status="404" title="Not found" />

      const actor = actorFromUser(user)
      let allowed = false
      try {
        allowed = policyAllows(parseRbacRules(schema.rbacRules).read, actor)
      } catch {
        allowed = false
      }
      if (!allowed) return <StatusPanel status="403" title="Forbidden" />

      const initial = await listEntries(payload, schema.slug, new URLSearchParams({ limit: '100', sort: '-updatedAt' }), actor)
      return (
        <DynamicEntryManager
          schema={{ slug: schema.slug, label: schema.label, storageEngine: schema.storageEngine, fields: schema.fields, puckTemplateSlug: schema.puckTemplateSlug, defaultLocale: schema.defaultLocale ?? undefined, supportedLocales: schema.supportedLocales ?? undefined }}
          initialEntries={initial.docs as DynamicEntry[]}
        />
      )
    },
  })
}
