/**
 * Workspace health verifier. Read-only: never modifies a tracked file.
 * Fixtures live in `fs.mkdtempSync` directories and are removed in `finally`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

type Manifest = {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

/* --------------------------------- runner --------------------------------- */

function runCheck(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`OK     ${name}`)
  } catch (error) {
    console.log(`FAILED ${name}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/* --------------------------------- helpers -------------------------------- */

function readManifests(base: string): Array<{ file: string; manifest: Manifest }> {
  const files = [...globSync('apps/*/package.json', { cwd: base }), ...globSync('packages/*/package.json', { cwd: base })]
  return files.sort().map((rel) => ({ file: rel, manifest: JSON.parse(readFileSync(join(base, rel), 'utf8')) as Manifest }))
}

/** Three-colour DFS over workspace packages. Returns the cycle chain, or `undefined`. */
export function findCycle(base: string): string[] | undefined {
  const manifests = readManifests(base)
  const names = new Set(manifests.map((m) => m.manifest.name).filter((n): n is string => !!n))
  const graph = new Map<string, string[]>()
  for (const { manifest } of manifests) {
    if (!manifest.name) continue
    const deps = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }
    graph.set(manifest.name, Object.keys(deps).filter((d) => names.has(d)))
  }

  const color = new Map<string, 0 | 1 | 2>() // 0 white, 1 grey, 2 black
  const stack: string[] = []
  const visit = (node: string): string[] | undefined => {
    color.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      if ((color.get(next) ?? 0) === 1) return [...stack.slice(stack.indexOf(next)), next]
      if ((color.get(next) ?? 0) === 0) {
        const found = visit(next)
        if (found) return found
      }
    }
    stack.pop()
    color.set(node, 2)
    return undefined
  }
  for (const node of graph.keys()) {
    if ((color.get(node) ?? 0) === 0) {
      const found = visit(node)
      if (found) return found
    }
  }
  return undefined
}

function parseVersion(v: string): number[] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}
function compare(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

/** Minimal range check for peer ranges (`*`, exact, `^`, `~`, `>=`, and `||` unions). */
function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version)
  if (!v) return false
  return range.split('||').some((part) => {
    const r = part.trim()
    if (r === '*' || r === '') return true
    const base = parseVersion(r.replace(/^[\^~>=<\s]+/, ''))
    if (!base) return false
    if (r.startsWith('>=')) return compare(v, base) >= 0
    if (r.startsWith('^')) return v[0] === base[0] && compare(v, base) >= 0
    if (r.startsWith('~')) return v[0] === base[0] && v[1] === base[1] && compare(v, base) >= 0
    return compare(v, base) === 0
  })
}

/** Manifest peer check: a workspace that declares a peer and also pins that package must satisfy it. */
export function peerProblems(base: string): string[] {
  const problems: string[] = []
  const manifests = readManifests(base)
  for (const { file, manifest } of manifests) {
    const own = { ...manifest.dependencies, ...manifest.devDependencies }
    for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
      const pinned = own[peer]
      if (pinned && !pinned.startsWith('workspace:') && !satisfies(pinned, range)) {
        problems.push(`${file}: peer ${peer}@${range} is not satisfied by pinned ${pinned}`)
      }
    }
  }
  return problems
}

function badSpecifiers(base: string): string[] {
  const out: string[] = []
  const files = ['package.json', ...globSync('apps/*/package.json', { cwd: base }), ...globSync('packages/*/package.json', { cwd: base })]
  for (const rel of files) {
    const m = JSON.parse(readFileSync(join(base, rel), 'utf8')) as Manifest
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      for (const [name, spec] of Object.entries(m[field] ?? {})) {
        if (/^[\^~]/.test(spec) || spec === 'workspace:^' || spec === 'workspace:~' || spec.includes('@latest') || spec === 'latest') {
          out.push(`${rel}: ${name}@${spec}`)
        }
      }
    }
  }
  return out
}

function git(args: string[]): number {
  return spawnSync('git', args, { cwd: root, stdio: 'ignore' }).status ?? -1
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'ws-verify-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(dir: string, rel: string, body: object): void {
  const file = join(dir, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(body, null, 2))
}

function licenseGuard(dir: string): number {
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(here, 'check-theme-licenses.ts')], {
    cwd: root,
    env: { ...process.env, TEST_SCAN_DIR: dir },
    stdio: 'ignore',
  })
  return r.status ?? -1
}

/* ---------------------------------- checks -------------------------------- */

runCheck('Node >= 24', () => {
  const major = Number(process.versions.node.split('.')[0])
  assert(major >= 24, `Node ${process.versions.node}`)
})

runCheck('Go >= 1.27', () => {
  const r = spawnSync('go', ['version'], { encoding: 'utf8' })
  assert(r.status === 0, 'go is not installed')
  const m = /go(\d+)\.(\d+)/.exec(r.stdout)
  assert(m && (Number(m[1]) > 1 || Number(m[2]) >= 27), `got ${r.stdout.trim()}`)
})

runCheck('.gitignore Zone 3 entries', () => {
  const lines = readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim())
  for (const entry of ['data/*', '!data/.gitkeep', 'data/*.db*', 'data/uploads/*', 'data/telemetry/*', 'data/themes/*', 'data/plugins/*']) {
    assert(lines.includes(entry), `missing ${entry}`)
  }
  assert(!lines.includes('data/') && !lines.includes('/data/'), 'bare data/ entry would hide data/.gitkeep')
})

runCheck('git check-ignore behaviour', () => {
  for (const p of ['data/cms.db', 'data/cms.db-wal', 'data/cms.db-shm', 'data/.installed', 'data/uploads/test.webp', 'data/telemetry/events.parquet', 'data/themes/a/x.js', 'data/plugins/b/y.js']) {
    assert(git(['check-ignore', '-q', p]) === 0, `${p} must be ignored`)
  }
  assert(git(['check-ignore', '-q', 'data/.gitkeep']) === 1, 'data/.gitkeep must not be ignored')
})

runCheck('pnpm-workspace.yaml globs', () => {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  assert(text.includes('apps/*'), 'missing apps/*')
  assert(text.includes('packages/*'), 'missing packages/*')
})

runCheck('no workspace dependency cycle', () => {
  const cycle = findCycle(root)
  assert(!cycle, `cycle: ${cycle?.join(' -> ')}`)
})

runCheck('workspace peer dependencies', () => {
  const problems = peerProblems(root)
  assert(problems.length === 0, problems.join('; '))
  const r = spawnSync('pnpm', ['-r', 'ls', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8' })
  assert(r.status === 0, `pnpm -r ls failed: ${r.stderr.trim().split('\n').pop()}`)
  const start = r.stdout.indexOf('[')
  assert(start >= 0 && Array.isArray(JSON.parse(r.stdout.slice(start))), 'pnpm -r ls did not return a JSON array')
})

runCheck('no ^, ~, workspace:^, workspace:~ or @latest', () => {
  const bad = badSpecifiers(root)
  assert(bad.length === 0, bad.join('; '))
})

runCheck('fixture: dependency cycle is detected', () =>
  withTempDir((dir) => {
    writeJson(dir, 'packages/pkg-a/package.json', { name: 'pkg-a', dependencies: { 'pkg-b': 'workspace:*' } })
    writeJson(dir, 'packages/pkg-b/package.json', { name: 'pkg-b', dependencies: { 'pkg-a': 'workspace:*' } })
    const cycle = findCycle(dir)
    assert(cycle, 'cycle was not detected (expected non-zero outcome)')
    assert(cycle.join(' -> ') === 'pkg-a -> pkg-b -> pkg-a', `unexpected chain ${cycle.join(' -> ')}`)
  }))

runCheck('fixture: peer mismatch is detected', () =>
  withTempDir((dir) => {
    writeJson(dir, 'packages/pkg-a/package.json', {
      name: 'pkg-a',
      peerDependencies: { react: '^19.0.0' },
      devDependencies: { react: '18.3.1' },
    })
    assert(peerProblems(dir).length > 0, 'peer mismatch was not detected (expected non-zero outcome)')
  }))

for (const [label, licenseOrSpec] of [
  ['caret range', { dependencies: { left: '^1.0.0' }, license: 'MIT' }],
  ['GPL-3.0', { license: 'GPL-3.0' }],
  ['AGPL-3.0 in a starter', { license: 'AGPL-3.0' }],
] as const) {
  runCheck(`fixture: license guard rejects ${label}`, () =>
    withTempDir((dir) => {
      writeJson(dir, 'package.json', { name: 'root', version: '1.0.0', license: 'MIT' })
      // First-party packages may be AGPL-3.0; a starter (third-party-style) may not.
      const where = label.startsWith('AGPL-3.0') ? 'starters/pkg/package.json' : 'packages/pkg/package.json'
      writeJson(dir, where, { name: 'pkg', version: '1.0.0', ...licenseOrSpec })
      assert(licenseGuard(dir) !== 0, 'guard exited 0 (expected non-zero)')
    }))
}

runCheck('fixtures left no temp directories', () => {
  assert(existsSync(root), 'repo root missing')
  const leftovers = globSync('ws-verify-*', { cwd: tmpdir() })
  assert(leftovers.length === 0, `leftover: ${leftovers.join(', ')}`)
})

console.log('test-workspace: all checks passed')
