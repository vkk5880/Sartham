import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: null as unknown, payload: null as any, writers: 0 }))

vi.mock('payload', () => ({
  getPayload: async () => ({ ...state.payload, auth: async () => ({ user: state.user }) }),
}))
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/hooks/purgeGateway', () => ({ purgeGateway: async () => ({ ok: true, mode: 'version_bump' }) }))
vi.mock('@/lib/lifecycle/quiesce', async (orig) => {
  const real = await orig<typeof import('@/lib/lifecycle/quiesce')>()
  return {
    ...real,
    trackActiveWriter: async <T,>(fn: () => Promise<T> | T) => {
      state.writers += 1
      return fn()
    },
  }
})

import { POST } from '@/app/(payload)/api/admin/plugins/[pluginId]/rpc/route'
import { setPluginConsentState } from '@/lib/plugins/consentGate'

type Doc = Record<string, any> & { id: number }
function fakePayload() {
  const db: Record<string, Doc[]> = {}
  let seq = 0
  const table = (c: string) => (db[c] ??= [])
  const match = (d: Doc, w: any): boolean =>
    !w ||
    Object.entries(w).every(([k, c]: [string, any]) =>
      k === 'and' ? c.every((x: any) => match(d, x)) : 'equals' in c ? d[k] === c.equals : 'not_equals' in c ? d[k] !== c.not_equals : true,
    )
  return {
    db,
    collections: { posts: {}, plugin_records: {}, 'audit-logs': {}, users: {} },
    find: vi.fn(async (a: any) => ({ docs: structuredClone(table(a.collection).filter((d) => match(d, a.where)).slice(0, a.limit ?? 10)) })),
    create: vi.fn(async (a: any) => {
      const doc = { ...structuredClone(a.data), id: ++seq }
      table(a.collection).push(doc)
      return doc
    }),
    update: vi.fn(async (a: any) => {
      const doc = table(a.collection).find((d) => d.id === a.id)!
      Object.assign(doc, structuredClone(a.data))
      return doc
    }),
  }
}

const ORIGIN = 'http://localhost:3000'
function rpc(pluginId: string, body: unknown, origin: string | null = ORIGIN) {
  const headers = new Headers({ host: 'localhost:3000', 'content-type': 'application/json' })
  if (origin) headers.set('origin', origin)
  const req = new Request(`${ORIGIN}/api/admin/plugins/${pluginId}/rpc`, { method: 'POST', headers, body: JSON.stringify(body) })
  return POST(req, { params: Promise.resolve({ pluginId }) })
}

function install(dataDir: string, slug: string, capabilities: string[]) {
  const dir = path.join(dataDir, 'plugins', slug)
  mkdirSync(path.join(dir, 'dist'), { recursive: true })
  writeFileSync(path.join(dir, 'dist', 'ui.esm.js'), 'export default () => null')
  writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ slug, version: '1.0.0', license: 'MIT', runtime: 'wasm', capabilities, entrypoints: { ui: 'dist/ui.esm.js' } }),
  )
}

