/**
 * Cache-pure public SSR runtime matrix (Task 2D.4.4, Requirements 13.6 to 13.9).
 *
 * Authored only. Run at the checkpoint with:
 * PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/cache_pure_ssr_matrix.spec.ts
 * Needs a prior `next build` (standalone). Spawns its own server on a port in 3226..3235 (never 3000).
 * Every seeded draft, paid, member and editor sentinel lives in this file only.
 */
import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms')
const PAYLOAD_SECRET = 'e2e-cache-pure-secret-0123456789abcdef'
const PORT_MIN = 3226
const PORT_MAX = 3235
const READY_TIMEOUT_MS = 120_000

const MEMBER = { email: 'member-private-sentinel@example.com', password: 'Member-Pass-123456!', name: 'MEMBER_NAME_SENTINEL' }
const EDITOR = { email: 'editor-private-sentinel@example.com', password: 'Editor-Pass-123456!', name: 'EDITOR_NAME_SENTINEL' }
const AUTHOR = { email: 'author-private-sentinel@example.com', password: 'Author-Pass-123456!', name: 'Casey Quill' }
const PUBLISHED_SLUG = 'cache-pure-published'
const DRAFT_SLUG = 'cache-pure-draft'
const PAID_SLUG = 'cache-pure-paid'
const TAG = 'cache-pure-tag'
const PUBLISHED_BODY = 'PUBLISHED_BODY_TEXT_5d21'
const DRAFT_BODY_SENTINEL = 'DRAFT_BODY_SENTINEL_91c0'
const DRAFT_TITLE_SENTINEL = 'DRAFT_TITLE_SENTINEL_44be'
const PAID_BODY_SENTINEL = 'PAID_BODY_SENTINEL_7f3a91'
const PAID_EXCERPT = 'PAID_PUBLIC_TEASER_c3d8'

const LEAK_TOKENS = [
  DRAFT_BODY_SENTINEL,
  DRAFT_TITLE_SENTINEL,
  PAID_BODY_SENTINEL,
  MEMBER.email,
  MEMBER.name,
  EDITOR.email,
  EDITOR.name,
  AUTHOR.email,
  'data-pve-',
  'data-preview-shell',
]

type Caller = 'anonymous' | 'member' | 'editor'
type Wire = 'html' | 'rsc' | 'rsc-with-param' | 'param-only'

let child: ChildProcess | null = null
let dataDir = ''
let baseURL = ''
let authorSlug = ''
const tokens: Record<Caller, string | null> = { anonymous: null, member: null, editor: null }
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

async function seed(): Promise<void> {
  const env = process.env as Record<string, string | undefined>
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET, NODE_ENV: 'production' })
  const { runMigrations } = await import('../src/db/migrations')
  await runMigrations({ driver: 'sqlite' })
  const { getPayload } = await import('payload')
  const { default: config } = await import('../src/payload.config')
  const payload = (await getPayload({ config })) as unknown as SeedPayload
  try {
    const user = (u: { email: string; password: string; name: string }, roles: string[]) =>
      payload.create({ collection: 'users', data: { ...u, roles }, overrideAccess: true })
    await user(MEMBER, ['member'])
    await user(EDITOR, ['editor'])
    const author = await user(AUTHOR, ['editor'])
    authorSlug = slugOf(AUTHOR.name, author.id)
    const post = (title: string, slug: string, extra: Record<string, unknown>) =>
      payload.create({
        collection: 'posts',
        data: {
          title,
          slug,
          excerpt: `${title} excerpt`,
          author: author.id,
          tags: [{ name: 'Cache Pure Tag', slug: TAG }],
          publishedAt: new Date().toISOString(),
          ...extra,
        },
        overrideAccess: true,
      })
    await post('Cache pure published', PUBLISHED_SLUG, { _status: 'published', content: lexical(PUBLISHED_BODY) })
    await post(DRAFT_TITLE_SENTINEL, DRAFT_SLUG, { _status: 'draft', content: lexical(DRAFT_BODY_SENTINEL) })
    await post('Cache pure paid', PAID_SLUG, {
      _status: 'published',
      isPaid: true,
      excerpt: PAID_EXCERPT,
      content: lexical(PAID_BODY_SENTINEL),
    })
  } finally {
    await payload.db.destroy?.()
  }
  const lockfile = (await import('../src/lib/setup/lockfile')) as {
    writeInstalledLockfileAtomic: (metadata: Record<string, unknown>) => Promise<unknown>
  }
  await lockfile.writeInstalledLockfileAtomic({ installedAt: new Date().toISOString(), version: 1, archetype: 'editorial-newsroom', siteName: 'Sartham' })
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

