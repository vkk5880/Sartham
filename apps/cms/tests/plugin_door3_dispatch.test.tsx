// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: null as any, payload: null as any }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`)
  },
}))
vi.mock('@/hooks/purgeGateway', () => ({ purgeGateway: async () => ({ ok: true, mode: 'version_bump' }) }))
vi.mock('@/lib/admin/renderAdminCustomView', () => ({
  renderAdminCustomView: async (opts: any) => {
    const roles: string[] = state.user.roles
    if (!roles.some((r) => opts.allowedRoles.includes(r))) return <div data-admin-forbidden="403" />
    return <div className="cms-admin-surface">{await opts.render({ payload: state.payload, user: state.user, roles, params: await opts.params, searchParams: {} })}</div>
  },
}))

import CustomExtAdminPage from '@/app/(payload)/admin/custom/ext/[pluginId]/page'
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
    find: async (a: any) => ({ docs: structuredClone(table(a.collection).filter((d) => match(d, a.where)).slice(0, a.limit ?? 10)) }),
    create: async (a: any) => {
      const doc = { ...structuredClone(a.data), id: ++seq }
      table(a.collection).push(doc)
      return doc
    },
    update: async (a: any) => Object.assign(table(a.collection).find((d) => d.id === a.id)!, structuredClone(a.data)),
  }
}

function install(dataDir: string, slug: string, manifest: Record<string, unknown>) {
  const dir = path.join(dataDir, 'plugins', slug)
  mkdirSync(path.join(dir, 'dist'), { recursive: true })
  writeFileSync(path.join(dir, 'dist', 'ui.esm.js'), 'export default () => null')
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ slug, version: '1.0.0', license: 'MIT', ...manifest }))
}

let dataDir: string
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'door3-dispatch-'))
  vi.stubEnv('CMS_DATA_DIR', dataDir)
  install(dataDir, 'evil-plugin', { name: 'Evil', runtime: 'wasm', capabilities: ['notify'], entrypoints: { ui: 'dist/ui.esm.js' } })
  install(dataDir, 'unsigned-native', { runtime: 'trusted', capabilities: ['notify'], entrypoints: { server: 'dist/server.mjs', ui: 'dist/ui.esm.js' } })
  state.payload = fakePayload()
  state.user = { id: 1, roles: ['superadmin'] }
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

const page = async (pluginId: string) => render(await CustomExtAdminPage({ params: { pluginId } }))

describe('Door 3 plugin dispatch', () => {
  it('mounts a consented plugin only inside a scripts-only sandbox frame', async () => {
    await setPluginConsentState(state.payload, { pluginId: 'evil-plugin', enabled: true })
    const { container } = await page('evil-plugin')
    const frame = container.querySelector('iframe[data-plugin-frame="evil-plugin"]') as HTMLIFrameElement
    expect(frame).not.toBeNull()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.getAttribute('src')).toBe('/api/runtime/sandbox-host/evil-plugin')
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(container.querySelector('script')).toBeNull()
  })

  it('blocks editors, disabled plugins and unsigned trusted plugins', async () => {
    state.user = { id: 2, roles: ['editor'] }
    expect((await page('evil-plugin')).container.querySelector('[data-door3-status="403"]')).not.toBeNull()
    cleanup()
    state.user = { id: 1, roles: ['superadmin'] }
    expect((await page('evil-plugin')).container.querySelector('iframe')).toBeNull()
    cleanup()
    await setPluginConsentState(state.payload, { pluginId: 'unsigned-native', enabled: true })
    const r = await page('unsigned-native')
    expect(r.container.querySelector('[data-door3-status="403"]')?.textContent).toMatch(/signature/)
    expect(r.container.querySelector('iframe')).toBeNull()
  })
})
