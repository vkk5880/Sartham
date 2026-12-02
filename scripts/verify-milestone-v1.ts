/**
 * Milestone V1-M1 Checkpoint 1 runner. Runs Gates 1 to 9 in order and stops at the first failure.
 * There is no skip flag: a missing required variable or tool is a failure.
 * Node built-ins only. Never modifies a tracked file (the audit reads `OUTPUTS.md` unchanged).
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const DEFAULT_OUTPUTS = join(repoRoot, 'docs', 'plans', 'milestone-v1-m1', 'OUTPUTS.md')

export const EXPLICIT_CMS_TEST_SUITES: readonly string[] = [
  'paths', 'next.config', 'worker', 'payload.config', 'preflight', 'sqlite', 'postgres', 'db',
  'frontend-route-group', 'route-groups', 'route-groups-bridge', 'cms-mode-lib', 'hmac', 'access',
  'cms-mode-policy', 'users', 'media', 'purge', 'pages', 'posts', 'audit-approvals', 'jobs',
  'collections', 'migrations-sqlite', 'migrations-postgres', 'jobs-lease', 'health', 'cms_mode',
  'auth-integration', 'lifecycle-quiesce', 'lifecycle-quiesce-wiring', 'quiesce-route', 'quiesce',
]

export const ACTIVE_M1_TASK_IDS: readonly string[] = [
  '1.1.1', '1.1.2a', '1.1.2b', '1.1.3', '1.1.4',
  '1.2.1', '1.2.2', '1.2.3a', '1.2.4',
  '1.3.1', '1.3.2', '1.3.3', '1.3.4',
  '1.4.1a', '1.4.1b', '1.4.1c', '1.4.2', '1.4.2a', '1.4.3', '1.4.4',
  '1.5.1a', '1.5.1b', '1.5.2a', '1.5.2b', '1.5.2c', '1.5.3', '1.5.4', '1.5.4a', '1.5.5',
  '1.5.6a', '1.5.6b', '1.5.7', '1.5.8',
  '1.6.1', '1.6.1a', '1.6.2', '1.6.3',
  '1.7.1', '1.7.2', '1.7.3',
  '1.8.1',
]

/* ------------------------------- leak scanner ------------------------------ */

const FORBIDDEN_DIRS = new Set(['data', 'starters', 'spikes'])
const FORBIDDEN_EXTENSIONS = ['.db', '.sqlite', '.pem', '.key']

/** Recursively lists forbidden artifacts under `root`, skipping `node_modules`. */
export function scanStandaloneForLeaks(root: string): string[] {
  const leaks: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      const rel = relative(root, full).split('\\').join('/')
      if (entry.isDirectory()) {
        if (FORBIDDEN_DIRS.has(entry.name)) leaks.push(`${rel}/ (forbidden directory)`)
        else walk(full)
      } else if (entry.name.startsWith('.env')) {
        leaks.push(`${rel} (environment file)`)
      } else if (FORBIDDEN_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        leaks.push(`${rel} (database or secret artifact)`)
      }
    }
  }
  walk(root)
  return leaks
}

/* ------------------------------ OUTPUTS audit ------------------------------ */

const PLACEHOLDERS: Array<[string, RegExp]> = [
  ['_No tasks verified yet', /_No tasks verified yet/],
  ['TBD', /\bTBD\b/],
  ['TODO', /\bTODO\b/],
  ['[exact...]', /\[exact\b/i],
]
const LOCAL_URI = /\b(?:file|vscode|vscode-insiders|cursor|kiro|vscode-remote):\/\//i
const HOST_PATH = /(?:^|[\s`(])(?:\/(?:home|Users|root)\/[^\s`)]+|[A-Za-z]:\\(?:Users|Documents and Settings)\\)/

