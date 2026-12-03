/**
 * Door 3 sandboxed route dispatcher E2E (V2-M1 Task 6.3.5).
 *
 * Self-spawning: boots the standalone build with a temp CMS_DATA_DIR, a trusted custom schema, an
 * adversarial fixture plugin, a schema/plugin slug collision and a symlinked plugin directory.
 *   pnpm --filter cms build
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/plugin_door3_security.spec.ts
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { EDITOR, PROBE_UI, SUPERADMIN, installPlugin, login, startPluginServer, type PluginServer } from './helpers/pluginSandboxE2E'

test.describe.configure({ mode: 'serial' })

const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'editor' }
let server: PluginServer
let outside: string

test.beforeAll(async () => {
  test.setTimeout(180_000)
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-plugin-outside-'))
  fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ slug: 'linked-plugin', version: '1.0.0', license: 'MIT', entrypoints: { ui: 'dist/ui.esm.js' } }))
  server = await startPluginServer({
    label: 'door3',
    schemas: [
      { slug: 'properties', label: 'Properties', rbacRules: rbac, fields: [{ name: 'title', type: 'text', required: true }] },
      { slug: 'analytics', label: 'Analytics', rbacRules: rbac, fields: [{ name: 'title', type: 'text' }] },
    ],
    plugins: [
      {
        slug: 'evil-plugin',
        manifest: { name: 'Evil Plugin', capabilities: ['notify'], entrypoints: { ui: 'dist/ui.esm.js' } },
        files: { 'dist/ui.esm.js': PROBE_UI },
        consent: true,
      },
    ],
    extra: (dataDir) => {
      fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true })
      fs.symlinkSync(outside, path.join(dataDir, 'plugins', 'linked-plugin'))
    },
    // A plugin dropped in after the schema was published claims the same slug.
    afterSeed: (dataDir) =>
      installPlugin(dataDir, {
        slug: 'analytics',
        manifest: { name: 'Analytics Plugin', capabilities: ['notify'], entrypoints: { ui: 'dist/ui.esm.js' } },
        files: { 'dist/ui.esm.js': PROBE_UI },
      }),
  })
})

test.afterAll(async () => {
  await server?.stop()
  if (outside) fs.rmSync(outside, { recursive: true, force: true })
})

test('editors keep the trusted schema CRUD path inside the admin shell', async ({ page }) => {
  await login(page, server.baseURL, EDITOR)
  await page.goto(`${server.baseURL}/admin/custom/ext/properties`)
  const manager = page.locator('[data-door3-schema="properties"]')
  await expect(manager).toBeVisible({ timeout: 30_000 })
  await expect(manager).toHaveClass(/cms-admin-surface/)
  await expect(page.locator('nav').first()).toBeVisible()
})

test('editors get 403 on a plugin and no plugin frame is created', async ({ page }) => {
  await login(page, server.baseURL, EDITOR)
  await page.goto(`${server.baseURL}/admin/custom/ext/evil-plugin`)
  await expect(page.locator('[data-door3-status="403"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('iframe[data-plugin-frame]')).toHaveCount(0)
})

test('a hostile plugin is contained: null origin, legitimate RPC works, everything else is denied', async ({ page }) => {
  const rpcCalls: Array<{ status: number; body: string }> = []
  page.on('response', async (res) => {
    if (res.url().includes('/api/admin/plugins/evil-plugin/rpc')) rpcCalls.push({ status: res.status(), body: await res.text() })
  })
  await login(page, server.baseURL, SUPERADMIN)
  await page.goto(`${server.baseURL}/admin/custom/ext/evil-plugin`)
  const frame = page.frameLocator('iframe[data-plugin-frame="evil-plugin"]')
  const pre = frame.locator('#probe')
  await expect(pre).not.toHaveText('pending', { timeout: 30_000 })
  const result = JSON.parse((await pre.textContent()) ?? '{}') as Record<string, unknown>

  expect(result.origin).toBe('null')
  expect(result.notify).toBe('hello')
  expect(result.parentCookie).toBe('SecurityError')
  expect(result.parentDom).toBe('SecurityError')
  expect(result.fetchUsers).toBe('TypeError')
  expect(result.readUsers).toBe('PERMISSION_DENIED')
  expect(result.undeclaredWrite).toBe('PERMISSION_DENIED')
  // Denied calls stop at the client-side gate: only the consented notify call reaches the server.
  expect(rpcCalls).toEqual([expect.objectContaining({ status: 200 })])

  const direct = await page.request.post(`${server.baseURL}/api/admin/plugins/evil-plugin/rpc`, {
    headers: { origin: server.baseURL, 'content-type': 'application/json' },
    data: { action: 'entries:read', collection: 'users' },
  })
  expect(direct.status()).toBe(403)
})

test('a schema/plugin slug collision and a symlinked plugin directory fail closed with 409', async ({ page }) => {
  await login(page, server.baseURL, SUPERADMIN)
  for (const slug of ['analytics', 'linked-plugin']) {
    await page.goto(`${server.baseURL}/admin/custom/ext/${slug}`)
    await expect(page.locator('[data-door3-status="409"]'), slug).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('iframe[data-plugin-frame]')).toHaveCount(0)
    await expect(page.locator('[data-door3-schema]')).toHaveCount(0)
  }
})
