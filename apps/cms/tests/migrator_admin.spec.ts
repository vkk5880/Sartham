/**
 * WP Importer console E2E (V2-M3 Task 6.4.7).
 *
 * Self-spawning: boots the standalone build against a temp CMS_DATA_DIR with a seeded superadmin and
 * editor (the seed runs in a separate process, see helpers/pluginSandboxE2E.ts). A member is created
 * through the REST API as the superadmin.
 *   pnpm --filter cms build
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/migrator_admin.spec.ts --workers=1
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test'
import { EDITOR, SUPERADMIN, login, startPluginServer, type PluginServer } from './helpers/pluginSandboxE2E'

test.describe.configure({ mode: 'serial' })

const MEMBER = { email: 'migrator-e2e-member@example.test', password: 'MigratorE2e-Passw0rd!' }
const SKINS = ['default', 'midnight', 'paper', 'contrast'] as const
const REDIRECTING = [301, 302, 303, 307, 308]
const DENIED = [401, 403]
const POST_SLUG = 'e2e-imported-post'
const LEGACY_PATH = `/2020/01/${POST_SLUG}/`

const WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
  <title>Legacy Blog</title>
  <link>https://legacy.example.test</link>
  <description>Fixture</description>
  <wp:wxr_version>1.2</wp:wxr_version>
  <item>
    <title>E2E imported post</title>
    <link>https://legacy.example.test${LEGACY_PATH}</link>
    <pubDate>Wed, 01 Jan 2020 10:00:00 +0000</pubDate>
    <dc:creator><![CDATA[admin]]></dc:creator>
    <guid isPermaLink="false">https://legacy.example.test/?p=101</guid>
    <content:encoded><![CDATA[<p>Hello from WordPress.</p>]]></content:encoded>
    <excerpt:encoded><![CDATA[]]></excerpt:encoded>
    <wp:post_id>101</wp:post_id>
    <wp:post_date_gmt>2020-01-01 10:00:00</wp:post_date_gmt>
    <wp:post_name>${POST_SLUG}</wp:post_name>
    <wp:status>publish</wp:status>
    <wp:post_type>post</wp:post_type>
  </item>
</channel>
</rss>
`

let server: PluginServer
let tmpDir: string
let wxrPath: string

/**
 * Playwright's APIRequestContext (and `page.request`) sends no Origin header, and src/proxy.ts rejects every
 * cookie-authenticated POST/PATCH/PUT/DELETE without a trusted Origin. Contexts therefore carry the server's
 * own origin by default. Pass `{ origin: false }` for the calls that must prove a missing Origin is refused.
 */
async function apiContext(account?: { email: string; password: string }, options: { origin?: boolean } = {}): Promise<APIRequestContext> {
  const ctx = await playwrightRequest.newContext({
    baseURL: server.baseURL,
    ...(options.origin === false ? {} : { extraHTTPHeaders: { origin: server.baseURL } }),
  })
  if (account) {
    const res = await ctx.post('/api/users/login', { data: account })
    expect(res.status(), `login ${account.email}`).toBe(200)
  }
  return ctx
}

test.beforeAll(async () => {
  test.setTimeout(240_000)
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-migrator-e2e-'))
  wxrPath = path.join(tmpDir, 'export.xml')
  fs.writeFileSync(wxrPath, WXR)
  server = await startPluginServer({ label: 'migrator', plugins: [] })
  const admin = await apiContext(SUPERADMIN)
  const created = await admin.post('/api/users', { data: { ...MEMBER, roles: ['member'] } })
  expect(created.status(), await created.text()).toBe(201)
  await admin.dispose()
})

