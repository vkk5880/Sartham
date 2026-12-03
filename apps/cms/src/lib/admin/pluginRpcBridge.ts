/**
 * Host side of the Door 3 RPC channel. The plugin UI runs in `<iframe sandbox="allow-scripts">`, so its
 * origin is the opaque `'null'`. Browser-safe: no Node, database or Payload imports.
 *
 * 1. One-shot bootstrap: `{ type: 'cms:plugin-ready' }` from the iframe window with origin `'null'`.
 * 2. A per-mount `MessageChannel` plus a UUID nonce checked on every frame.
 * 3. Zod envelope validation.
 * 4. Hard-blocked collections and the permission checker, both fail closed, before `onExecute`.
 */
import { z } from 'zod'
import { HARD_BLOCKED_PLUGIN_COLLECTIONS } from '@cms/sandbox/permissionCache'

export const HARD_BLOCKED_COLLECTIONS: ReadonlySet<string> = HARD_BLOCKED_PLUGIN_COLLECTIONS

const COLLECTION_RE = /^[a-z_][a-z0-9_-]{0,62}$/

export const PluginRpcRequestSchema = z.strictObject({
  id: z.string().min(1).max(64),
  nonce: z.uuid(),
  action: z.enum(['records:read', 'records:write', 'entries:read', 'notify']),
  collection: z.string().regex(COLLECTION_RE).optional(),
  payload: z.unknown().optional(),
})

export type PluginRpcRequest = z.infer<typeof PluginRpcRequestSchema>

export interface PluginPermissionChecker {
  hasCapability(pluginId: string, action: PluginRpcRequest['action'], collection?: string): boolean
}

export interface CreatePluginRpcBridgeOptions {
  pluginId: string
  iframeWindow: Window
  checker: PluginPermissionChecker
  onExecute: (req: PluginRpcRequest) => Promise<unknown>
}

export interface PluginRpcBridgeHandle {
  nonce: string
  /** Host end of the channel. Valid only after the handshake. */
  port: MessagePort
  handleBootstrapHandshake: (event: MessageEvent) => boolean
  destroy: () => void
}

export type PluginRpcErrorCode = 'INVALID_NONCE' | 'BAD_REQUEST' | 'PERMISSION_DENIED' | 'EXECUTION_FAILED'

export interface PluginRpcResponse {
  id: string
  ok: boolean
  data?: unknown
  error?: PluginRpcErrorCode
  message?: string
}

function randomNonce(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  throw new Error('crypto.randomUUID is required for the plugin RPC bridge')
}

export function createPluginRpcBridge(options: CreatePluginRpcBridgeOptions): PluginRpcBridgeHandle {
  const nonce = randomNonce()
  const channel = new MessageChannel()
  const port = channel.port1
  let portTransferred = false
  let destroyed = false

  const reply = (response: PluginRpcResponse) => {
    if (!destroyed) port.postMessage(response)
  }

  const onPortMessage = (event: MessageEvent) => {
    if (destroyed) return
    const raw = event.data as Record<string, unknown> | null
    const id = raw && typeof raw.id === 'string' ? raw.id.slice(0, 64) : ''
    if (!raw || typeof raw !== 'object' || raw.nonce !== nonce) {
      reply({ id, ok: false, error: 'INVALID_NONCE' })
      return
    }
    const parsed = PluginRpcRequestSchema.safeParse(raw)
    if (!parsed.success) {
      reply({ id, ok: false, error: 'BAD_REQUEST' })
      return
    }
    const req = parsed.data
    if (req.collection !== undefined && HARD_BLOCKED_COLLECTIONS.has(req.collection)) {
      reply({ id: req.id, ok: false, error: 'PERMISSION_DENIED' })
      return
    }
    if (req.action !== 'notify' && req.collection === undefined) {
      reply({ id: req.id, ok: false, error: 'BAD_REQUEST' })
      return
    }
    let allowed = false
    try {
      allowed = options.checker.hasCapability(options.pluginId, req.action, req.collection) === true
    } catch {
      allowed = false
    }
    if (!allowed) {
      reply({ id: req.id, ok: false, error: 'PERMISSION_DENIED' })
      return
    }
    options.onExecute(req).then(
      (data) => reply({ id: req.id, ok: true, data }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Request failed'
        reply({ id: req.id, ok: false, error: /forbidden|denied|403/i.test(message) ? 'PERMISSION_DENIED' : 'EXECUTION_FAILED', message })
      },
    )
  }

  return {
    nonce,
    port,
    handleBootstrapHandshake(event: MessageEvent) {
      if (destroyed || portTransferred) return false
      if (event.source !== options.iframeWindow || event.origin !== 'null') return false
      const data = event.data as { type?: unknown } | null
      if (!data || typeof data !== 'object' || data.type !== 'cms:plugin-ready') return false
      portTransferred = true
      port.onmessage = onPortMessage
      port.start()
      options.iframeWindow.postMessage({ type: 'cms:rpc-init', nonce }, '*', [channel.port2])
      return true
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      port.onmessage = null
      port.close()
    },
  }
}
