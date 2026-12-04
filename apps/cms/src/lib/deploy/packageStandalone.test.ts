import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { extract, list } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReleaseManifestSchema } from '@sartham/sdk/deploy/releaseManifest'
import {
  PackagingError,
  normalizeTarEntryPath,
  packageStandaloneRelease,
  runCli,
  scanBundlePurity,
  type PackageStandaloneOptions,
} from '../../../../../scripts/package-standalone'

const NOW = new Date('2026-12-03T10:00:00.000Z')
const ARTIFACT_URL = 'https://artifacts.example.com/rev_43.tar.gz'
const SECRET = 'super-secret-hmac-value-0123456789'

let root: string
let cmsRoot: string
let outDir: string

function put(base: string, rel: string, content: string | Buffer = 'x', mode?: number): void {
  const full = join(base, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content, mode === undefined ? undefined : { mode })
}

function standalone(rel: string, content: string | Buffer = 'x', mode?: number): void {
  put(join(cmsRoot, '.next', 'standalone'), rel, content, mode)
}

function snapshot(dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const next = rel === '' ? name : `${rel}/${name}`
      const st = lstatSync(join(dir, next))
      if (st.isDirectory()) walk(next)
      else out.push(`${next}:${st.size}:${st.isSymbolicLink() ? 'l' : 'f'}`)
    }
  }
  walk('')
  return out
}

function options(overrides: Partial<PackageStandaloneOptions> = {}): PackageStandaloneOptions {
  return {
    cmsRoot,
    outDir,
    revision: 43,
    migrationMode: 'none',
    artifactUrl: ARTIFACT_URL,
    now: NOW,
    ...overrides,
  }
}

