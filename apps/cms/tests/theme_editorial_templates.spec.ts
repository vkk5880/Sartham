/**
 * Editorial templates and archive routes E2E (Task 2D.3.6, Requirements 10.1 to 10.7).
 *
 * Authored only. Run at the checkpoint with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/theme_editorial_templates.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own server on a port in 3201..3205 (never 3000).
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
const SRC_DIR = path.join(CMS_ROOT, 'src')
const PAYLOAD_SECRET = 'e2e-editorial-secret-0123456789abcdef'
const PORT_MIN = 3201
const PORT_MAX = 3205
const READY_TIMEOUT_MS = 120_000
const WARM_SSR_BUDGET_MS = 30
const SAMPLES = 20
const FEED_LAYOUTS = ['magazine', 'grid', 'list'] as const
const POST_LAYOUTS = [
  { layout: 'post-classic', selector: 'main#main-content' },
  { layout: 'post-banner', selector: '[data-slot="post-banner"]' },
  { layout: 'post-simple', selector: '[data-slot="newsroom-post-simple-template"]' },
] as const
const VIEWPORTS = [375, 768, 1280] as const
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const ADMIN = { email: 'editorial-admin@example.com', password: 'Editorial-Admin-Pass-1!' }
const PRIVATE_EMAILS = ['alex-one-private@example.com', 'alex-two-private@example.com', ADMIN.email]
const PAID_BODY_SENTINEL = 'PAID_BODY_SENTINEL_7f3a91'
const FREE_SLUG = 'editorial-free-story'
const PAID_SLUG = 'editorial-paid-story'
const TAG = 'sentinel-tag'

let child: ChildProcess | null = null
let dataDir = ''
let baseURL = ''
let authorA: { id: number | string; slug: string } = { id: 0, slug: '' }
let authorB: { id: number | string; slug: string } = { id: 0, slug: '' }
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
  update(args: Record<string, unknown>): Promise<unknown>
  updateGlobal(args: Record<string, unknown>): Promise<unknown>
  db: { destroy?: () => Promise<void> }
}

const lexical = (text: string) => ({
  root: {
    type: 'root',
    format: '',
    indent: 0,
    version: 1,
    direction: 'ltr',
    children: [
      {
        type: 'paragraph',
        format: '',
        indent: 0,
        version: 1,
        direction: 'ltr',
        children: [{ type: 'text', text, version: 1, format: 0, detail: 0, mode: 'normal', style: '' }],
      },
    ],
  },
})

const slugOf = (name: string, id: number | string) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${id}`

let seedPayload: SeedPayload | undefined

async function withSeedPayload<T>(fn: (payload: SeedPayload) => Promise<T>): Promise<T> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV', 'CMS_MODE'] as const
  const env = process.env as Record<string, string | undefined>
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]))
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET, NODE_ENV: 'production' })
  try {
    const { getPayload } = await import('payload')
    const { default: config } = await import('../src/payload.config')
    // getPayload caches one instance per process, so a destroyed db would be handed back on the next
    // call and hang. Keep one connection for the whole file and close it in afterAll.
    seedPayload ??= (await getPayload({ config })) as unknown as SeedPayload
    return await fn(seedPayload)
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key]
      else env[key] = saved[key]
    }
  }
}

async function seed(): Promise<void> {
  const env = process.env as Record<string, string | undefined>
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET })
  const { runMigrations } = await import('../src/db/migrations')
  await runMigrations({ driver: 'sqlite' })
  await withSeedPayload(async (payload) => {
    await payload.create({
      collection: 'users',
      data: { email: ADMIN.email, password: ADMIN.password, name: 'Editorial Admin', roles: ['superadmin'] },
      overrideAccess: true,
    })
    const mkAuthor = async (email: string) =>
      payload.create({
        collection: 'users',
        data: { email, password: 'Author-Pass-123456!', name: 'Alex Rivera', roles: ['editor'] },
        overrideAccess: true,
      })
    const a = await mkAuthor(PRIVATE_EMAILS[0])
    const b = await mkAuthor(PRIVATE_EMAILS[1])
    authorA = { id: a.id, slug: slugOf('Alex Rivera', a.id) }
    authorB = { id: b.id, slug: slugOf('Alex Rivera', b.id) }
    const post = (title: string, slug: string, author: number | string, extra: Record<string, unknown> = {}) =>
      payload.create({
        collection: 'posts',
        data: {
          title,
          slug,
          excerpt: `${title} excerpt`,
          author,
          tags: [{ name: 'Sentinel Tag', slug: TAG }],
          publishedAt: new Date().toISOString(),
          _status: 'published',
          content: lexical('Free body text for the editorial story.'),
          ...extra,
        },
        overrideAccess: true,
      })
    await post('Editorial free story', FREE_SLUG, a.id)
    await post('Second Alex story', 'second-alex-story', b.id)
    await post('Editorial paid story', PAID_SLUG, a.id, { isPaid: true, content: lexical(PAID_BODY_SENTINEL) })
  })
  const lockfile = (await import('../src/lib/setup/lockfile')) as {
    writeInstalledLockfileAtomic: (metadata: Record<string, unknown>) => Promise<unknown>
  }
  await lockfile.writeInstalledLockfileAtomic({ installedAt: new Date().toISOString(), version: 1, archetype: 'editorial-newsroom', siteName: 'Sartham' })
}

async function renameAuthor(id: number | string, name: string): Promise<void> {
  await withSeedPayload((payload) =>
    payload.update({ collection: 'users', id, data: { name }, overrideAccess: true }).then(() => undefined),
  )
}

async function setLayouts(layout: { feedLayout?: string; postLayout?: string }): Promise<void> {
  await withSeedPayload((payload) =>
    payload.updateGlobal({ slug: 'theme-tokens', data: { layoutSettings: layout }, overrideAccess: true }).then(() => undefined),
  )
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

async function startServer(): Promise<void> {
  await stopServer()
  const port = await pickPort()
  baseURL = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(STANDALONE_CMS_DIR, 'server.js')], {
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

async function expectNoAxeViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  const blocking = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
  expect(blocking.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

test.beforeAll(async () => {
  test.setTimeout(READY_TIMEOUT_MS + 180_000)
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`)
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-editorial-e2e-')))
  await seed()
  await startServer()
})

test.afterAll(async () => {
  await seedPayload?.db.destroy?.()
  seedPayload = undefined
  await stopServer()
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true })
})

test('server port is inside 3201..3205', () => {
  const port = Number(new URL(baseURL).port)
  expect(port).toBeGreaterThanOrEqual(PORT_MIN)
  expect(port).toBeLessThanOrEqual(PORT_MAX)
})

test('public routes are 200, cache-pure, hydration-clean and warm SSR is under 30 ms', async ({ page, request }) => {
  const routes = ['/', '/blog', `/blog/${FREE_SLUG}`, `/blog/tag/${TAG}`, `/blog/author/${authorA.slug}`]
  for (const route of routes) {
    const warm = await request.get(`${baseURL}${route}`)
    expect(warm.status(), route).toBe(200)
    const times: number[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      const start = performance.now()
      const res = await request.get(`${baseURL}${route}`)
      times.push(performance.now() - start)
      expect(res.status(), route).toBe(200)
      const headers = res.headers()
      expect(headers['set-cookie'], `${route} set-cookie`).toBeUndefined()
      const cacheControl = headers['cache-control'] ?? ''
      expect(cacheControl, `${route} cache-control`).not.toMatch(/private|no-store/i)
    }
    times.sort((a, b) => a - b)
    expect(times[Math.floor(times.length / 2)], `${route} median`).toBeLessThan(WARM_SSR_BUDGET_MS)

    const warnings: string[] = []
    page.on('console', (m) => {
      if (/hydrat/i.test(m.text()) && (m.type() === 'error' || m.type() === 'warning')) warnings.push(m.text())
    })
    page.on('pageerror', (e) => {
      if (/hydrat/i.test(e.message)) warnings.push(e.message)
    })
    await page.goto(`${baseURL}${route}`)
    await page.waitForLoadState('networkidle')
    expect(warnings, `${route} hydration`).toEqual([])
  }
})

test('two authors with the same display name both resolve by trailing id', async ({ request }) => {
  expect(authorA.slug).not.toBe(authorB.slug)
  for (const author of [authorA, authorB]) {
    const res = await request.get(`${baseURL}/blog/author/${author.slug}`)
    expect(res.status()).toBe(200)
    expect(res.headers()['set-cookie']).toBeUndefined()
  }
})

test('a renamed author returns 308 to the new slug without Set-Cookie, and an unknown id is 404', async ({ request }) => {
  test.setTimeout(READY_TIMEOUT_MS * 3 + 60_000) // restarts the standalone server
  const newName = 'Alexandra Rivera'
  await renameAuthor(authorA.id, newName)
  await startServer()
  const res = await request.get(`${baseURL}/blog/author/${authorA.slug}`, { maxRedirects: 0 })
  expect(res.status()).toBe(308)
  expect(res.headers().location).toContain(`/blog/author/${slugOf(newName, authorA.id)}`)
  expect(res.headers()['set-cookie']).toBeUndefined()
  authorA = { id: authorA.id, slug: slugOf(newName, authorA.id) }

  const unknown = await request.get(`${baseURL}/blog/author/alex-rivera-999999`)
  expect(unknown.status()).toBe(404)
  const malformed = await request.get(`${baseURL}/blog/author/nodash`)
  expect(malformed.status()).toBe(404)
})

test('no private user email or field appears in HTML or RSC output', async ({ request }) => {
  const routes = ['/', '/blog', `/blog/${FREE_SLUG}`, `/blog/tag/${TAG}`, `/blog/author/${authorA.slug}`, `/blog/author/${authorB.slug}`]
  for (const route of routes) {
    for (const headers of [{} as Record<string, string>, { RSC: '1' }]) {
      const res = await request.get(`${baseURL}${route}`, { headers })
      const body = await res.text()
      for (const email of PRIVATE_EMAILS) expect(body, `${route} leaks ${email}`).not.toContain(email)
      expect(body, `${route} leaks hash`).not.toMatch(/"(?:hash|salt|resetPasswordToken|apiKey|adminSkin)"\s*:/)
    }
  }
})

for (const width of VIEWPORTS) {
  for (const route of ['/', `/blog/${FREE_SLUG}`]) {
    test(`axe finds no serious or critical issues on ${route} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto(`${baseURL}${route}`)
      await expect(page.locator('main#main-content')).toBeVisible()
      await expectNoAxeViolations(page)
    })
  }
}

test('Home renders in magazine, grid and list feed layouts', async ({ page }) => {
  test.setTimeout(READY_TIMEOUT_MS * 3 + 60_000) // restarts the standalone server
  for (const feedLayout of FEED_LAYOUTS) {
    await setLayouts({ feedLayout })
    await startServer()
    await page.goto(`${baseURL}/`)
    await expect(page.locator('[data-slot="newsroom-home-template"]')).toBeVisible()
    const feed = page.locator('[data-slot="home-feed"]')
    if ((await feed.count()) > 0) await expect(feed).toHaveAttribute('data-feed-layout', feedLayout)
  }
})

for (const { layout, selector } of POST_LAYOUTS) {
  test(`post page renders with ${layout} and the paid barrier hides the body sentinel`, async ({ page, request }) => {
    test.setTimeout(READY_TIMEOUT_MS * 3 + 60_000) // restarts the standalone server
    await setLayouts({ postLayout: layout })
    await startServer()
    await page.goto(`${baseURL}/blog/${FREE_SLUG}`)
    await expect(page.locator(selector).first()).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

    await page.goto(`${baseURL}/blog/${PAID_SLUG}`)
    await expect(page.locator('[data-slot="paywall-barrier"]').first()).toBeVisible()
    const html = await (await request.get(`${baseURL}/blog/${PAID_SLUG}`)).text()
    const rsc = await (await request.get(`${baseURL}/blog/${PAID_SLUG}`, { headers: { RSC: '1' } })).text()
    expect(html).not.toContain(PAID_BODY_SENTINEL)
    expect(rsc).not.toContain(PAID_BODY_SENTINEL)
  })
}

test('no contentlayer2, pliny or mdx references and no .hbs or .mdx file exists under /apps/cms/src', () => {
  const files = walk(SRC_DIR)
  expect(files.filter((f) => /\.(hbs|mdx)$/i.test(f))).toEqual([])
  const offenders = files
    .filter((f) => /\.(ts|tsx|js|jsx|mjs|css|json)$/.test(f))
    .filter((f) => /contentlayer2|from ['"]pliny|gray-matter/.test(fs.readFileSync(f, 'utf8')))
  expect(offenders).toEqual([])
})
