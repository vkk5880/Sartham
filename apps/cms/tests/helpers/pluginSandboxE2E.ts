/**
 * Test-only helper for the V2-M1 Door 3 Playwright specs. Boots the standalone build on an ephemeral port
 * against a fresh, migrated `CMS_DATA_DIR` with seeded users, installed fixture plugins, optional custom
 * schemas and plugin consent. Requires `pnpm --filter cms build` to have run first.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'

export const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms')
const PAYLOAD_SECRET = 'e2e-plugin-sandbox-secret-0123456789abcdef'
const READY_TIMEOUT_MS = 120_000

export const SUPERADMIN = { email: 'plugin-e2e-superadmin@example.test', password: 'PluginE2e-Passw0rd!' }
export const EDITOR = { email: 'plugin-e2e-editor@example.test', password: 'PluginE2e-Passw0rd!' }

export interface FixturePlugin {
  slug: string
  manifest: Record<string, unknown>
  files: Record<string, string>
  /** Enable with every declared capability. */
  consent?: boolean
}

export interface FixtureSchema {
  slug: string
  label: string
  rbacRules: Record<'read' | 'create' | 'update' | 'delete', string>
  fields: Array<Record<string, unknown>>
}

export interface PluginServer {
  baseURL: string
  dataDir: string
  stop: () => Promise<void>
  log: string[]
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error('no ephemeral port'))))
    })
  })
}

export function installPlugin(dataDir: string, plugin: FixturePlugin): void {
  const dir = path.join(dataDir, 'plugins', plugin.slug)
  for (const [rel, content] of Object.entries(plugin.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ slug: plugin.slug, version: '1.0.0', license: 'MIT', runtime: 'wasm', ...plugin.manifest }),
  )
}

const SEED_SCRIPT = path.join(CMS_ROOT, 'tests/helpers/pluginSandboxSeed.ts')
const TSX_BIN = path.join(CMS_ROOT, '../../node_modules/.bin/tsx')

async function prepare(
  dataDir: string,
  plugins: FixturePlugin[],
  schemas: FixtureSchema[],
  extra?: (dataDir: string) => void,
  afterSeed?: (dataDir: string) => void,
) {
  for (const p of plugins) installPlugin(dataDir, p)
  extra?.(dataDir)
  const seed = {
    users: [
      { ...SUPERADMIN, roles: ['superadmin'] },
      { ...EDITOR, roles: ['editor'] },
    ],
    schemas,
    consent: plugins.filter((p) => p.consent).map((p) => p.slug),
  }
  // A separate process evaluates the Payload config fresh for this data dir.
  const result = spawnSync(TSX_BIN, [SEED_SCRIPT], {
    cwd: CMS_ROOT,
    env: { ...process.env, CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET, PLUGIN_E2E_SEED: JSON.stringify(seed) },
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (result.status !== 0) {
    throw new Error(`seed failed (${result.status}): ${result.error?.message ?? ''}\n${result.stderr ?? ''}\n${result.stdout ?? ''}`)
  }
  afterSeed?.(dataDir)
}

export async function startPluginServer(options: {
  label: string
  plugins: FixturePlugin[]
  schemas?: FixtureSchema[]
  extra?: (dataDir: string) => void
  /** Runs after users, schemas and consent are seeded (e.g. a plugin dropped in later). */
  afterSeed?: (dataDir: string) => void
}): Promise<PluginServer> {
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js')
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Run pnpm --filter cms build first.`)
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cms-plugin-e2e-${options.label}-`)))
  await prepare(dataDir, options.plugins, options.schemas ?? [], options.extra, options.afterSeed)
  for (const [from, to] of [
    [path.join(CMS_ROOT, '.next/static'), path.join(STANDALONE_CMS_DIR, '.next/static')],
    [path.join(CMS_ROOT, 'public'), path.join(STANDALONE_CMS_DIR, 'public')],
  ] as const) {
    if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true })
  }
  const port = await freePort()
  const log: string[] = []
  const child: ChildProcess = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: 'localhost',
      NEXT_PUBLIC_SERVER_URL: `http://localhost:${port}`,
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d) => log.push(String(d)))
  child.stderr?.on('data', (d) => log.push(String(d)))
  const baseURL = `http://localhost:${port}`
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        fs.rmSync(dataDir, { recursive: true, force: true })
        resolve()
        return
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
      child.once('exit', () => {
        clearTimeout(timer)
        fs.rmSync(dataDir, { recursive: true, force: true })
        resolve()
      })
      child.kill('SIGTERM')
    })
  process.once('exit', () => {
    if (child.exitCode === null) child.kill('SIGKILL')
  })
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log.join('').slice(-2000)}`)
    try {
      const res = await fetch(`${baseURL}/admin/login`, { redirect: 'manual' })
      if (res.status < 500) return { baseURL, dataDir, stop, log }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  await stop()
  throw new Error(`server not ready:\n${log.join('').slice(-2000)}`)
}

export async function login(page: Page, baseURL: string, account: { email: string; password: string }): Promise<void> {
  await page.goto(`${baseURL}/admin/login`)
  await page.locator('input#field-email').fill(account.email)
  await page.locator('input#field-password').fill(account.password)
  await page.locator('form button[type="submit"]').click()
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 })
}

/**
 * Fixture plugin UI (plain ESM, React external). It renders a counter to prove hooks run through the
 * sandbox shim, then records what a hostile plugin can and cannot reach into `#probe`.
 */
export const PROBE_UI = `import { useEffect, useState } from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';

const violations = [];
document.addEventListener('securitypolicyviolation', (e) => violations.push(e.blockedURI));

async function attempt(fn) {
  try { const v = await fn(); return v === undefined ? 'ok' : v; } catch (e) { return (e && (typeof e.code === 'string' ? e.code : e.name)) || 'error'; }
}

export default function Probe({ rpc }) {
  const [count, setCount] = useState(0);
  const [result, setResult] = useState(null);
  useEffect(() => {
    (async () => {
      const out = { origin: String(window.origin) };
      out.parentCookie = await attempt(() => window.parent.document.cookie);
      out.parentHref = await attempt(() => window.parent.location.href);
      out.parentDom = await attempt(() => window.parent.document.body.innerHTML.length);
      out.fetchUsers = await attempt(async () => { await fetch('/api/users'); return 'allowed'; });
      out.notify = await attempt(async () => (await rpc.call('notify', { message: 'hello' })).message);
      out.readUsers = await attempt(async () => { await rpc.call('entries:read', undefined, 'users'); return 'allowed'; });
      out.undeclaredWrite = await attempt(async () => { await rpc.call('entries:read', undefined, 'posts'); return 'allowed'; });
      const s = document.createElement('script');
      s.src = 'https://evil.example/evil.js';
      document.head.appendChild(s);
      await new Promise((r) => setTimeout(r, 300));
      out.violations = violations.slice();
      setResult(out);
    })();
  }, []);
  return jsxs('div', { children: [
    jsx('button', { id: 'inc', onClick: () => setCount((c) => c + 1), children: 'count ' + count }),
    jsx('pre', { id: 'probe', children: result ? JSON.stringify(result) : 'pending' }),
  ] });
}
`