let dataDir: string
const auditCount = () => (state.payload.db['audit-logs'] ?? []).filter((d: Doc) => d.diffJson?.event === 'plugin_rpc_denied').length
const pluginRows = () => (state.payload.db['plugin_records'] ?? []).filter((d: Doc) => d.namespace !== '__consent__')

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'plugin-rpc-'))
  vi.stubEnv('CMS_DATA_DIR', dataDir)
  install(dataDir, 'demo-plugin', ['records:read', 'records:write', 'notify', 'collections:posts:read'])
  install(dataDir, 'other-plugin', ['records:read', 'records:write'])
  state.payload = fakePayload()
  state.user = { id: 1, roles: ['superadmin'] }
  state.writers = 0
  await setPluginConsentState(state.payload, { pluginId: 'demo-plugin', enabled: true })
  await setPluginConsentState(state.payload, { pluginId: 'other-plugin', enabled: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('RBAC and CSRF', () => {
  it.each([
    [null, 401],
    [{ id: 2, roles: ['member'] }, 403],
    [{ id: 3, roles: ['editor'] }, 403],
  ])('rejects %o', async (user, status) => {
    state.user = user
    const res = await rpc('demo-plugin', { action: 'notify' })
    expect(res.status).toBe(status)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })

  it('rejects a mismatched Origin and invalid slugs', async () => {
    expect((await rpc('demo-plugin', { action: 'notify' }, 'https://evil.example')).status).toBe(403)
    expect((await rpc('Bad..Id', { action: 'notify' })).status).toBe(400)
    expect((await rpc('ghost-plugin', { action: 'notify' })).status).toBe(404)
  })

  it('rejects oversize and non-JSON bodies', async () => {
    const big = await rpc('demo-plugin', { action: 'notify', payload: { message: 'x'.repeat(1024 * 1024 + 10) } })
    expect(big.status).toBe(413)
    const req = new Request(`${ORIGIN}/api/admin/plugins/demo-plugin/rpc`, {
      method: 'POST',
      headers: { host: 'localhost:3000', origin: ORIGIN, 'content-type': 'text/plain' },
      body: 'hi',
    })
    expect((await POST(req, { params: Promise.resolve({ pluginId: 'demo-plugin' }) })).status).toBe(415)
  })
})

describe('blocked and unconsented probes', () => {
  it.each([
    [{ action: 'entries:read', collection: 'users' }],
    [{ action: 'entries:read', collection: 'audit-logs' }],
    [{ action: 'entries:read', collection: '_custom_schemas' }],
    [{ action: 'entries:read', collection: 'plugin_records' }],
    [{ action: 'entries:read', collection: 'comments' }],
  ])('denies %o with 0 writes and an audit entry', async (body) => {
    const writesBefore = state.payload.create.mock.calls.filter((c: any[]) => c[0].collection !== 'audit-logs').length
    const res = await rpc('demo-plugin', body)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'PERMISSION_DENIED' })
    expect(auditCount()).toBe(1)
    expect(state.payload.create.mock.calls.filter((c: any[]) => c[0].collection !== 'audit-logs').length).toBe(writesBefore)
  })

  it('denies a disabled plugin', async () => {
    await setPluginConsentState(state.payload, { pluginId: 'demo-plugin', enabled: false })
    expect((await rpc('demo-plugin', { action: 'notify' })).status).toBe(403)
  })

  it('serves consented entries:read with the user access context', async () => {
    const res = await rpc('demo-plugin', { action: 'entries:read', collection: 'posts', payload: { limit: 5 } })
    expect(res.status).toBe(200)
    const call = state.payload.find.mock.calls.find((c: any[]) => c[0].collection === 'posts')![0]
    expect(call).toMatchObject({ overrideAccess: false, limit: 5, user: state.user })
  })
})

describe('cross-plugin namespace isolation', () => {
  it('scopes records to pluginId, wraps writes in trackActiveWriter and hides other plugins and consent rows', async () => {
    state.writers = 0
    const w1 = await rpc('demo-plugin', { action: 'records:write', collection: 'plugin_records', payload: { recordKey: 'greeting', data: { text: 'hi' } } })
    expect(w1.status).toBe(200)
    expect(state.writers).toBe(1)
    await rpc('other-plugin', { action: 'records:write', collection: 'plugin_records', payload: { recordKey: 'secret', data: { v: 1 } } })
    expect(pluginRows().map((d: Doc) => [d.pluginId, d.recordKey])).toEqual([
      ['demo-plugin', 'greeting'],
      ['other-plugin', 'secret'],
    ])

    const read = await (await rpc('demo-plugin', { action: 'records:read', collection: 'plugin_records' })).json()
    expect(read.data.map((d: Doc) => d.recordKey)).toEqual(['greeting'])

    const consent = await rpc('demo-plugin', { action: 'records:read', collection: 'plugin_records', payload: { namespace: '__consent__' } })
    expect(consent.status).toBe(400)

    const notify = await (await rpc('demo-plugin', { action: 'notify', payload: { message: 'yo' } })).json()
    expect(notify).toEqual({ ok: true, data: { delivered: true, message: 'yo' } })
  })
})