async function login(u: { email: string; password: string }): Promise<string> {
  const res = await fetch(`${baseURL}/api/users/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: u.email, password: u.password }),
  })
  expect(res.status, `login ${u.email}`).toBe(200)
  const body = (await res.json()) as { token?: string }
  if (!body.token) throw new Error(`No token for ${u.email}`)
  return body.token
}

type Snapshot = { status: number; headers: Headers; body: string }

async function get(route: string, caller: Caller, wire: Wire): Promise<Snapshot> {
  const headers: Record<string, string> = {}
  const token = tokens[caller]
  if (token) headers.Cookie = `payload-token=${token}`
  let url = `${baseURL}${route}`
  if (wire === 'rsc' || wire === 'rsc-with-param') headers.RSC = '1'
  if (wire === 'rsc-with-param' || wire === 'param-only') url += `${route.includes('?') ? '&' : '?'}_rsc=abc12`
  let res = await fetch(url, { headers, redirect: 'manual' })
  // Next 16 answers an RSC request whose `_rsc` cache-busting value does not match its router headers with a
  // cookie-free 307 to the canonical `_rsc` URL. Follow that one hop so the matrix checks the real payload.
  if (headers.RSC && res.status === 307 && res.headers.get('set-cookie') === null) {
    const next = new URL(res.headers.get('location') ?? '', url)
    if (next.origin === new URL(url).origin && next.searchParams.has('_rsc')) {
      await res.body?.cancel()
      res = await fetch(next, { headers, redirect: 'manual' })
    }
  }
  return { status: res.status, headers: res.headers, body: await res.text() }
}

/** Normalizes only CRLF and the per-render 22-character Viewport/Metadata boundary Flight keys. */
function canonicalShell(body: string): string {
  let out = body
    .replace(/\r\n/g, '\n')
    .replace(/((?:ViewportBoundary|MetadataBoundary).{0,200}?)(\\?")[A-Za-z0-9_-]{22}\2/gs, '$1$2<boundary-key>$2')
  // Next 16.4 references the boundaries by client id, so the name above is absent. Its per-render key is one
  // random 21-character base with a `v` (viewport) and an `m` (metadata) suffix; normalize bases seen with both.
  const bases = new Set([...out.matchAll(/"([A-Za-z0-9_-]{21})v"/g)].map((m) => m[1]))
  for (const base of bases) {
    if (out.includes(`"${base}m"`)) out = out.split(`"${base}v"`).join('"<boundary-key>v"').split(`"${base}m"`).join('"<boundary-key>m"')
  }
  return out
}

const computeCanonicalShellHash = (body: string) => createHash('sha256').update(canonicalShell(body)).digest('hex')

function expectNoSetCookie(snap: Snapshot, label: string): void {
  expect(snap.headers.get('set-cookie'), `${label} set-cookie`).toBeNull()
}

const WIRES: Wire[] = ['html', 'rsc', 'rsc-with-param', 'param-only']
const CALLERS: Caller[] = ['anonymous', 'member', 'editor']

test.beforeAll(async () => {
  test.setTimeout(READY_TIMEOUT_MS + 180_000)
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`)
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-cache-pure-e2e-')))
  await seed()
  await startServer()
  tokens.member = await login(MEMBER)
  tokens.editor = await login(EDITOR)
})

