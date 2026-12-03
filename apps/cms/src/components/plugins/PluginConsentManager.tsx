'use client'

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import type { InstalledPluginOverview, PluginConsentState } from '@/lib/plugins/consentGate'
import type { PluginDryRunResult } from '@/lib/plugins/dryRun'
import { DryRunViewer } from './DryRunViewer'

export interface PluginConsentManagerProps {
  plugins: InstalledPluginOverview[]
  consentEndpoint?: string
  fetchImpl?: typeof fetch
}

type ConsentPatch = {
  enabled?: boolean
  grantedCapabilities?: string[]
  deniedCapabilities?: string[]
  localTrustOverride?: boolean
}

const SAMPLE_RECORD = { id: 'sample', title: 'Sample record', status: 'draft' }

function PluginCard({
  plugin,
  onSave,
  onDryRun,
  busy,
}: {
  plugin: InstalledPluginOverview
  onSave: (pluginId: string, patch: ConsentPatch) => Promise<void>
  onDryRun: (pluginId: string) => Promise<void>
  busy: boolean
}) {
  const consent = plugin.consent
  const denied = new Set(consent?.deniedCapabilities ?? [])
  const granted = new Set(consent?.grantedCapabilities ?? [])
  const isAllowed = (cap: string) => granted.has(cap) && !denied.has(cap)
  const needsOverride = plugin.runtime === 'trusted' && !plugin.signatureValid

  const toggleCapability = (cap: string, allow: boolean) => {
    const nextGranted = new Set(granted)
    const nextDenied = new Set(denied)
    if (allow) {
      nextGranted.add(cap)
      nextDenied.delete(cap)
    } else {
      nextDenied.add(cap)
    }
    void onSave(plugin.pluginId, { grantedCapabilities: [...nextGranted], deniedCapabilities: [...nextDenied] })
  }

  return (
    <Card data-plugin-card={plugin.pluginId}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {plugin.name}
          <span className="text-sm font-normal text-muted-foreground">v{plugin.version}</span>
        </CardTitle>
        <CardDescription className="flex flex-wrap gap-2">
          <Badge variant={plugin.runtime === 'trusted' ? 'destructive' : 'secondary'} data-runtime-badge={plugin.runtime}>
            {plugin.runtime}
          </Badge>
          <Badge variant={plugin.signatureValid ? 'default' : 'outline'} data-signature-badge={plugin.signatureValid ? 'verified' : 'unverified'}>
            {plugin.signatureValid ? 'Signature verified' : plugin.signed ? 'Signature invalid' : 'Unsigned'}
          </Badge>
          <Badge variant="outline">{plugin.license}</Badge>
          {consent ? <Badge variant="outline">Consent v{consent.consentVersion}</Badge> : null}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {plugin.error ? (
          <p role="alert" className="text-sm text-destructive">
            {plugin.error}
          </p>
        ) : null}
        <label className="flex items-center justify-between gap-4">
          <span className="font-medium">Enabled</span>
          <Switch
            aria-label={`Enable ${plugin.name}`}
            checked={consent?.enabled ?? false}
            disabled={busy || Boolean(plugin.error)}
            onCheckedChange={(checked) => void onSave(plugin.pluginId, { enabled: checked })}
          />
        </label>
        {plugin.capabilities.length > 0 ? (
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">Capabilities</legend>
            {plugin.capabilities.map((cap) => (
              <label key={cap} className="flex items-center justify-between gap-4 text-sm" data-capability={cap}>
                <code>{cap}</code>
                <Switch
                  aria-label={`Allow ${cap}`}
                  checked={isAllowed(cap)}
                  disabled={busy || !consent?.enabled}
                  onCheckedChange={(checked) => toggleCapability(cap, checked)}
                />
              </label>
            ))}
          </fieldset>
        ) : null}
        {needsOverride ? (
          <label className="flex items-center justify-between gap-4 rounded border border-destructive p-3 text-sm" data-local-trust>
            <span>
              <strong>Trust this unsigned local plugin.</strong> It will run as native code with full server access to the
              capabilities above.
            </span>
            <Switch
              aria-label={`Trust ${plugin.name} locally`}
              checked={consent?.localTrustOverride ?? false}
              disabled={busy}
              onCheckedChange={(checked) => void onSave(plugin.pluginId, { localTrustOverride: checked })}
            />
          </label>
        ) : null}
      </CardContent>
      {plugin.runtime === 'wasm' ? (
        <CardFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void onDryRun(plugin.pluginId)}>
            Dry run
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  )
}

export function PluginConsentManager({ plugins: initial, consentEndpoint = '/api/admin/plugins/consent', fetchImpl }: PluginConsentManagerProps) {
  const [plugins, setPlugins] = React.useState(initial)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [dryRun, setDryRun] = React.useState<{ pluginId: string; result: PluginDryRunResult | null } | null>(null)
  const doFetch = fetchImpl ?? fetch

  const post = async (body: Record<string, unknown>) => {
    const res = await doFetch(consentEndpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string; consent?: PluginConsentState; dryRun?: PluginDryRunResult }
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`)
    return data
  }

  const onSave = async (pluginId: string, patch: ConsentPatch) => {
    setBusy(true)
    setError(null)
    try {
      const data = await post({ pluginId, ...patch })
      if (data.consent) {
        setPlugins((list) => list.map((p) => (p.pluginId === pluginId ? { ...p, consent: data.consent! } : p)))
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const onDryRun = async (pluginId: string) => {
    setBusy(true)
    setError(null)
    try {
      const data = await post({ pluginId, dryRunPayload: { hookName: 'beforeChange', sourceRecord: SAMPLE_RECORD } })
      setDryRun({ pluginId, result: data.dryRun ?? null })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-4" data-plugin-consent-manager>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {plugins.length === 0 ? (
        <p className="text-sm text-muted-foreground">No plugins are installed in the plugins data folder.</p>
      ) : (
        plugins.map((p) => <PluginCard key={p.pluginId} plugin={p} onSave={onSave} onDryRun={onDryRun} busy={busy} />)
      )}
      <DryRunViewer
        pluginId={dryRun?.pluginId ?? ''}
        result={dryRun?.result ?? null}
        open={dryRun !== null}
        onOpenChange={(open) => {
          if (!open) setDryRun(null)
        }}
      />
    </div>
  )
}

export default PluginConsentManager