async function names(tarball: string): Promise<string[]> {
  const found: string[] = []
  await list({ file: tarball, onReadEntry: (entry) => void found.push(entry.path) })
  return found
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pkg-standalone-test-'))
  cmsRoot = join(root, 'apps', 'cms')
  outDir = join(root, 'out')
  standalone('apps/cms/server.js', 'console.log(1)')
  standalone('apps/cms/.next/server/x.js', 'x')
  standalone('apps/cms/.next/server/app/themes/page.js', 'route dirs named themes are legal')
  standalone('apps/cms/.next/server/plugins/route.js', 'route dirs named plugins are legal')
  standalone('node_modules/quickjs-emscripten/quickjs.wasm', Buffer.from([0, 0x61, 0x73, 0x6d]))
  standalone('node_modules/pkg/.env.example', 'LEAK=1')
  standalone('node_modules/pkg/index.js', 'module.exports = 1')
  standalone('apps/cms/.env', 'PAYLOAD_SECRET=leak')
  standalone('.env.production', 'DB=leak')
  standalone('apps/cms/bin/run.sh', '#!/bin/sh\n', 0o755)
  put(cmsRoot, 'public/logo.svg', '<svg/>')
  put(cmsRoot, 'public/.env.local', 'LEAK=2')
  put(cmsRoot, '.next/static/chunks/a.js', 'chunk')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('normalizeTarEntryPath', () => {
  it('converts backslashes and strips a leading ./', () => {
    expect(normalizeTarEntryPath('a\\b')).toBe('a/b')
    expect(normalizeTarEntryPath('./a')).toBe('a')
    expect(normalizeTarEntryPath('a/b/c.js')).toBe('a/b/c.js')
  })

  it.each(['..', 'a/../b', '..\\x', '/a', 'C:\\x', 'c:/x', 'a\0b', '', '.', './'])('rejects %j', (raw) => {
    expect(() => normalizeTarEntryPath(raw)).toThrow()
  })
})

describe('packageStandaloneRelease', () => {
  it('packs a pure archive and a valid release.json', async () => {
    const before = snapshot(cmsRoot)
    const result = await packageStandaloneRelease(options())

    expect(snapshot(cmsRoot)).toEqual(before)

    const listed = await names(result.tarballPath)
    expect(listed).toEqual([...listed].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
    expect(listed).toContain('apps/cms/server.js')
    expect(listed).toContain('apps/cms/public/logo.svg')
    expect(listed).toContain('apps/cms/.next/static/chunks/a.js')
    expect(listed).toContain('node_modules/quickjs-emscripten/quickjs.wasm')
    expect(listed).toContain('apps/cms/.next/server/app/themes/page.js')
    expect(listed.filter((n) => n.split('/').some((s) => s.startsWith('.env')))).toEqual([])
    expect(listed.every((n) => !n.includes('\\') && !n.startsWith('/') && !n.startsWith('./'))).toBe(true)
    expect(listed.filter((n) => n.endsWith('/') || !n.includes('.')).length).toBeGreaterThan(0)
    expect(result.entryCount).toBe(listed.length)
    expect(result.wasmFiles).toEqual(['node_modules/quickjs-emscripten/quickjs.wasm'])
    expect(result.strippedPaths).toEqual([
      '.env.production',
      'apps/cms/.env',
      'apps/cms/public/.env.local',
      'node_modules/pkg/.env.example',
    ])

    const bytes = readFileSync(result.tarballPath)
    expect(result.sizeBytes).toBe(bytes.length)
    const manifestBytes = readFileSync(result.manifestPath, 'utf8')
    const manifest = ReleaseManifestSchema.parse(JSON.parse(manifestBytes))
    expect(manifest.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(manifest).toEqual(result.manifest)
    expect(manifest.createdAt).toBe(NOW.toISOString())
    expect(Object.keys(JSON.parse(manifestBytes))).toEqual([
      'revision',
      'sha256',
      'migrationMode',
      'artifactUrl',
      'createdAt',
    ])
    expect(manifestBytes).toBe(`${JSON.stringify(manifest, null, 2)}\n`)
    expect(readdirSync(outDir).sort()).toEqual(['release.json', 'rev_43.tar.gz'])
  })

  it('is deterministic and gzip carries no name or time', async () => {
    const a = await packageStandaloneRelease(options())
    const first = readFileSync(a.tarballPath)
    const b = await packageStandaloneRelease(options({ outDir: join(root, 'out2') }))
    expect(readFileSync(b.tarballPath).equals(first)).toBe(true)
    expect(first[3]).toBe(0) // FLG: no FNAME
    expect(first.subarray(4, 8).equals(Buffer.alloc(4))).toBe(true) // MTIME 0
    expect(gunzipSync(first).length % 512).toBe(0)
  })

  it('extracts with the tar package and the system tar, with normalized modes and owners', async () => {
    const result = await packageStandaloneRelease(options())
    const dest = join(root, 'extract')
    mkdirSync(dest)
    await extract({ file: result.tarballPath, cwd: dest })
    expect(readFileSync(join(dest, 'apps/cms/server.js'), 'utf8')).toBe('console.log(1)')
    // Extracted modes go through the host umask, so the normalized modes are asserted on the archive headers below.
    expect(lstatSync(join(dest, 'apps/cms/bin/run.sh')).mode & 0o100).toBe(0o100)
    expect(existsSync(join(dest, 'apps/cms/.env'))).toBe(false)

    const entries: { path: string; uid?: number; gid?: number; mtime?: Date; mode?: number }[] = []
    await list({
      file: result.tarballPath,
      onReadEntry: (e) => void entries.push({ path: e.path, uid: e.uid, gid: e.gid, mtime: e.mtime, mode: e.mode }),
    })
    for (const e of entries) {
      expect(e.uid).toBe(0)
      expect(e.gid).toBe(0)
      expect(e.mtime?.toISOString()).toBe(NOW.toISOString())
    }
    expect(entries.find((e) => e.path === 'apps/cms/bin/run.sh')?.mode).toBe(0o755)
    expect(entries.find((e) => e.path === 'apps/cms/server.js')?.mode).toBe(0o644)

    const systemList = execFileSync('tar', ['-tzf', result.tarballPath], { encoding: 'utf8' }).split('\n').filter(Boolean)
    expect(systemList).toEqual(await names(result.tarballPath))
  })

  it('carries names over 100 bytes in PAX headers', async () => {
    const long = `apps/cms/.next/server/${'d'.repeat(60)}/${'f'.repeat(70)}.js`
    standalone(long, 'long')
    const result = await packageStandaloneRelease(options())
    expect(await names(result.tarballPath)).toContain(long)
    const dest = join(root, 'extract-long')
    mkdirSync(dest)
    execFileSync('tar', ['-xzf', result.tarballPath, '-C', dest])
    expect(readFileSync(join(dest, long), 'utf8')).toBe('long')
  })

  it('fails closed on every Zone 2 and Zone 3 trap and writes nothing', async () => {
    const traps: [string, string][] = [
      ['data/cms.db', 'data/'],
      ['data/.installed', 'data/'],
      ['starters/theme-shop-demo/index.js', 'starters/'],
      ['spikes/spike1/a.js', 'spikes/'],
      ['uploads/a.png', 'uploads/'],
      ['apps/cms/telemetry/e.log', 'apps/cms/telemetry/'],
      ['apps/cms/cms.db-wal', 'apps/cms/cms.db-wal'],
      ['apps/cms/x.sqlite', 'apps/cms/x.sqlite'],
      ['apps/cms/.setup-token', 'apps/cms/.setup-token'],
      ['.installed', '.installed'],
    ]
    for (const [file, expected] of traps) {
      standalone(file, 'trap')
      await expect(packageStandaloneRelease(options())).rejects.toThrow(expected)
      expect(existsSync(outDir)).toBe(false)
      rmSync(join(cmsRoot, '.next', 'standalone', expected), { recursive: true, force: true })
      rmSync(join(cmsRoot, '.next', 'standalone', file), { force: true })
    }
  })

  it('names every violation in one error', async () => {
    standalone('data/cms.db')
    standalone('spikes/s/a.js')
    const error = (await packageStandaloneRelease(options()).then(
      () => null,
      (e: unknown) => e,
    )) as PackagingError
    expect(error).toBeInstanceOf(PackagingError)
    expect(error.violations.length).toBe(2)
    expect(error.message).toContain('data/')
    expect(error.message).toContain('spikes/')
  })

  it('does not flag route directories or node_modules content', async () => {
    standalone('node_modules/pkg/data/x.js')
    standalone('node_modules/pkg/cms.db.js')
    expect(await scanBundlePurity(join(cmsRoot, '.next', 'standalone'))).toEqual([])
  })

  it('omits zone leaks only when failOnZoneLeak is false', async () => {
    standalone('data/cms.db')
    const result = await packageStandaloneRelease(options({ failOnZoneLeak: false }))
    expect((await names(result.tarballPath)).some((n) => n.startsWith('data'))).toBe(false)
  })

  it('rejects a symlink escaping the root and keeps a contained one', async () => {
    standalone('apps/cms/ok-target.txt', 'ok')
    symlinkSync('ok-target.txt', join(cmsRoot, '.next/standalone/apps/cms/ok-link'))
    const result = await packageStandaloneRelease(options())
    const seen: Record<string, string | undefined> = {}
    await list({ file: result.tarballPath, onReadEntry: (e) => void (seen[e.path] = e.type === 'SymbolicLink' ? String(e.linkpath) : undefined) })
    expect(seen['apps/cms/ok-link']).toBe('ok-target.txt')

    symlinkSync('../../../../etc/passwd', join(cmsRoot, '.next/standalone/apps/cms/escape'))
    rmSync(outDir, { recursive: true, force: true })
    await expect(packageStandaloneRelease(options())).rejects.toThrow('apps/cms/escape')
    expect(existsSync(outDir)).toBe(false)
  })

  it('rejects absolute symlinks', async () => {
    symlinkSync('/etc/passwd', join(cmsRoot, '.next/standalone/apps/cms/abs'))
    await expect(packageStandaloneRelease(options())).rejects.toThrow('apps/cms/abs')
  })

  it('rejects hard links', async () => {
    linkSync(join(cmsRoot, '.next/standalone/apps/cms/server.js'), join(cmsRoot, '.next/standalone/apps/cms/server-copy.js'))
    await expect(packageStandaloneRelease(options())).rejects.toThrow('hard link')
    expect(existsSync(outDir)).toBe(false)
  })

  it('rejects FIFOs', async () => {
    execFileSync('mkfifo', [join(cmsRoot, '.next/standalone/apps/cms/pipe')])
    await expect(packageStandaloneRelease(options())).rejects.toThrow('apps/cms/pipe')
    expect(existsSync(outDir)).toBe(false)
  })

  it('rejects names with a backslash', async () => {
    standalone('apps/cms/a\\b.js')
    await expect(packageStandaloneRelease(options())).rejects.toThrow('backslash')
  })

  it('scanBundlePurity reports violations on a staging tree', async () => {
    put(root, 'stage/apps/cms/server.js')
    put(root, 'stage/data/cms.db')
    const violations = await scanBundlePurity(join(root, 'stage'))
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('data/')
  })

  it('requires a wasm file unless requireWasm is false', async () => {
    rmSync(join(cmsRoot, '.next/standalone/node_modules/quickjs-emscripten'), { recursive: true })
    await expect(packageStandaloneRelease(options())).rejects.toThrow('.wasm')
    expect(existsSync(outDir)).toBe(false)
    const result = await packageStandaloneRelease(options({ requireWasm: false }))
    expect(result.wasmFiles).toEqual([])
  })

  it('fails when server.js or static output is missing', async () => {
    rmSync(join(cmsRoot, '.next/standalone/apps/cms/server.js'))
    await expect(packageStandaloneRelease(options())).rejects.toThrow('server.js')
    rmSync(join(cmsRoot, '.next/static'), { recursive: true })
    await expect(packageStandaloneRelease(options())).rejects.toThrow('static')
  })

  it('rejects invalid revision, URL and mode before reading anything', async () => {
    await expect(packageStandaloneRelease(options({ revision: 0 }))).rejects.toThrow('invalid release options')
    await expect(packageStandaloneRelease(options({ artifactUrl: 'ftp://x/y' }))).rejects.toThrow('artifactUrl')
    await expect(packageStandaloneRelease(options({ migrationMode: 'bogus' as 'none' }))).rejects.toThrow()
    expect(existsSync(outDir)).toBe(false)
  })

  it('writes release.hmac over the exact manifest bytes when a secret is given', async () => {
    const result = await packageStandaloneRelease(options({ hmacSecret: SECRET }))
    const manifestBytes = readFileSync(result.manifestPath)
    const expected = createHmac('sha256', SECRET).update(manifestBytes).digest('hex')
    expect(result.hmacSignature).toBe(expected)
    expect(readFileSync(join(outDir, 'release.hmac'), 'utf8')).toBe(`${expected}\n`)
    const unsigned = await packageStandaloneRelease(options())
    expect(unsigned.hmacSignature).toBeUndefined()
    expect(existsSync(join(outDir, 'release.hmac'))).toBe(false)
  })
})

describe('runCli', () => {
  let logs: string[]

  beforeEach(() => {
    logs = []
    const sink = (...args: unknown[]): void => void logs.push(args.join(' '))
    vi.spyOn(console, 'log').mockImplementation(sink)
    vi.spyOn(console, 'error').mockImplementation(sink)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const baseArgs = (): string[] => [
    '--revision',
    '43',
    '--artifact-url',
    ARTIFACT_URL,
    '--cms-root',
    cmsRoot,
    '--out-dir',
    outDir,
  ]

  it('exits 2 on usage errors', async () => {
    expect(await runCli([], {})).toBe(2)
    expect(await runCli(['--artifact-url', ARTIFACT_URL], {})).toBe(2)
    expect(await runCli(['--revision', '43'], {})).toBe(2)
    expect(await runCli(['--revision', '0', '--artifact-url', ARTIFACT_URL], {})).toBe(2)
    expect(await runCli([...baseArgs(), '--migration-mode', 'wild'], {})).toBe(2)
    expect(await runCli([...baseArgs(), '--bogus'], {})).toBe(2)
    expect(await runCli([...baseArgs(), '--hmac-secret'], {})).toBe(2)
    expect(logs.join('\n')).toContain('Usage')
    expect(existsSync(outDir)).toBe(false)
  })

  it('packages without a secret and writes no release.hmac', async () => {
    expect(await runCli([...baseArgs(), '--migration-mode', 'expand_safe'], {})).toBe(0)
    expect(existsSync(join(outDir, 'release.hmac'))).toBe(false)
    const manifest = JSON.parse(readFileSync(join(outDir, 'release.json'), 'utf8'))
    expect(manifest.migrationMode).toBe('expand_safe')
    expect(manifest.revision).toBe(43)
  })

  it('applies secret precedence and never prints the secret', async () => {
    const env = { DEPLOY_HMAC_SECRET: 'deploy-secret-value-aaaa', GATEWAY_HMAC_SECRET: 'gateway-secret-value-bbbb' }
    expect(await runCli([...baseArgs(), '--hmac-secret', SECRET], env)).toBe(0)
    const json = readFileSync(join(outDir, 'release.json'))
    const sig = (secret: string): string => createHmac('sha256', secret).update(json).digest('hex')
    expect(readFileSync(join(outDir, 'release.hmac'), 'utf8')).toBe(`${sig(SECRET)}\n`)

    expect(await runCli(baseArgs(), env)).toBe(0)
    const json2 = readFileSync(join(outDir, 'release.json'))
    expect(readFileSync(join(outDir, 'release.hmac'), 'utf8')).toBe(
      `${createHmac('sha256', env.DEPLOY_HMAC_SECRET).update(json2).digest('hex')}\n`,
    )

    expect(await runCli(baseArgs(), { GATEWAY_HMAC_SECRET: env.GATEWAY_HMAC_SECRET })).toBe(0)
    const json3 = readFileSync(join(outDir, 'release.json'))
    expect(readFileSync(join(outDir, 'release.hmac'), 'utf8')).toBe(
      `${createHmac('sha256', env.GATEWAY_HMAC_SECRET).update(json3).digest('hex')}\n`,
    )

    const output = logs.join('\n')
    for (const secret of [SECRET, env.DEPLOY_HMAC_SECRET, env.GATEWAY_HMAC_SECRET]) {
      expect(output).not.toContain(secret)
    }
  })

  it('honors --no-require-wasm and exits 1 on packaging failure', async () => {
    rmSync(join(cmsRoot, '.next/standalone/node_modules/quickjs-emscripten'), { recursive: true })
    expect(await runCli(baseArgs(), {})).toBe(1)
    expect(existsSync(outDir)).toBe(false)
    expect(await runCli([...baseArgs(), '--no-require-wasm'], {})).toBe(0)
    expect(existsSync(join(outDir, 'rev_43.tar.gz'))).toBe(true)
  })

  it('exits 1 and writes nothing on a zone leak', async () => {
    standalone('data/cms.db')
    expect(await runCli(baseArgs(), {})).toBe(1)
    expect(existsSync(outDir)).toBe(false)
    expect(logs.join('\n')).toContain('data/')
  })

  it('accepts --flag=value', async () => {
    expect(await runCli([`--revision=43`, `--artifact-url=${ARTIFACT_URL}`, `--cms-root=${cmsRoot}`, `--out-dir=${outDir}`], {})).toBe(0)
    expect(readlinkSafe(join(outDir, 'rev_43.tar.gz'))).toBe(false)
  })
})

function readlinkSafe(path: string): boolean {
  try {
    readlinkSync(path)
    return true
  } catch {
    return false
  }
}
