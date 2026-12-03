/**
 * Newsroom chrome E2E (Task 2D.3.3, Requirement 7.6).
 *
 * Authored only. Run at the checkpoint with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/theme_chrome.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own server on a port in 3196..3200 (never 3000).
 */
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms')
const PAYLOAD_SECRET = 'e2e-chrome-secret-0123456789abcdef0123'
const PORT_MIN = 3196
const PORT_MAX = 3200
const READY_TIMEOUT_MS = 120_000
const LAYOUTS = ['inline', 'stacked', 'centered'] as const
const VIEWPORTS = [
  { name: 'mobile', width: 375, height: 812 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1280, height: 900 },
] as const
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

let child: ChildProcess | null = null
let dataDir = ''
let baseURL = ''
const log: string[] = []

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

async function pickPort(): Promise<number> {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) if (await isFree(p)) return p
  throw new Error(`No free port in ${PORT_MIN}..${PORT_MAX}`)
}

type SeedPayload = {
  create(args: Record<string, unknown>): Promise<{ id: number | string }>
  updateGlobal(args: Record<string, unknown>): Promise<unknown>
  db: { destroy?: () => Promise<void> }
}

/** Seeds a 3-level menu, the header global and a published post, then writes `.installed` atomically. */
async function seed(): Promise<void> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV', 'CMS_MODE'] as const
  const env = process.env as Record<string, string | undefined>
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]))
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET })
  try {
    const { runMigrations } = await import('../src/db/migrations')
    await runMigrations({ driver: 'sqlite' })
    env.NODE_ENV = 'production'
    const { getPayload } = await import('payload')
    const { default: config } = await import('../src/payload.config')
    const payload = (await getPayload({ config })) as unknown as SeedPayload
    try {
      // Stored shape: level 2 lives under `children`, level 3 under `subItems` (features/menus/collection.ts).
      const external = (label: string, url: string, kids?: unknown[], key: 'children' | 'subItems' = 'children') => ({
        label,
        type: 'external',
        url,
        ...(kids ? { [key]: kids } : {}),
      })
      const menu = await payload.create({
        collection: 'navigation-menus',
        data: {
          title: 'Primary',
          slug: 'primary',
          items: [
            external('World', 'https://example.com/world', [
              external('Europe', 'https://example.com/europe', [external('Nordics', 'https://example.com/nordics')], 'subItems'),
            ]),
            external('Culture', 'https://example.com/culture'),
          ],
        },
        overrideAccess: true,
      })
      await payload.updateGlobal({ slug: 'header', data: { menu: menu.id, siteTitle: 'Chrome Gazette' }, overrideAccess: true })
      await payload.create({
        collection: 'users',
        data: { email: 'chrome-admin@example.com', password: 'Chrome-Admin-Pass-1!', name: 'Chrome Admin', roles: ['superadmin'] },
        overrideAccess: true,
      })
      await payload.create({
        collection: 'posts',
        data: { title: 'Chrome story', slug: 'chrome-story', excerpt: 'A story for the chrome tests.', _status: 'published' },
        overrideAccess: true,
      })
    } finally {
      await payload.db.destroy?.()
    }
    const lockfile = (await import('../src/lib/setup/lockfile')) as {
      writeInstalledLockfileAtomic: (metadata: Record<string, unknown>) => Promise<unknown>
    }
    await lockfile.writeInstalledLockfileAtomic({ installedAt: new Date().toISOString(), version: 1, archetype: 'editorial-newsroom', siteName: 'Sartham' })
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key]
      else env[key] = saved[key]
    }
  }
}

async function waitReady(): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`Server exited early:\n${log.join('').slice(-2000)}`)
    try {
      const res = await fetch(`${baseURL}/api/health`, { redirect: 'manual' })
      if (res.status < 500) return
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`Server not ready:\n${log.join('').slice(-2000)}`)
}

async function startServer(): Promise<void> {
  await stopServer()
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  const port = await pickPort()
  baseURL = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies (NextURL normalizes it to localhost)
      CMS_MODE: 'visual',
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
      NEXT_PUBLIC_SERVER_URL: baseURL,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d) => log.push(String(d)))
  child.stderr?.on('data', (d) => log.push(String(d)))
  await waitReady()
}

async function stopServer(): Promise<void> {
  if (!child || child.exitCode !== null) return
  const c = child
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => c.kill('SIGKILL'), 5_000)
    c.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
    c.kill('SIGTERM')
  })
  child = null
}

/** Sets `theme-tokens.layoutSettings.navigationLayout` through the REST API using a seeded superadmin session. */
async function setNavigationLayout(page: Page, layout: (typeof LAYOUTS)[number]): Promise<void> {
  const login = await page.request.post(`${baseURL}/api/users/login`, {
    data: { email: 'chrome-admin@example.com', password: 'Chrome-Admin-Pass-1!' },
  })
  expect(login.ok()).toBe(true)
  // Cookie-authenticated writes must carry a same-origin Origin (proxy CSRF guard).
  const res = await page.request.post(`${baseURL}/api/globals/theme-tokens`, {
    data: { layoutSettings: { navigationLayout: layout } },
    headers: { Origin: baseURL },
  })
  expect(res.ok(), `theme-tokens update returned ${res.status()}`).toBe(true)
  await page.context().clearCookies()
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
}

test.beforeAll(async () => {
  test.setTimeout(READY_TIMEOUT_MS + 120_000)
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`)
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-chrome-e2e-')))
  await seed()
  await startServer()
})

test.afterAll(async () => {
  await stopServer()
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true })
})

for (const layout of LAYOUTS) {
  for (const viewport of VIEWPORTS) {
    test(`header layout ${layout} at ${viewport.width}px renders and has zero WCAG 2.2 AA violations`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await setNavigationLayout(page, layout)
      await page.goto(`${baseURL}/`)
      await expect(page.locator('[data-slot="newsroom-header"]')).toBeVisible()
      await expect(page.locator('main#main-content')).toBeVisible()
      await expectNoAxeViolations(page)
    })
  }
}

test('3-level keyboard menu opens, descends and closes with Escape at 1280px', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${baseURL}/`)
  const nav = page.getByRole('navigation', { name: 'Primary' })
  const top = nav.getByRole('button', { name: /World/ })
  await top.focus()
  await page.keyboard.press('Enter')
  const second = page.getByRole('menuitem', { name: /Europe/ })
  await expect(second).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('menuitem', { name: /Nordics/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menuitem', { name: /Nordics/ })).toHaveCount(0)
  await expect(top).toBeFocused()
})

test('search trigger opens the search modal and Escape closes it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${baseURL}/`)
  await page.locator('[data-slot="newsroom-search-trigger"]').first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('mobile drawer traps focus and Escape dismisses it at 375px', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(`${baseURL}/`)
  const trigger = page.getByRole('button', { name: 'Open navigation menu' })
  await trigger.click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab')
    // Base UI's focus guards hand focus back to the dialog asynchronously, so poll instead of a single read.
    await expect
      .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))))
      .toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('theme toggle writes zero cookies', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${baseURL}/`)
  expect(await context.cookies()).toHaveLength(0)
  await page.locator('[data-slot="newsroom-theme-toggle"]').first().click()
  expect(await context.cookies()).toHaveLength(0)
  expect(await page.evaluate(() => document.cookie)).toBe('')
})