/** Throws an `Error` listing every problem when `OUTPUTS.md` is incomplete. Returns `void` when it passes. */
export function runOutputsCompletenessAudit(targetPath: string = DEFAULT_OUTPUTS): void {
  if (!existsSync(targetPath)) throw new Error(`OUTPUTS.md not found at ${targetPath}`)
  const text = readFileSync(targetPath, 'utf8')
  const problems: string[] = []

  for (const [label, re] of PLACEHOLDERS) if (re.test(text)) problems.push(`placeholder "${label}" present`)

  const headings = [...text.matchAll(/^### Task (\S+)/gm)]
  const sections = new Map<string, string>()
  headings.forEach((m, i) => {
    const end = headings[i + 1]?.index ?? text.length
    const body = text.slice(m.index + m[0].length, end)
    sections.set(m[1]!, body.replace(/^[^\n]*\n?/, '').replace(/^---\s*$/gm, '').trim())
  })

  for (const id of ACTIVE_M1_TASK_IDS) if (!sections.has(id)) problems.push(`missing "### Task ${id}"`)

  const expected = ACTIVE_M1_TASK_IDS.filter((id) => sections.has(id))
  const actual = headings.map((m) => m[1]!).filter((id) => ACTIVE_M1_TASK_IDS.includes(id))
  if (expected.join(',') !== actual.join(',')) problems.push('task headings are out of order or duplicated')

  for (const id of expected) {
    const body = sections.get(id)!
    if (body.length < 20) problems.push(`Task ${id}: content under 20 characters`)
    if (body.includes('```')) problems.push(`Task ${id}: fenced code block`)
    if (LOCAL_URI.test(body)) problems.push(`Task ${id}: local URI scheme`)
    if (HOST_PATH.test(body)) problems.push(`Task ${id}: host path`)
  }

  if (problems.length > 0) throw new Error(`OUTPUTS.md audit failed:\n- ${problems.join('\n- ')}`)
}

/* -------------------------------- helpers --------------------------------- */

/** Names from `EXPLICIT_CMS_TEST_SUITES` that have no `<name>.test.ts` in `testsDir`. */
export function findMissingSuites(testsDir: string): string[] {
  return EXPLICIT_CMS_TEST_SUITES.filter((name) => !existsSync(join(testsDir, `${name}.test.ts`)))
}

export type Gate = { name: string; run: () => boolean | Promise<boolean> }
export type GateResult = { ok: true } | { ok: false; failedGate: string }

/** Runs gates in order and stops at the first one that returns false or throws. */
export async function runGateSequence(gates: readonly Gate[]): Promise<GateResult> {
  for (const [index, gate] of gates.entries()) {
    console.log(`\n=== GATE ${index + 1}: ${gate.name} ===`)
    try {
      if ((await gate.run()) !== true) return { ok: false, failedGate: gate.name }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return { ok: false, failedGate: gate.name }
    }
  }
  return { ok: true }
}

const useShell = process.platform === 'win32'

function exec(command: string, args: string[], cwd = repoRoot, env: NodeJS.ProcessEnv = process.env): boolean {
  console.log(`$ ${command} ${args.join(' ')}`)
  const r = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: useShell })
  return r.status === 0
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

function httpStatus(url: string): Promise<number> {
  return new Promise((resolveStatus) => {
    const req = get(url, (res) => {
      res.resume()
      resolveStatus(res.statusCode ?? 0)
    })
    req.setTimeout(5000, () => req.destroy())
    req.on('error', () => resolveStatus(0))
  })
}

async function waitForStatus(url: string, expected: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await httpStatus(url)) === expected) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

function firstStaticAsset(staticDir: string): string | undefined {
  const walk = (dir: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        const found = walk(full)
        if (found) return found
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.css')) {
        return relative(staticDir, full).split('\\').join('/')
      }
    }
    return undefined
  }
  return existsSync(staticDir) ? walk(staticDir) : undefined
}

/* --------------------------------- gate 6 ---------------------------------- */

/**
 * Applies the committed SQLite baseline to `dataDir` so the standalone health probe sees a current
 * schema. The entry script lives in its own temp dir (no inline `-e` code, so no shell quoting) and
 * runs with `apps/cms` as cwd so tsx resolves the `@/*` aliases from its tsconfig.
 */
function migrateSqliteDataDir(cms: string, dataDir: string): boolean {
  const scriptDir = mkdtempSync(join(tmpdir(), 'verify-m1-migrate-'))
  try {
    const entry = join(scriptDir, 'migrate.mts')
    const target = pathToFileURL(join(cms, 'src', 'db', 'migrations.ts')).href
    writeFileSync(
      entry,
      `const { runMigrations } = await import(${JSON.stringify(target)})\n` +
        `const result = await runMigrations({ driver: 'sqlite' })\n` +
        `console.log('migrated: ' + JSON.stringify(result.applied))\n`,
    )
    const { NODE_ENV: _nodeEnv, ...baseEnv } = process.env
    return exec('pnpm', ['exec', 'tsx', entry], cms, { ...baseEnv, DB_DRIVER: 'sqlite', CMS_DATA_DIR: dataDir })
  } finally {
    rmSync(scriptDir, { recursive: true, force: true })
  }
}

