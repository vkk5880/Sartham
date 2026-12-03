// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: null as unknown, payload: null as unknown, purges: [] as unknown[] }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    ...(state.payload as object),
    auth: async () => ({ user: state.user }),
  }),
}))
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;${to}` })
  },
}))
vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: async (input: unknown) => {
    state.purges.push(input)
    return { ok: true, mode: 'version_bump' }
  },
}))
// Test stand-in for the admin shell with the same role contract.
vi.mock('@/lib/admin/renderAdminCustomView', () => ({
  renderAdminCustomView: async (opts: any) => {
    const { redirect } = await import('next/navigation')
    const user = state.user as { roles?: string[] } | null
    if (!user) redirect('/admin/login')
    const roles: string[] = user!.roles ?? []
    if (!roles.some((r) => opts.allowedRoles.includes(r))) return <div data-admin-forbidden="403" />
    return <div className="cms-admin-surface">{await opts.render({ payload: state.payload, user, roles, params: {}, searchParams: {} })}</div>
  },
}))

import { POST } from '@/app/(payload)/api/admin/plugins/consent/route'
import AdminPluginsConsentPage from '@/app/(payload)/admin/custom/plugins/page'
import { BUILTIN_ADMIN_FEATURES, MOUNTED_ADMIN_ROUTES } from '@/lib/admin/capabilities'
import { PluginConsentManager } from '@/components/plugins/PluginConsentManager'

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
    find: async (a: any) => ({ docs: structuredClone(table(a.collection).filter((d) => match(d, a.where)).slice(0, a.limit ?? 10)) }),
    create: async (a: any) => {
      const doc = { ...structuredClone(a.data), id: ++seq }
      table(a.collection).push(doc)
      return doc
    },
    update: async (a: any) => {
      const doc = table(a.collection).find((d) => d.id === a.id)!
      Object.assign(doc, structuredClone(a.data))
      return doc
    },
  }
}

const ORIGIN = 'http://localhost:3000'
function request(body: unknown, origin: string | null = ORIGIN) {
  const headers = new Headers({ host: 'localhost:3000', 'content-type': 'application/json', cookie: 'payload-token=x' })
  if (origin) headers.set('origin', origin)
  return new Request(`${ORIGIN}/api/admin/plugins/consent`, { method: 'POST', headers, body: JSON.stringify(body) })
}

let dataDir: string
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'plugins-ui-'))
  const dir = path.join(dataDir, 'plugins', 'hello-wasm', 'dist')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'server.wasm'), 'var __cmsPlugin = { hooks: { beforeChange: (d) => ({ ...d, title: d.title + "!" }) } };')
  writeFileSync(
    path.join(dataDir, 'plugins', 'hello-wasm', 'manifest.json'),
    JSON.stringify({
      slug: 'hello-wasm',
      name: 'Hello Wasm',
      version: '1.0.0',
      license: 'MIT',
      runtime: 'wasm',
      capabilities: ['records:read', 'collections:posts:write'],
      entrypoints: { server: 'dist/server.wasm' },
    }),
  )
  vi.stubEnv('CMS_DATA_DIR', dataDir)
  state.payload = fakePayload()
  state.user = { id: 1, roles: ['superadmin'] }
  state.purges.length = 0
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('POST /api/admin/plugins/consent RBAC and CSRF', () => {
  it.each([
    [null, 401],
    [{ id: 2, roles: ['member'] }, 403],
    [{ id: 3, roles: ['editor'] }, 403],
  ])('rejects %o with %i', async (user, status) => {
    state.user = user
    const res = await POST(request({ pluginId: 'hello-wasm', enabled: true }))
    expect(res.status).toBe(status)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })

  it('rejects a cookie POST with a mismatched Origin', async () => {
    const res = await POST(request({ pluginId: 'hello-wasm', enabled: true }, 'https://evil.example'))
    expect(res.status).toBe(403)
  })

  it('updates consentVersion, writes AuditLogs and fires a version_bump purge', async () => {
    const res = await POST(request({ pluginId: 'hello-wasm', enabled: true }))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    const body = await res.json()
    expect(body).toMatchObject({ ok: true, consentVersion: 1, consent: { enabled: true } })
    const again = await (await POST(request({ pluginId: 'hello-wasm', deniedCapabilities: ['records:read'] }))).json()
    expect(again.consentVersion).toBe(2)
    const db = (state.payload as ReturnType<typeof fakePayload>).db
    expect(db['plugin_records']?.[0]?.payload.consentVersion).toBe(2)
    expect(db['audit-logs']).toHaveLength(2)
    expect(state.purges).toEqual([expect.objectContaining({ mode: 'version_bump' }), expect.objectContaining({ mode: 'version_bump' })])
  })

  it('runs a dry run without writing and validates the body', async () => {
    const res = await POST(request({ pluginId: 'hello-wasm', dryRunPayload: { hookName: 'beforeChange', sourceRecord: { title: 'a' } } }))
    const body = await res.json()
    expect(body.dryRun.jsonPatch).toEqual([{ op: 'replace', path: '/title', value: 'a!' }])
    expect((state.payload as ReturnType<typeof fakePayload>).db['plugin_records']).toBeUndefined()
    expect((await POST(request({ pluginId: 'Bad Id' }))).status).toBe(400)
    expect((await POST(request({ pluginId: 'ghost-plugin', enabled: true }))).status).toBe(404)
  })
})

describe('/admin/custom/plugins page', () => {
  it('registers the plugins capability flag and mounted route', () => {
    expect(BUILTIN_ADMIN_FEATURES.has('plugins')).toBe(true)
    expect(MOUNTED_ADMIN_ROUTES.has('plugins')).toBe(true)
  })

  it('redirects anonymous users and forbids editors', async () => {
    state.user = null
    await expect(AdminPluginsConsentPage()).rejects.toThrow(/NEXT_REDIRECT/)
    state.user = { id: 3, roles: ['editor'] }
    render(await AdminPluginsConsentPage())
    expect(document.querySelector('[data-admin-forbidden="403"]')).not.toBeNull()
  })

  it('renders plugin cards with runtime, signature badges and capability switches', async () => {
    render(await AdminPluginsConsentPage())
    const card = document.querySelector('[data-plugin-card="hello-wasm"]') as HTMLElement
    expect(card.closest('.cms-admin-surface')).not.toBeNull()
    expect(within(card).getByText('wasm').getAttribute('data-runtime-badge')).toBe('wasm')
    expect(card.querySelector('[data-signature-badge="unverified"]')).not.toBeNull()
    expect(card.querySelectorAll('[data-capability]')).toHaveLength(2)
    expect(within(card).getByRole('switch', { name: 'Enable Hello Wasm' })).toBeTruthy()
  })

  it('opens the DryRunViewer from the dry run button', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, dryRun: { before: {}, after: {}, jsonPatch: [{ op: 'add', path: '/x', value: 1 }], cpuMs: 1, heapBytes: 2048, timedOut: false } }), {
        status: 200,
      }),
    )
    render(
      <PluginConsentManager
        fetchImpl={fetchImpl as unknown as typeof fetch}
        plugins={[
          {
            pluginId: 'hello-wasm',
            name: 'Hello Wasm',
            version: '1.0.0',
            runtime: 'wasm',
            license: 'MIT',
            capabilities: [],
            networkAllowlist: [],
            hasUi: false,
            signed: false,
            signatureValid: false,
            consent: null,
          },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Dry run' }))
    await waitFor(() => expect(screen.getByTestId('dry-run-viewer')).toBeTruthy())
    expect(document.querySelector('[data-patch-path="/x"]')).not.toBeNull()
  })
})
