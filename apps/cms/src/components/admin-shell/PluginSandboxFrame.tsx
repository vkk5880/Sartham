'use client'

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { createPluginRpcBridge, type PluginPermissionChecker, type PluginRpcRequest } from '@/lib/admin/pluginRpcBridge'

export { buildPluginSandboxSrcDoc, type BuildPluginSandboxSrcDocOptions } from '@/lib/admin/pluginSandboxDoc'

export interface PluginSandboxFrameProps {
  pluginId: string
  pluginName: string
  assetBaseUrl?: string
  permissions: readonly string[]
  consentVersion: number
}

/** Sandbox flags: scripts only. Never `allow-same-origin`, `allow-top-navigation` or `allow-forms`. */
const SANDBOX = 'allow-scripts'
const WATCHED_ATTRIBUTES = ['data-admin-skin', 'data-theme', 'class', 'style']

function makeChecker(permissions: readonly string[]): PluginPermissionChecker {
  const granted = new Set(permissions)
  return {
    hasCapability(_pluginId, action, collection) {
      if (action === 'notify') return granted.has('notify')
      if (action === 'records:read' || action === 'records:write') return collection === 'plugin_records' && granted.has(action)
      if (action === 'entries:read') return collection !== undefined && granted.has(`collections:${collection}:read`)
      return false
    },
  }
}

/** Collects every `--admin-*` custom property name declared in readable same-origin stylesheets. */
function adminVarNames(): string[] {
  const names = new Set<string>()
  const visit = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if ('style' in rule && (rule as CSSStyleRule).style) {
        const style = (rule as CSSStyleRule).style
        for (let i = 0; i < style.length; i++) {
          const prop = style.item(i)
          if (prop.startsWith('--admin-')) names.add(prop)
        }
      }
      if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) visit((rule as CSSGroupingRule).cssRules)
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      visit(sheet.cssRules)
    } catch {
      // cross-origin stylesheet: not readable, skip
    }
  }
  return [...names]
}

function readTokens(el: Element) {
  const computed = getComputedStyle(el)
  const vars: Record<string, string> = {}
  for (const name of adminVarNames()) {
    const value = computed.getPropertyValue(name).trim()
    if (value) vars[name] = value
  }
  const root = document.documentElement
  const theme = root.getAttribute('data-theme') ?? (root.classList.contains('dark') ? 'dark' : undefined)
  return { type: 'cms:tokens' as const, vars, theme, skin: root.getAttribute('data-admin-skin') ?? undefined }
}

export function PluginSandboxFrame({ pluginId, pluginName, assetBaseUrl, permissions, consentVersion }: PluginSandboxFrameProps) {
  const iframeRef = React.useRef<HTMLIFrameElement>(null)
  const surfaceRef = React.useRef<HTMLDivElement>(null)
  const [status, setStatus] = React.useState<'loading' | 'connected'>('loading')
  const permissionKey = permissions.join('|')

  const src = React.useMemo(() => {
    const base = `/api/runtime/sandbox-host/${encodeURIComponent(pluginId)}`
    return assetBaseUrl ? `${base}?assetBase=${encodeURIComponent(assetBaseUrl)}` : base
  }, [pluginId, assetBaseUrl])

  React.useEffect(() => {
    const iframeWindow = iframeRef.current?.contentWindow
    if (!iframeWindow) return
    const bridge = createPluginRpcBridge({
      pluginId,
      iframeWindow,
      checker: makeChecker(permissionKey ? permissionKey.split('|') : []),
      onExecute: async (req: PluginRpcRequest) => {
        const res = await fetch(`/api/admin/plugins/${encodeURIComponent(pluginId)}/rpc`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: req.action,
            ...(req.collection !== undefined ? { collection: req.collection } : {}),
            ...(req.payload !== undefined ? { payload: req.payload } : {}),
          }),
        })
        const body = (await res.json().catch(() => ({}))) as { data?: unknown; error?: string }
        if (!res.ok) throw new Error(body.error ?? `RPC failed (${res.status})`)
        return body.data
      },
    })
    let connected = false
    const sendTokens = () => {
      if (connected && surfaceRef.current) bridge.port.postMessage(readTokens(surfaceRef.current))
    }
    const onMessage = (event: MessageEvent) => {
      if (bridge.handleBootstrapHandshake(event)) {
        connected = true
        setStatus('connected')
        sendTokens()
      }
    }
    window.addEventListener('message', onMessage)
    const observer = new MutationObserver(sendTokens)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: WATCHED_ATTRIBUTES })
    if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: WATCHED_ATTRIBUTES })
    return () => {
      window.removeEventListener('message', onMessage)
      observer.disconnect()
      bridge.destroy()
    }
  }, [pluginId, permissionKey, src])

  return (
    <div ref={surfaceRef} className="cms-admin-surface" data-plugin-sandbox={pluginId}>
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            {pluginName}
            <Badge variant="secondary">Sandboxed</Badge>
            <Badge variant="outline">Consent v{consentVersion}</Badge>
            <Badge variant={status === 'connected' ? 'default' : 'outline'} data-plugin-frame-status={status}>
              {status === 'connected' ? 'Connected' : 'Loading'}
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <iframe
            key={src}
            ref={iframeRef}
            title={`${pluginName} plugin`}
            src={src}
            sandbox={SANDBOX}
            referrerPolicy="no-referrer"
            className="h-[600px] w-full rounded border-0"
            data-plugin-frame={pluginId}
          />
        </CardContent>
      </Card>
    </div>
  )
}

export default PluginSandboxFrame