async function gateStandaloneBuild(): Promise<boolean> {
  const cms = join(repoRoot, 'apps', 'cms')
  // `next build` evaluates payload.config.ts while collecting page data, and the production secret
  // guard refuses to run without PAYLOAD_SECRET. A throwaway build-time value is used when unset;
  // the standalone server below gets its own runtime secret.
  const buildEnv = { ...process.env, PAYLOAD_SECRET: process.env.PAYLOAD_SECRET || randomBytes(32).toString('hex') }
  if (!exec('pnpm', ['--filter', 'cms', 'exec', 'next', 'build'], repoRoot, buildEnv)) return false

  const standaloneRoot = join(cms, '.next', 'standalone')
  const serverDir = join(standaloneRoot, 'apps', 'cms')
  const serverJs = join(serverDir, 'server.js')
  if (!existsSync(serverJs)) {
    console.error(`standalone server missing: ${serverJs}`)
    return false
  }

  // Standalone output does not include static assets; the runtime image copies them next to server.js.
  const staticSrc = join(cms, '.next', 'static')
  const staticDest = join(serverDir, '.next', 'static')
  cpSync(staticSrc, staticDest, { recursive: true })
  const asset = firstStaticAsset(staticSrc)
  if (!asset) {
    console.error('no static asset found under .next/static')
    return false
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'verify-m1-data-'))
  if (!migrateSqliteDataDir(cms, dataDir)) {
    console.error('baseline migration of the smoke data dir failed')
    rmSync(dataDir, { recursive: true, force: true })
    return false
  }
  const port = await freePort()
  const child = spawn(process.execPath, [serverJs], {
    cwd: serverDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      DB_DRIVER: 'sqlite',
      CMS_DATA_DIR: dataDir,
      PAYLOAD_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_HMAC_SECRET: randomBytes(32).toString('hex'),
    },
  })
  try {
    const base = `http://127.0.0.1:${port}`
    if (!(await waitForStatus(`${base}/api/health`, 200, 60_000))) {
      console.error('/api/health did not return 200')
      return false
    }
    if ((await httpStatus(`${base}/_next/static/${asset}`)) !== 200) {
      console.error(`/_next/static/${asset} did not return 200`)
      return false
    }
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>((done) => {
      if (child.exitCode !== null) return done()
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        done()
      }, 5000)
      child.once('exit', () => {
        clearTimeout(timer)
        done()
      })
    })
    rmSync(dataDir, { recursive: true, force: true })
  }

  const leaks = scanStandaloneForLeaks(standaloneRoot)
  if (leaks.length > 0) {
    console.error(`standalone leaks:\n- ${leaks.join('\n- ')}`)
    return false
  }
  return true
}

/* ----------------------------------- main ---------------------------------- */

function gateSuites(): boolean {
  const cmsTests = join(repoRoot, 'apps', 'cms', 'tests')
  const missing = findMissingSuites(cmsTests)
  if (missing.length > 0) {
    console.error(`missing suite files: ${missing.join(', ')}`)
    return false
  }
  if (!process.env.TEST_POSTGRES_URI) {
    console.error('TEST_POSTGRES_URI is required (no skip flag exists)')
    return false
  }
  const files = EXPLICIT_CMS_TEST_SUITES.map((name) => `tests/${name}.test.ts`)
  return exec('pnpm', ['--filter', 'cms', 'exec', 'vitest', 'run', ...files])
}

export async function main(): Promise<number> {
  const gates: Gate[] = [
    { name: 'Gate 1 (pnpm install --frozen-lockfile)', run: () => exec('pnpm', ['install', '--frozen-lockfile']) },
    { name: 'Gate 2 (test-workspace)', run: () => exec('pnpm', ['tsx', 'scripts/test-workspace.ts']) },
    { name: 'Gate 3 (check-theme-licenses)', run: () => exec('pnpm', ['tsx', 'scripts/check-theme-licenses.ts']) },
    {
      name: 'Gate 4 (@sartham/sdk typecheck and test)',
      run: () => exec('pnpm', ['--filter', '@sartham/sdk', 'run', 'typecheck']) && exec('pnpm', ['--filter', '@sartham/sdk', 'run', 'test']),
    },
    { name: 'Gate 5 (cms tsc --noEmit)', run: () => exec('pnpm', ['--filter', 'cms', 'exec', 'tsc', '--noEmit']) },
    { name: 'Gate 6 (standalone build, smoke, leak scan)', run: gateStandaloneBuild },
    { name: 'Gate 7 (33 explicit CMS suites)', run: gateSuites },
    { name: 'Gate 8 (analytics go test)', run: () => exec('go', ['test', '-v', './internal/duckdb/...'], join(repoRoot, 'apps', 'analytics')) },
    { name: 'Gate 9 (OUTPUTS.md audit)', run: () => (runOutputsCompletenessAudit(), true) },
  ]

  const result = await runGateSequence(gates)
  if (!result.ok) {
    console.error(`✖ FAILED: ${result.failedGate}`)
    return 1
  }
  console.log('✔ CHECKPOINT 1 FULLY VALIDATED: All Milestone V1-M1 criteria met.')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code))
}
