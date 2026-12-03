import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPluginRpcBridge, HARD_BLOCKED_COLLECTIONS, type PluginRpcRequest } from '@/lib/admin/pluginRpcBridge'

// A stand-in for the sandboxed iframe window: records what the host posts to it.
function fakeIframe() {
  const posted: Array<{ data: unknown; ports: MessagePort[] }> = []
  const win = {
    postMessage: (data: unknown, _origin: string, transfer?: MessagePort[]) => posted.push({ data, ports: transfer ?? [] }),
  } as unknown as Window
  return { win, posted }
}

const handshake = (source: unknown, origin = 'null', data: unknown = { type: 'cms:plugin-ready' }) =>
  ({ source, origin, data }) as unknown as MessageEvent

const open: Array<{ destroy: () => void }> = []
afterEach(() => {
  for (const b of open.splice(0)) b.destroy()
})

function setup(allowed: (action: string, collection?: string) => boolean = () => true) {
  const iframe = fakeIframe()
  const onExecute = vi.fn(async (req: PluginRpcRequest) => ({ echoed: req.action }))
  const bridge = createPluginRpcBridge({
    pluginId: 'demo-plugin',
    iframeWindow: iframe.win,
    checker: { hasCapability: (_id, action, collection) => allowed(action, collection) },
    onExecute,
  })
  open.push(bridge)
  return { bridge, iframe, onExecute }
}

async function connect(s: ReturnType<typeof setup>) {
  expect(s.bridge.handleBootstrapHandshake(handshake(s.iframe.win))).toBe(true)
  const init = s.iframe.posted[0]!
  const guest = init.ports[0]!
  const replies: unknown[] = []
  guest.onmessage = (e) => replies.push(e.data)
  const send = async (msg: unknown, wait = 1) => {
    const before = replies.length
    guest.postMessage(msg)
    for (let i = 0; i < 50 && replies.length < before + wait; i++) await new Promise((r) => setTimeout(r, 5))
    return replies[replies.length - 1] as Record<string, unknown>
  }
  return { init: init.data as { type: string; nonce: string }, guest, send, replies }
}

describe('one-shot null-origin handshake', () => {
  it('rejects the wrong source, a non-null origin and duplicate handshakes', async () => {
    const s = setup()
    expect(s.bridge.handleBootstrapHandshake(handshake({}))).toBe(false)
    expect(s.bridge.handleBootstrapHandshake(handshake(s.iframe.win, 'http://localhost:3000'))).toBe(false)
    expect(s.bridge.handleBootstrapHandshake(handshake(s.iframe.win, 'null', { type: 'other' }))).toBe(false)
    const { init } = await connect(s)
    expect(init).toEqual({ type: 'cms:rpc-init', nonce: s.bridge.nonce })
    expect(s.bridge.nonce).toMatch(/^[0-9a-f-]{36}$/)
    expect(s.bridge.handleBootstrapHandshake(handshake(s.iframe.win))).toBe(false)
    expect(s.iframe.posted).toHaveLength(1)
  })
})

describe('RPC validation and fail-closed gates', () => {
  it('executes a valid consented request', async () => {
    const s = setup()
    const { send } = await connect(s)
    const res = await send({ id: 'r1', nonce: s.bridge.nonce, action: 'records:read', collection: 'plugin_records' })
    expect(res).toEqual({ id: 'r1', ok: true, data: { echoed: 'records:read' } })
    expect(s.onExecute).toHaveBeenCalledTimes(1)
  })

  it('rejects forged nonces, malformed bodies, undeclared and hard-blocked collections', async () => {
    const s = setup((action, collection) => collection === 'plugin_records' || action === 'notify')
    const { send } = await connect(s)
    expect(await send({ id: 'a', nonce: '00000000-0000-4000-8000-000000000000', action: 'notify' })).toMatchObject({ error: 'INVALID_NONCE' })
    expect(await send({ id: 'b', nonce: s.bridge.nonce, action: 'drop:tables', collection: 'posts' })).toMatchObject({ error: 'BAD_REQUEST' })
    expect(await send({ id: 'c', nonce: s.bridge.nonce, action: 'entries:read', collection: 'posts', extra: 1 })).toMatchObject({ error: 'BAD_REQUEST' })
    expect(await send({ id: 'd', nonce: s.bridge.nonce, action: 'entries:read', collection: 'orders' })).toMatchObject({ error: 'PERMISSION_DENIED' })
    for (const collection of HARD_BLOCKED_COLLECTIONS) {
      expect(await send({ id: 'e', nonce: s.bridge.nonce, action: 'records:write', collection })).toMatchObject({ error: 'PERMISSION_DENIED' })
    }
    expect(s.onExecute).not.toHaveBeenCalled()
  })

  it('maps a rejected execution to an error frame', async () => {
    const s = setup()
    s.onExecute.mockRejectedValueOnce(new Error('Forbidden.'))
    const { send } = await connect(s)
    expect(await send({ id: 'x', nonce: s.bridge.nonce, action: 'notify' })).toMatchObject({ id: 'x', ok: false, error: 'PERMISSION_DENIED' })
  })
})

describe('cleanup', () => {
  it('destroy() stops processing frames and refuses new handshakes', async () => {
    const s = setup()
    const { guest, replies } = await connect(s)
    s.bridge.destroy()
    guest.postMessage({ id: 'late', nonce: s.bridge.nonce, action: 'notify' })
    await new Promise((r) => setTimeout(r, 30))
    expect(replies).toHaveLength(0)
    expect(s.onExecute).not.toHaveBeenCalled()
    expect(s.bridge.handleBootstrapHandshake(handshake(s.iframe.win))).toBe(false)
  })
})
