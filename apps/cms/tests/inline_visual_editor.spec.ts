/**
 * Inline visual editor E2E (Task 2D.4.3, Requirements 12.3-12.6).
 *
 * Authored only. Run at the checkpoint with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/inline_visual_editor.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own server on a port in 3206..3210 (never 3000).
 */
import { expect, test, type APIRequestContext } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms')
const PAYLOAD_SECRET = 'e2e-inline-secret-0123456789abcdef0123'
const PORT_MIN = 3206
const PORT_MAX = 3210
const READY_TIMEOUT_MS = 120_000
const EDITOR_EMAIL = 'inline-editor@example.com'
const PASSWORD = 'Inline-Editor-Pass-1!'
const SLUG = 'inline-story'
const ORIGINAL_TITLE = 'Inline original headline'
const EDITED_TITLE = 'Inline edited headline'

let child: ChildProcess | null = null
let dataDir = ''
let baseURL = ''
let postId: number | string = ''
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

/** Seeds an editor, header/footer globals and a published post, then writes `.installed` atomically. */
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
      await payload.updateGlobal({ slug: 'header', data: { siteTitle: 'Inline Gazette' }, overrideAccess: true })
      await payload.updateGlobal({
        slug: 'footer',
        data: { copyright: '© Inline Gazette. All rights reserved.' },
        overrideAccess: true,
      })
      await payload.create({
        collection: 'users',
        data: { email: EDITOR_EMAIL, password: PASSWORD, name: 'Inline Editor', roles: ['editor'] },
        overrideAccess: true,
      })
      const post = await payload.create({
        collection: 'posts',
        data: { title: ORIGINAL_TITLE, slug: SLUG, excerpt: 'An inline editing story.', _status: 'published' },
        overrideAccess: true,
      })
      postId = post.id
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

test.beforeAll(async () => {
  test.setTimeout(READY_TIMEOUT_MS + 120_000)
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`)
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-inline-e2e-')))
  await seed()
  await startServer()
})

test.afterAll(async () => {
  await stopServer()
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true })
})

async function login(request: APIRequestContext): Promise<void> {
  const res = await request.post(`${baseURL}/api/users/login`, {
    data: { email: EDITOR_EMAIL, password: PASSWORD },
    headers: { Origin: baseURL },
  })
  expect(res.ok()).toBeTruthy()
}

async function enableDraft(request: APIRequestContext): Promise<void> {
  const res = await request.post(`${baseURL}/api/draft`, {
    data: { action: 'enable' },
    headers: { Origin: baseURL },
  })
  expect(res.ok()).toBeTruthy()
}

test('editor in draft preview sees data-pve regions on PostHero, Header and Footer', async ({ page }) => {
  await login(page.request)
  await enableDraft(page.request)
  await page.goto(`${baseURL}/blog/${SLUG}`)
  await expect(page.locator('[data-slot="post-hero"] [data-pve-field="title"]')).toBeVisible()
  await expect(page.locator('[data-slot="newsroom-header"] [data-pve-scope]').first()).toBeAttached()
  await expect(page.locator('[data-slot="newsroom-footer"] [data-pve-field="copyright"]')).toBeAttached()
})

test('editor edits the PostHero title inline and the change persists', async ({ page }) => {
  test.setTimeout(120_000)
  await login(page.request)
  // Inline editing needs draft mode (explicit editor opt-in) and the admin visual-editor iframe handshake:
  // the site SDK is inert in a top-level window.
  await enableDraft(page.request)
  await page.goto(`${baseURL}/admin/visual-editor/posts/${postId}`)
  const frame = page.frameLocator('iframe')
  const title = frame.locator('[data-slot="post-hero"] [data-pve-field="title"]')
  await expect(title).toBeVisible({ timeout: 30_000 })
  // Double-click selects the region; the admin opens a field popover bound to the document form.
  // Retry until the admin handshake has registered the regions (earlier clicks are ignored).
  const field = page.locator('.pve-popover').locator('input, textarea').first()
  await expect(async () => {
    await title.hover()
    await title.dblclick()
    await expect(field).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await field.fill(EDITED_TITLE)
  const saveDraft = page.getByRole('button', { name: 'Save Draft' })
  await expect(saveDraft).toBeEnabled({ timeout: 15_000 })
  await saveDraft.click()

  await expect
    .poll(
      async () => {
        const res = await page.request.get(`${baseURL}/api/posts/${postId}?draft=true`)
        const json = (await res.json()) as { title?: string }
        return json.title
      },
      { timeout: 30_000 },
    )
    .toBe(EDITED_TITLE)

  await page.goto(`${baseURL}/blog/${SLUG}`)
  await expect(page.locator('[data-slot="post-hero"] [data-pve-field="title"]')).toHaveText(EDITED_TITLE)
})

for (const route of ['/', `/blog/${SLUG}`]) {
  test(`anonymous ${route} has zero data-pve attributes, editor chunks, cookies and private/no-store`, async ({
    page,
    request,
  }) => {
    const raw = await request.get(`${baseURL}${route}`, { maxRedirects: 0 })
    expect(raw.status()).toBeLessThan(400)
    const html = await raw.text()
    expect(html).not.toContain('data-pve-')
    expect(html).not.toContain('@payload-inline-visual-editor')
    expect(raw.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie')).toHaveLength(0)
    const cc = (raw.headers()['cache-control'] ?? '').toLowerCase()
    expect(cc).not.toContain('private')
    expect(cc).not.toContain('no-store')

    const scriptUrls: string[] = []
    const setCookies: string[] = []
    page.on('response', (res) => {
      if (res.request().resourceType() === 'script') scriptUrls.push(res.url())
      if (res.headers()['set-cookie']) setCookies.push(res.url())
    })
    await page.goto(`${baseURL}${route}`, { waitUntil: 'networkidle' })
    expect(await page.locator('[data-pve-scope], [data-pve-field]').count()).toBe(0)
    expect(await page.evaluate(() => document.documentElement.outerHTML.includes('data-pve-'))).toBe(false)
    expect(scriptUrls.filter((u) => /payload-inline-visual-editor|inline-visual-editor/i.test(u))).toEqual([])
    expect(setCookies).toEqual([])
  })
}
