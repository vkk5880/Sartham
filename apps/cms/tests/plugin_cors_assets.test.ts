import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { GET as getAsset, OPTIONS as optionsAsset } from '@/app/api/runtime/plugins/[...path]/route'
import { GET as getShim } from '@/app/api/runtime/sandbox-shim/[pkg]/route'
import nextConfig from '../next.config'

let dataDir: string

beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'plugin-assets-'))
  const dist = path.join(dataDir, 'plugins', 'demo-plugin', 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(path.join(dist, 'ui.esm.js'), 'export default function Ui() { return null }')
  writeFileSync(path.join(dist, 'styles.css'), '.x{color:red}')
  writeFileSync(path.join(dist, 'server.wasm'), 'var __cmsPlugin = {}')
  writeFileSync(path.join(dist, 'server.mjs'), 'export {}')
  writeFileSync(path.join(dataDir, 'plugins', 'demo-plugin', 'manifest.json'), '{}')
  writeFileSync(path.join(dataDir, 'cms.db'), 'secret')
  symlinkSync(path.join(dataDir, 'cms.db'), path.join(dist, 'linked.js'))
  vi.stubEnv('CMS_DATA_DIR', dataDir)
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

const asset = (...segments: string[]) =>
  getAsset(new Request(`http://localhost/api/runtime/plugins/${segments.join('/')}`), { params: Promise.resolve({ path: segments }) })

describe('GET /api/runtime/plugins/[...path]', () => {
  it('serves dist assets with non-credentialed CORS', async () => {
    const res = await asset('demo-plugin', 'dist', 'ui.esm.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^application\/javascript/)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await res.text()).toContain('export default')
    const css = await asset('demo-plugin', 'dist', 'styles.css')
    expect(css.headers.get('content-type')).toMatch(/^text\/css/)
  })

  it.each([
    [['..', 'cms.db']],
    [['demo-plugin', '..', '..', 'cms.db']],
    [['demo-plugin', 'manifest.json']],
    [['demo-plugin', 'dist', 'server.wasm']],
    [['demo-plugin', 'dist', 'server.mjs']],
    [['demo-plugin', 'dist', 'linked.js']],
    [['demo-plugin', 'dist', '%2e%2e', 'cms.db']],
    [['ghost-plugin', 'dist', 'ui.esm.js']],
  ])('blocks %j', async (segments) => {
    const res = await asset(...segments)
    expect([403, 404]).toContain(res.status)
    expect(await res.text()).not.toContain('secret')
  })

  it('answers CORS preflight without credentials', () => {
    const res = optionsAsset()
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()
  })
})

const shim = (pkg: string) => getShim(new Request(`http://localhost/api/runtime/sandbox-shim/${pkg}`), { params: Promise.resolve({ pkg }) })

describe('GET /api/runtime/sandbox-shim/[pkg]', () => {
  it.each(['react', 'react-dom', 'react-dom-client', 'react-jsx-runtime'])('serves standalone ESM for %s', async (pkg) => {
    const res = await shim(pkg)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^application\/javascript/)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('x-react-version')).toBe('19.3.1')
    const body = await res.text()
    expect(body).not.toMatch(/__CMS_REACT_HOST__|window\.parent/)
    expect(body).toMatch(/export default m;/)
  })

  it('exports React hooks and the JSX runtime by name', async () => {
    expect(await (await shim('react')).text()).toMatch(/export const useState = m\.useState;/)
    expect(await (await shim('react-jsx-runtime')).text()).toMatch(/export const jsx = m\.jsx;/)
    expect(await (await shim('react-dom-client')).text()).toMatch(/export const createRoot = m\.createRoot;/)
  })

  it('returns 404 for anything else', async () => {
    for (const pkg of ['react-dom-server', 'lodash', '..']) expect((await shim(pkg)).status).toBe(404)
  })

  it('maps nested specifiers through next.config rewrites', async () => {
    const rewrites = await (nextConfig as { rewrites?: () => Promise<unknown> }).rewrites?.()
    expect(JSON.stringify(rewrites)).toContain('/api/runtime/sandbox-shim/react-jsx-runtime')
    expect(JSON.stringify(rewrites)).toContain('/api/runtime/sandbox-shim/react-dom-client')
  })
})
