/**
 * PluginSandboxFrame E2E (V2-M1 Task 6.3.4).
 *
 * Self-spawning: boots the standalone build with a temp CMS_DATA_DIR and a consented fixture plugin.
 *   pnpm --filter cms build
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/plugin_sandbox_frame.spec.ts
 */
import { expect, test, type FrameLocator, type Page } from '@playwright/test'
import { PROBE_UI, SUPERADMIN, login, startPluginServer, type PluginServer } from './helpers/pluginSandboxE2E'

test.describe.configure({ mode: 'serial' })

let server: PluginServer

test.beforeAll(async () => {
  test.setTimeout(180_000)
  server = await startPluginServer({
    label: 'frame',
    plugins: [
      {
        slug: 'demo-plugin',
        manifest: { name: 'Demo Plugin', capabilities: ['notify', 'records:read'], entrypoints: { ui: 'dist/ui.esm.js' } },
        files: { 'dist/ui.esm.js': PROBE_UI },
        consent: true,
      },
    ],
  })
})

test.afterAll(async () => {
  await server?.stop()
})

async function openPlugin(page: Page): Promise<FrameLocator> {
  await login(page, server.baseURL, SUPERADMIN)
  await page.goto(`${server.baseURL}/admin/custom/ext/demo-plugin`)
  const frameEl = page.locator('iframe[data-plugin-frame="demo-plugin"]')
  await expect(frameEl).toBeVisible({ timeout: 30_000 })
  return page.frameLocator('iframe[data-plugin-frame="demo-plugin"]')
}

async function probe(frame: FrameLocator): Promise<Record<string, unknown>> {
  const pre = frame.locator('#probe')
  await expect(pre).not.toHaveText('pending', { timeout: 30_000 })
  return JSON.parse((await pre.textContent()) ?? '{}') as Record<string, unknown>
}

test('runs the plugin with scripts-only sandboxing, a null origin and React hooks from the sandbox shim', async ({ page }) => {
  const shimRequests: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/runtime/sandbox-shim/')) shimRequests.push(r.url())
  })
  const frame = await openPlugin(page)
  const iframe = page.locator('iframe[data-plugin-frame="demo-plugin"]')
  expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts')

  const button = frame.locator('#inc')
  await expect(button).toHaveText('count 0', { timeout: 30_000 })
  await button.click()
  await expect(button).toHaveText('count 1')

  const result = await probe(frame)
  expect(result.origin).toBe('null')
  expect(shimRequests.some((u) => u.endsWith('/sandbox-shim/react'))).toBe(true)
  expect(shimRequests.some((u) => u.includes('/sandbox-shim/react/jsx-runtime'))).toBe(true)
  await expect(page.locator('[data-plugin-frame-status="connected"]')).toBeVisible()
})

test('CSP blocks external scripts and fetch, and the parent window is unreachable', async ({ page }) => {
  const frame = await openPlugin(page)
  const result = await probe(frame)
  expect(result.parentCookie).toBe('SecurityError')
  expect(result.parentHref).toBe('SecurityError')
  expect(result.parentDom).toBe('SecurityError')
  expect(result.fetchUsers).toBe('TypeError')
  expect(result.violations).toEqual(expect.arrayContaining([expect.stringContaining('evil.example')]))
  expect(result.notify).toBe('hello')
})

test('syncs --admin-* tokens and data-theme into the frame and follows live changes', async ({ page }) => {
  const frame = await openPlugin(page)
  await probe(frame)
  const html = frame.locator('html')
  await expect
    .poll(async () => html.evaluate((el) => getComputedStyle(el).getPropertyValue('--admin-background').trim()), { timeout: 15_000 })
    .not.toBe('')

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await expect(html).toHaveAttribute('data-theme', 'dark', { timeout: 10_000 })
  const darkBg = await html.evaluate((el) => getComputedStyle(el).getPropertyValue('--admin-background').trim())

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await expect(html).toHaveAttribute('data-theme', 'light', { timeout: 10_000 })
  await expect
    .poll(async () => html.evaluate((el) => getComputedStyle(el).getPropertyValue('--admin-background').trim()))
    .not.toBe(darkBg)
})