test.afterAll(async () => {
  await server?.stop()
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function expectNoConsole(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="migrator-console"]')).toHaveCount(0)
  await expect(page.locator('[data-testid="migrator-dropzone"]')).toHaveCount(0)
}

test.describe('RBAC', () => {
  test('anonymous visitors never see the console and the API answers 401/403', async () => {
    const ctx = await apiContext()
    const view = await ctx.get('/admin/custom/migrator', { maxRedirects: 0 })
    const body = await view.text()
    expect([...REDIRECTING, ...DENIED, 200]).toContain(view.status())
    expect(body).not.toContain('migrator-console')
    expect(body).not.toContain('migrator-dropzone')
    if (REDIRECTING.includes(view.status())) expect(view.headers()['location'] ?? '').toMatch(/\/admin\/login/)

    const origin = server.baseURL
    const upload = await ctx.post('/api/migrator/upload', {
      headers: { origin, 'x-migrator-filename': 'a.xml', 'content-type': 'application/xml' },
      data: '<rss/>',
    })
    expect(DENIED).toContain(upload.status())
    const jobs = await ctx.get('/api/migrator/jobs')
    expect(DENIED).toContain(jobs.status())
    const startJob = await ctx.post('/api/migrator/jobs', { headers: { origin }, data: { action: 'start', config: { sourceType: 'rest', siteUrl: 'https://example.com' } } })
    expect(DENIED).toContain(startJob.status())
    const events = await ctx.get('/api/migrator/jobs/1/events')
    expect(DENIED).toContain(events.status())
    await ctx.dispose()
  })

  for (const [label, account] of [
    ['member', MEMBER],
    ['editor', EDITOR],
  ] as const) {
    test(`${label} is denied the page and every migrator route`, async () => {
      const ctx = await apiContext(account)
      const origin = server.baseURL
      const view = await ctx.get('/admin/custom/migrator', { maxRedirects: 0 })
      const body = await view.text()
      expect([...REDIRECTING, ...DENIED, 200]).toContain(view.status())
      expect(body).not.toContain('migrator-console')
      expect(body).not.toContain('migrator-dropzone')

      const upload = await ctx.post('/api/migrator/upload', {
        headers: { origin, 'x-migrator-filename': 'a.xml', 'content-type': 'application/xml' },
        data: '<rss/>',
      })
      expect(DENIED).toContain(upload.status())
      expect(DENIED).toContain((await ctx.get('/api/migrator/jobs')).status())
      expect(DENIED).toContain((await ctx.delete('/api/migrator/jobs?id=1', { headers: { origin } })).status())
      expect(DENIED).toContain((await ctx.get('/api/migrator/jobs/1/events')).status())
      await ctx.dispose()
    })
  }

  test('cookie-authenticated mutations without a trusted Origin are refused', async () => {
    const withoutOrigin = await apiContext(SUPERADMIN, { origin: false })
    const missing = await withoutOrigin.post('/api/migrator/jobs', {
      data: { action: 'start', config: { sourceType: 'rest', siteUrl: 'https://example.com' } },
    })
    expect(missing.status(), 'no Origin').toBe(403)
    const foreign = await withoutOrigin.post('/api/migrator/jobs', {
      headers: { origin: 'https://evil.example' },
      data: { action: 'start', config: { sourceType: 'rest', siteUrl: 'https://example.com' } },
    })
    expect(foreign.status(), 'foreign Origin').toBe(403)
    const deleted = await withoutOrigin.delete('/api/migrator/jobs?id=1')
    expect(deleted.status(), 'DELETE without Origin').toBe(403)
    await withoutOrigin.dispose()
  })

  test('an editor in the browser gets the forbidden view, not the console', async ({ page }) => {
    await login(page, server.baseURL, EDITOR)
    await page.goto(`${server.baseURL}/admin/custom/migrator`)
    await expect(page.locator('[data-admin-forbidden="403"]')).toBeVisible({ timeout: 30_000 })
    await expectNoConsole(page)
  })

  test('an anonymous browser is redirected to the login page', async ({ page }) => {
    await page.goto(`${server.baseURL}/admin/custom/migrator`)
    await expect(page).toHaveURL(/\/admin\/login/, { timeout: 30_000 })
    await expectNoConsole(page)
  })
})

test.describe('superadmin console', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('renders the Dropzone inside .cms-admin-surface with the sidebar intact for every skin and dark mode', async ({ page }) => {
    test.setTimeout(180_000)
    await login(page, server.baseURL, SUPERADMIN)
    const me = await page.request.get(`${server.baseURL}/api/users/me`)
    expect(me.status()).toBe(200)
    const userId = ((await me.json()) as { user: { id: number | string } }).user.id

    for (const skin of SKINS) {
      const patch = await page.request.patch(`${server.baseURL}/api/users/${userId}`, {
        headers: { origin: server.baseURL },
        data: { adminSkin: skin },
      })
      expect(patch.status(), `PATCH adminSkin ${skin}`).toBe(200)
      await page.goto(`${server.baseURL}/admin/custom/migrator`)
      await expect(page.locator('html')).toHaveAttribute('data-admin-skin', skin)

      const surface = page.locator('.cms-admin-surface [data-testid="migrator-console"]')
      await expect(surface).toBeVisible({ timeout: 60_000 })
      await expect(page.locator('.cms-admin-surface [data-testid="migrator-dropzone"] input[type="file"]')).toBeAttached()
      await expect(page.locator('[data-admin-sidebar]')).toBeVisible()
      await expect(page.locator('[data-admin-sidebar] a[href="/admin/custom/migrator"]').first()).toBeAttached()
      await expect(page.locator('[data-testid="migrator-tab-wxr"]')).toBeVisible()
      await expect(page.locator('[data-testid="migrator-tab-rest"]')).toBeVisible()

      const token = (theme: 'light' | 'dark') =>
        page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t)
          const el = document.querySelector('.cms-admin-surface')
          return el ? getComputedStyle(el).getPropertyValue('--admin-background').trim() : ''
        }, theme)
      const light = await token('light')
      const dark = await token('dark')
      expect(light, `${skin} light --admin-background`).not.toBe('')
      expect(dark, `${skin} dark --admin-background`).not.toBe('')
      expect(dark, `${skin} dark differs from light`).not.toBe(light)
      await expect(page.locator('.cms-admin-surface [data-testid="migrator-console"]')).toBeVisible()
      await expect(page.locator('[data-admin-sidebar]')).toBeVisible()
    }
  })

  test('shows the REST tab form and rejects a bad URL without sending a request', async ({ page }) => {
    await login(page, server.baseURL, SUPERADMIN)
    await page.goto(`${server.baseURL}/admin/custom/migrator`)
    await page.locator('[data-testid="migrator-tab-rest"]').click()
    await page.locator('[data-testid="migrator-site-url"]').fill('ftp://example.com')
    let posted = false
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/migrator/jobs')) posted = true
    })
    await page.locator('[data-testid="migrator-start-rest"]').click()
    await expect(page.locator('[data-testid="migrator-form-error"]')).toBeVisible()
    expect(posted).toBe(false)
  })

  test('uploads a WXR file, streams progress, imports the post and creates a 301 redirect', async ({ page }) => {
    test.setTimeout(240_000)
    await login(page, server.baseURL, SUPERADMIN)
    await page.goto(`${server.baseURL}/admin/custom/migrator`)
    await expect(page.locator('.cms-admin-surface [data-testid="migrator-console"]')).toBeVisible({ timeout: 60_000 })

    const start = page.locator('[data-testid="migrator-start-wxr"]')
    await expect(start).toBeDisabled()

    const uploadResponse = page.waitForResponse((r) => r.url().endsWith('/api/migrator/upload') && r.request().method() === 'POST', { timeout: 60_000 })
    await page.locator('.cms-admin-surface [data-testid="migrator-file-input"]').setInputFiles(wxrPath)
    const upload = await uploadResponse
    expect(upload.status()).toBe(201)
    const uploaded = (await upload.json()) as { ok: boolean; stagingPath: string; filename: string; bytes: number }
    expect(uploaded.ok).toBe(true)
    expect(uploaded.bytes).toBe(Buffer.byteLength(WXR))

    await expect(page.locator('[data-testid="migrator-upload-summary"]')).toContainText('export.xml', { timeout: 30_000 })
    await expect(start).toBeEnabled()

    const jobResponse = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/migrator/jobs' && r.request().method() === 'POST', { timeout: 60_000 })
    await start.click()
    const job = await jobResponse
    expect(job.status()).toBe(202)
    expect(job.headers()['cache-control']).toContain('private, no-store')
    const started = (await job.json()) as { ok: boolean; jobId: string | number }
    const jobId = String(started.jobId)
    expect(jobId).not.toBe('')
    expect(JSON.parse(job.request().postData() ?? '{}')).toMatchObject({
      action: 'start',
      executeNow: true,
      config: { sourceType: 'wxr', stagingFilePath: uploaded.stagingPath, downloadMedia: true, createRedirects: true },
    })

    // The live panel reaches a terminal state and reports one imported item.
    await expect(page.locator('[data-testid="migrator-progress"]')).toHaveAttribute('data-job-id', jobId)
    // The dropzone also exposes a `migrator-status` live region, so scope the badge to the progress panel.
    const panel = page.locator('[data-testid="migrator-progress"]')
    await expect(panel.locator('[data-testid="migrator-status"]')).toHaveText('completed', { timeout: 120_000 })
    await expect(panel.locator('[data-testid="migrator-count-processed"]')).toHaveText('1')
    await expect(panel.locator('[data-testid="migrator-count-redirects"]')).toHaveText('1')
    await expect(panel).toHaveAttribute('aria-live', 'polite')

    // The SSE route streams progress frames across workers from the database row.
    const events = await page.request.get(`${server.baseURL}/api/migrator/jobs/${encodeURIComponent(jobId)}/events?once=1`)
    expect(events.status()).toBe(200)
    expect(events.headers()['cache-control']).toContain('private, no-store')
    expect(events.headers()['content-type']).toContain('text/event-stream')
    const text = await events.text()
    const frame = /event: progress\ndata: (\{.*\})\n\n/.exec(text)
    expect(frame, text).not.toBeNull()
    const progress = JSON.parse(frame![1]!) as Record<string, unknown>
    expect(progress).toMatchObject({ jobId, status: 'completed', processedCount: 1 })
    for (const key of ['skippedCount', 'mediaCount', 'redirectCount', 'updatedAt']) expect(progress).toHaveProperty(key)

    // The job is listed for the superadmin.
    const jobs = await page.request.get(`${server.baseURL}/api/migrator/jobs`)
    expect(jobs.status()).toBe(200)
    expect(jobs.headers()['cache-control']).toContain('private, no-store')
    const listed = ((await jobs.json()) as { jobs: Array<{ id: string | number; status: string }> }).jobs
    expect(listed.find((j) => String(j.id) === jobId)?.status).toBe('completed')
    await expect(page.locator(`[data-testid="migrator-job-${jobId}"]`)).toBeVisible({ timeout: 30_000 })

    // The imported post and its 301 redirect persist.
    const posts = await page.request.get(`${server.baseURL}/api/posts?where[slug][equals]=${POST_SLUG}&draft=true&depth=0&limit=5`)
    expect(posts.status()).toBe(200)
    const postDocs = ((await posts.json()) as { docs: Array<{ slug: string; title: string }> }).docs
    expect(postDocs).toHaveLength(1)
    expect(postDocs[0]).toMatchObject({ slug: POST_SLUG, title: 'E2E imported post' })

    const redirects = await page.request.get(`${server.baseURL}/api/redirects?depth=0&limit=100`)
    expect(redirects.status()).toBe(200)
    const redirectDocs = ((await redirects.json()) as { docs: Array<{ from: string; type?: string; to?: { url?: string } }> }).docs
    const rule = redirectDocs.find((d) => d.from.replace(/\/+$/, '') === LEGACY_PATH.replace(/\/+$/, ''))
    expect(rule, JSON.stringify(redirectDocs)).toBeDefined()
    expect(rule!.type).toBe('301')
    expect(rule!.to?.url ?? '').toContain(POST_SLUG)
  })
})

