import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPluginSandboxCsp, buildPluginSandboxSrcDoc, sanitizePluginSandboxAssetBaseUrl } from '@/lib/admin/pluginSandboxDoc'
import { GET } from '@/app/api/runtime/sandbox-host/[pluginId]/route'

const ORIGIN = 'http://localhost:3000'
const NONCE = 'abcdefghijklmnopqrstuv'

describe('buildPluginSandboxCsp', () => {
  it('names the host origin explicitly and blocks network, objects and base', () => {
    const csp = buildPluginSandboxCsp({ pluginId: 'demo-plugin', hostOrigin: ORIGIN, cspNonce: NONCE })
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain(`script-src ${ORIGIN}/_plugins/demo-plugin/dist/ ${ORIGIN}/api/runtime/plugins/demo-plugin/dist/ ${ORIGIN}/api/runtime/sandbox-shim/ 'nonce-${NONCE}'`)
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).not.toContain('frame-ancestors')
    expect(csp).not.toContain("'self'")
  })

  it('rejects unsafe plugin ids, origins and nonces', () => {
    expect(() => buildPluginSandboxCsp({ pluginId: '../x', hostOrigin: ORIGIN, cspNonce: NONCE })).toThrow()
    expect(() => buildPluginSandboxCsp({ pluginId: 'demo-plugin', hostOrigin: 'javascript:alert(1)', cspNonce: NONCE })).toThrow()
    expect(() => buildPluginSandboxCsp({ pluginId: 'demo-plugin', hostOrigin: ORIGIN, cspNonce: "x' 'unsafe-inline" })).toThrow()
  })
})

describe('buildPluginSandboxSrcDoc', () => {
  it('embeds the import map, nonce-gated scripts and the ready handshake', () => {
    const html = buildPluginSandboxSrcDoc({ pluginId: 'demo-plugin', hostOrigin: ORIGIN, cspNonce: NONCE })
    expect(html).toContain('<script type="importmap" nonce="abcdefghijklmnopqrstuv">')
    expect(html).toContain(`"react":"${ORIGIN}/api/runtime/sandbox-shim/react"`)
    expect(html).toContain(`"react/jsx-runtime":"${ORIGIN}/api/runtime/sandbox-shim/react/jsx-runtime"`)
    expect(html).toContain("window.parent.postMessage({ type: 'cms:plugin-ready' }, '*')")
    expect(html).toContain('setInterval(announce, 250)')
    expect(html).not.toMatch(/__CMS_REACT_HOST__|document\.cookie/)
    expect(html).toContain(`"assetBase":"${ORIGIN}/api/runtime/plugins/demo-plugin/dist/"`)
  })

  it('only accepts this plugin dist folder as the asset base', () => {
    expect(sanitizePluginSandboxAssetBaseUrl('/_plugins/demo-plugin/dist', ORIGIN, 'demo-plugin')).toBe(`${ORIGIN}/_plugins/demo-plugin/dist/`)
    for (const bad of ['https://evil.example/x/', '/_plugins/other/dist/', '/_plugins/demo-plugin/dist/?x=1', '/api/users/']) {
      expect(sanitizePluginSandboxAssetBaseUrl(bad, ORIGIN, 'demo-plugin')).toBe(`${ORIGIN}/api/runtime/plugins/demo-plugin/dist/`)
    }
  })
})

describe('GET /api/runtime/sandbox-host/[pluginId]', () => {
  it('serves the frame with frame-ancestors on the header only', async () => {
    const res = await GET(new Request(`${ORIGIN}/api/runtime/sandbox-host/demo-plugin`), { params: Promise.resolve({ pluginId: 'demo-plugin' }) })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(res.headers.get('content-security-policy')).toMatch(/; frame-ancestors 'self'$/)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('set-cookie')).toBeNull()
    const html = await res.text()
    const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? ''
    expect(metaCsp).not.toContain('frame-ancestors')
    const nonce = /nonce-([A-Za-z0-9_-]+)/.exec(res.headers.get('content-security-policy') ?? '')?.[1]
    expect(html).toContain(`nonce="${nonce}"`)
  })

  it('returns 404 for invalid plugin ids', async () => {
    const res = await GET(new Request(`${ORIGIN}/api/runtime/sandbox-host/x`), { params: Promise.resolve({ pluginId: '../etc' }) })
    expect(res.status).toBe(404)
  })
})

describe('PluginSandboxFrame source', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/components/admin-shell/PluginSandboxFrame.tsx'), 'utf8')
  it('uses scripts-only sandboxing and no frontend or Payload imports', () => {
    expect(src).toContain("const SANDBOX = 'allow-scripts'")
    expect(src).not.toMatch(/sandbox=["'][^"']*allow-same-origin/)
    expect(src).not.toMatch(/from ['"](@payloadcms\/|@\/app\/\(frontend\)|@\/themes\/)/)
    expect(src).toContain('observer.disconnect()')
    expect(src).toContain('bridge.destroy()')
  })
})