test.afterAll(async () => {
  await stopServer()
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true })
})

test('server port is inside 3226..3235', () => {
  const port = Number(new URL(baseURL).port)
  expect(port).toBeGreaterThanOrEqual(PORT_MIN)
  expect(port).toBeLessThanOrEqual(PORT_MAX)
  expect(port).not.toBe(3000)
})

test('Matrix A: anonymous public routes are 200 with no Set-Cookie, private/no-store or Vary: Cookie', async () => {
  const routes = ['/', '/blog', `/blog/${PUBLISHED_SLUG}`, `/blog/tag/${TAG}`, `/blog/author/${authorSlug}`]
  for (const route of routes) {
    const snap = await get(route, 'anonymous', 'html')
    expect(snap.status, route).toBe(200)
    expectNoSetCookie(snap, route)
    expect(snap.headers.get('cache-control') ?? '', `${route} cache-control`).not.toMatch(/private|no-store/i)
    expect(snap.headers.get('vary') ?? '', `${route} vary`).not.toMatch(/cookie/i)
  }
})

test('Matrix B: caller x wire-format isolation on every public route', async () => {
  const routes = [
    '/',
    '/blog',
    `/blog/${PUBLISHED_SLUG}`,
    `/blog/${DRAFT_SLUG}`,
    `/blog/${PAID_SLUG}`,
    `/blog/tag/${TAG}`,
    `/blog/author/${authorSlug}`,
  ]
  for (const route of routes) {
    for (const caller of CALLERS) {
      for (const wire of WIRES) {
        const label = `${caller} ${wire} ${route}`
        const snap = await get(route, caller, wire)
        expectNoSetCookie(snap, label)
        for (const token of LEAK_TOKENS) expect(snap.body, `${label} leaks ${token}`).not.toContain(token)

        if (route === `/blog/${DRAFT_SLUG}`) {
          const isNotFound = snap.status === 404 || snap.body.includes('NEXT_HTTP_ERROR_FALLBACK;404')
          expect(isNotFound, `${label} should be 404`).toBe(true)
        } else {
          expect(snap.status, label).toBe(200)
        }

        if (route === `/blog/${PAID_SLUG}` && (wire === 'html' || wire === 'param-only')) {
          expect(snap.body, `${label} teaser`).toContain(PAID_EXCERPT)
          expect(snap.body, `${label} barrier`).toContain('Subscriber Exclusive')
        }
        if (route === `/blog/${PUBLISHED_SLUG}` && wire === 'html') {
          expect(snap.body, `${label} body`).toContain(PUBLISHED_BODY)
        }
      }
    }
  }
})

test('Matrix C: an anonymous request after an authenticated one returns the same canonical shell hash', async () => {
  const routes = ['/', '/blog', `/blog/${PUBLISHED_SLUG}`, `/blog/${PAID_SLUG}`, `/blog/tag/${TAG}`, `/blog/author/${authorSlug}`]
  for (const route of routes) {
    for (const wire of ['html', 'rsc'] as Wire[]) {
      const baseline = await get(route, 'anonymous', wire)
      expectNoSetCookie(baseline, `baseline ${wire} ${route}`)
      const baselineHash = computeCanonicalShellHash(baseline.body)
      for (const caller of ['member', 'editor'] as Caller[]) {
        const authed = await get(route, caller, wire)
        expectNoSetCookie(authed, `${caller} ${wire} ${route}`)
        const after = await get(route, 'anonymous', wire)
        expectNoSetCookie(after, `anonymous-after-${caller} ${wire} ${route}`)
        expect(after.status, `${caller} ${wire} ${route} status`).toBe(baseline.status)
        expect(computeCanonicalShellHash(after.body), `anonymous after ${caller} ${wire} ${route}`).toBe(baselineHash)
      }
    }
  }
})