test.describe('public purity', () => {
  // Specific to the importer and its dropzone. Generic words such as "migrator" or "Dropzone" are avoided on purpose.
  const NEEDLES = ['MigratorConsole', 'MigratorDropzone', 'migrator-console', 'migrator-dropzone', '/api/migrator', 'x-migrator-filename']

  test('frontend routes emit no importer HTML or JS and no Set-Cookie header', async () => {
    const ctx = await apiContext(undefined, { origin: false })
    for (const route of ['/', '/blog']) {
      const res = await ctx.get(route, { maxRedirects: 0 })
      expect(res.status(), route).toBeLessThan(500)
      const setCookies = res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie')
      expect(setCookies, `${route} Set-Cookie`).toHaveLength(0)
      const html = await res.text()
      for (const needle of NEEDLES) expect(html, `${route} html contains ${needle}`).not.toContain(needle)

      const chunks = [...new Set([...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.js)(?:\?[^"]*)?"/g)].map((m) => m[1]!))]
      for (const src of chunks) {
        const js = await ctx.get(src)
        if (js.status() !== 200) continue
        const code = await js.text()
        for (const needle of NEEDLES) expect(code, `${route} ${src} contains ${needle}`).not.toContain(needle)
      }
    }
    await ctx.dispose()
  })
})
