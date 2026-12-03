import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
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
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ReleaseManifestSchema,
  signDeployPayload,
  signDeployPayloadWebCrypto,
  verifyDeploySignature,
  verifyDeploySignatureWebCrypto,
} from '@sartham/sdk/deploy/releaseManifest'
import {
  PackagingError,
  normalizeTarEntryPath,
  packageStandaloneRelease,
  type PackageStandaloneOptions,
} from '../../../scripts/package-standalone'
import { CoalescingRevisionQueue, type BuildWorkerAdapter } from '../src/lib/deploy/coalescingQueue'

/**
 * Cross-task integration: the real packager (6.10.1), the real SDK manifest/HMAC contract (6.10.2),
 * the real coalescing queue (6.10.3) and the system `tar`, checked against the golden vectors that
 * the Go gateway verifies in apps/gateway/internal/supervisor/manifest_parity_test.go.
 */

const NOW = new Date('2026-12-03T10:00:00.000Z')
const SECRET = 'change-me-deploy-secret-0001'
const ARTIFACT_URL = 'https://artifacts.example.com/rev_43.tar.gz'
const VECTORS_PATH = resolve(__dirname, '../../../packages/sdk/tests/deploy_hmac_vectors.json')

interface Vectors {
  version: number
  hmacVectors: Array<{ name: string; body: string; secret: string; signature: string; expectVerify: boolean }>
  manifestVectors: Array<{ name: string; body: string; secret: string; signature: string; migrationMode: string }>
  invalidManifestVectors: Array<{ name: string; body: string; reason: string }>
  deployableVectors: Array<{
    name: string
    secret: string
    artifactUrl: string
    manifestBody: string
    signature: string
    sha256: string
    artifactBase64: string
  }>
}

const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as Vectors

let root: string
let cmsRoot: string
let outDir: string

function put(base: string, rel: string, content: string | Buffer = 'x'): void {
  const full = join(base, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

function standalone(rel: string, content: string | Buffer = 'x'): void {
  put(join(cmsRoot, '.next', 'standalone'), rel, content)
}

function opts(over: Partial<PackageStandaloneOptions> = {}): PackageStandaloneOptions {
  return { cmsRoot, outDir, revision: 43, migrationMode: 'none', artifactUrl: ARTIFACT_URL, now: NOW, ...over }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function tarList(tarball: string): string[] {
  const r = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.split('\n').filter(Boolean)
}

/** A synthetic standalone tree with every Zone 1 piece the packager needs plus a stripped .env.local. */
function buildCleanTree(): void {
  standalone('apps/cms/server.js', 'console.log("server")\n')
  standalone('apps/cms/.next/server/app/page.js', 'page')
  standalone('node_modules/quickjs-emscripten/quickjs.wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))
  standalone('node_modules/pkg/index.js', 'module.exports = 1')
  standalone('apps/cms/.env.local', 'PAYLOAD_SECRET=change-me-not-real')
  standalone('.env.production', 'X=1')
  symlinkSync('server.js', join(cmsRoot, '.next', 'standalone', 'apps', 'cms', 'alias.js'))
  put(cmsRoot, 'public/logo.svg', '<svg/>')
  put(cmsRoot, '.next/static/chunks/a.js', 'chunk')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'deploy-integration-'))
  cmsRoot = join(root, 'cms')
  outDir = join(root, 'out')
  mkdirSync(cmsRoot, { recursive: true })
  buildCleanTree()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('packager output against the real SDK schema and the system tar', () => {
  it('writes tarball + release.json whose sha256 matches the archive bytes', async () => {
    const result = await packageStandaloneRelease(opts({ hmacSecret: SECRET }))

    expect(existsSync(join(outDir, 'rev_43.tar.gz'))).toBe(true)
    expect(existsSync(join(outDir, 'release.json'))).toBe(true)

    const raw = readFileSync(join(outDir, 'release.json'), 'utf8')
    const manifest = ReleaseManifestSchema.parse(JSON.parse(raw))
    expect(manifest.sha256).toBe(sha256File(join(outDir, 'rev_43.tar.gz')))
    expect(manifest).toMatchObject({ revision: 43, migrationMode: 'none', artifactUrl: ARTIFACT_URL })
    expect(manifest.createdAt).toBe(NOW.toISOString())

    // release.hmac is the hex digest of the exact release.json bytes.
    const sig = readFileSync(join(outDir, 'release.hmac'), 'utf8').trim()
    expect(sig).toBe(result.hmacSignature)
    expect(verifyDeploySignature(raw, sig, SECRET)).toBe(true)
    expect(await verifyDeploySignatureWebCrypto(raw, sig, SECRET)).toBe(true)
    expect(verifyDeploySignature(raw.replace('43', '44'), sig, SECRET)).toBe(false)
  })

  it('keeps .wasm, strips .env*, lists only relative POSIX names and no Zone 2/3 entries', async () => {
    const result = await packageStandaloneRelease(opts())
    const listed = tarList(result.tarballPath)

    expect(listed).toContain('node_modules/quickjs-emscripten/quickjs.wasm')
    expect(listed).toContain('apps/cms/server.js')
    expect(listed).toContain('apps/cms/alias.js')
    expect(result.wasmFiles).toEqual(['node_modules/quickjs-emscripten/quickjs.wasm'])
    expect(result.strippedPaths).toEqual(['.env.production', 'apps/cms/.env.local'])

    const forbidden = listed.filter((name) => {
      const parts = name.replace(/\/$/, '').split('/')
      return (
        parts.some((p) => p.startsWith('.env')) ||
        parts.some((p) => ['starters', 'spikes', 'scratch', 'data'].includes(p)) ||
        parts.some((p) => p.startsWith('cms.db')) ||
        parts.includes('uploads')
      )
    })
    expect(forbidden).toEqual([])
    for (const name of listed) {
      expect(name.startsWith('/'), name).toBe(false)
      expect(name.includes('\\'), name).toBe(false)
      expect(name.split('/').includes('..'), name).toBe(false)
      expect(/^[A-Za-z]:/.test(name), name).toBe(false)
    }
  })

  it('extracts with the system tar without writing outside the target', async () => {
    const result = await packageStandaloneRelease(opts())
    const sandbox = mkdtempSync(join(root, 'extract-'))
    const target = join(sandbox, 'release')
    mkdirSync(target)
    const r = spawnSync('tar', ['-xzf', result.tarballPath, '-C', target, '--no-same-owner'], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)

    // Nothing but the target directory landed in the sandbox.
    expect(readdirSync(sandbox)).toEqual(['release'])
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n)
        const st = lstatSync(p)
        if (st.isSymbolicLink()) {
          const dest = resolve(dir, readlinkSync(p))
          expect(dest.startsWith(`${target}/`), `${p} -> ${dest}`).toBe(true)
          return [p]
        }
        return st.isDirectory() ? walk(p) : [p]
      })
    expect(walk(target).length).toBeGreaterThan(3)
    expect(readFileSync(join(target, 'apps/cms/server.js'), 'utf8')).toContain('server')
    expect(readFileSync(join(target, 'node_modules/quickjs-emscripten/quickjs.wasm')).subarray(0, 4)).toEqual(
      Buffer.from([0, 0x61, 0x73, 0x6d]),
    )
    expect(existsSync(join(target, 'apps/cms/.env.local'))).toBe(false)
    expect(lstatSync(join(target, 'apps/cms/alias.js')).isSymbolicLink()).toBe(true)
  })

  it('reproduces the committed packager golden artifact byte for byte', async () => {
    const v = vectors.deployableVectors[0]
    if (!v) throw new Error('deployableVectors is empty')
    const tree = mkdtempSync(join(root, 'golden-'))
    const sd = join(tree, '.next', 'standalone')
    mkdirSync(join(sd, 'apps', 'cms'), { recursive: true })
    writeFileSync(join(sd, 'apps', 'cms', 'server.js'), 'console.log("fixture")\n')
    writeFileSync(join(sd, 'engine.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))
    writeFileSync(join(sd, '.env.production'), 'FAKE=1\n')
    symlinkSync('server.js', join(sd, 'apps', 'cms', 'alias.js'))
    mkdirSync(join(tree, '.next', 'static'), { recursive: true })
    writeFileSync(join(tree, '.next', 'static', 'chunk.js'), '1\n')
    const result = await packageStandaloneRelease({
      cmsRoot: tree,
      outDir: join(tree, 'out'),
      revision: 61,
      migrationMode: 'none',
      artifactUrl: v.artifactUrl,
      hmacSecret: v.secret,
      now: NOW,
    })
    expect(readFileSync(result.manifestPath, 'utf8')).toBe(v.manifestBody)
    expect(result.hmacSignature).toBe(v.signature)
    expect(result.manifest.sha256).toBe(v.sha256)
    expect(readFileSync(result.tarballPath).toString('base64')).toBe(v.artifactBase64)
  })
})

describe('fail-closed purity (no outputs on any leak)', () => {
  const leaks: Array<[string, (standaloneRel: (rel: string, c?: string) => void) => void]> = [
    ['starters/ (Zone 2)', (s) => s('starters/blog/page.tsx')],
    ['nested apps/cms/starters/', (s) => s('apps/cms/starters/x.json')],
    ['data/cms.db (Zone 3 db)', (s) => s('data/cms.db', 'SQLite format 3')],
    ['cms.db-wal beside the server', (s) => s('apps/cms/cms.db-wal')],
    ['uploads/x.png (Zone 3)', (s) => s('uploads/x.png')],
    ['apps/cms/uploads/x.png (Zone 3)', (s) => s('apps/cms/uploads/x.png')],
    ['.installed marker', (s) => s('apps/cms/.installed')],
  ]

  it.each(leaks)('rejects %s and writes nothing', async (_name, add) => {
    add(standalone)
    await expect(packageStandaloneRelease(opts({ hmacSecret: SECRET }))).rejects.toBeInstanceOf(PackagingError)
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([])
  })

  it('rejects an escaping ../ symlink even with failOnZoneLeak disabled', async () => {
    symlinkSync('../../../../outside', join(cmsRoot, '.next', 'standalone', 'apps', 'cms', 'evil'))
    await expect(packageStandaloneRelease(opts({ failOnZoneLeak: false }))).rejects.toThrow(/escapes the staging root/)
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([])
  })

  it('rejects an absolute symlink target', async () => {
    symlinkSync('/etc/passwd', join(cmsRoot, '.next', 'standalone', 'apps', 'cms', 'abs'))
    await expect(packageStandaloneRelease(opts())).rejects.toBeInstanceOf(PackagingError)
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([])
  })

  it('rejects a file name containing a backslash (Windows-style path smuggling)', async () => {
    standalone('apps\\cms\\server.js')
    await expect(packageStandaloneRelease(opts())).rejects.toThrow(/backslash/)
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([])
  })

  it('failOnZoneLeak=false drops Zone 2/3 entries instead of shipping them', async () => {
    standalone('starters/blog/page.tsx')
    standalone('data/cms.db')
    standalone('uploads/x.png')
    const result = await packageStandaloneRelease(opts({ failOnZoneLeak: false }))
    const listed = tarList(result.tarballPath)
    expect(listed.filter((n) => /^(starters|data|uploads)\//.test(n))).toEqual([])
  })

  it('refuses a bundle without .wasm by default', async () => {
    rmSync(join(cmsRoot, '.next', 'standalone', 'node_modules', 'quickjs-emscripten'), { recursive: true })
    await expect(packageStandaloneRelease(opts())).rejects.toThrow(/wasm/)
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([])
    await expect(packageStandaloneRelease(opts({ requireWasm: false }))).resolves.toBeTruthy()
  })

  it('normalizeTarEntryPath converts Windows separators and rejects unsafe names', () => {
    expect(normalizeTarEntryPath('apps\\cms\\server.js')).toBe('apps/cms/server.js')
    for (const bad of ['C:\\x', 'c:/x', '..\\x', 'a/../b', '/abs', '\\\\unc\\share', 'a\0b']) {
      expect(() => normalizeTarEntryPath(bad), bad).toThrow(PackagingError)
    }
  })
})

describe('coalescing queue feeding the real packager', () => {
  it('turns rev_43 + rev_44 into a single build of rev_44 while rev_42 builds', async () => {
    const built: number[] = []
    let release42: () => void = () => undefined
    const gate42 = new Promise<void>((r) => {
      release42 = r
    })
    const adapter: BuildWorkerAdapter = {
      name: 'packager',
      async runBuild(job) {
        built.push(job.revision)
        if (job.revision === 42) await gate42
        const result = await packageStandaloneRelease(
          opts({
            revision: job.revision,
            outDir: join(root, `out-${job.revision}`),
            artifactUrl: `https://artifacts.example.com/rev_${job.revision}.tar.gz`,
          }),
        )
        return { artifactUrl: result.manifest.artifactUrl, sha256: result.manifest.sha256 }
      },
    }
    const queue = new CoalescingRevisionQueue(adapter)
    const p42 = queue.enqueue(42)
    const p43 = queue.enqueue(43)
    const p44 = queue.enqueue(44)

    expect(await p43).toEqual({ status: 'coalesced', revision: 43, supersededBy: 44 })
    expect(queue.getSnapshot()).toMatchObject({ activeRevision: 42, pendingRevision: 44, latestRevision: 44 })
    release42()
    expect((await p42).status).toBe('completed')
    const r44 = await p44
    expect(r44.status).toBe('completed')
    await queue.waitForIdle()

    expect(built).toEqual([42, 44])
    expect(existsSync(join(root, 'out-43'))).toBe(false)
    const manifest = ReleaseManifestSchema.parse(JSON.parse(readFileSync(join(root, 'out-44', 'release.json'), 'utf8')))
    expect(manifest.revision).toBe(44)
    expect(r44.output?.sha256).toBe(manifest.sha256)
    expect(manifest.sha256).toBe(sha256File(join(root, 'out-44', 'rev_44.tar.gz')))
    // A late rev_43 after rev_44 is stale, never built.
    expect(await queue.enqueue(43)).toEqual({ status: 'stale', revision: 43 })
    expect(built).toEqual([42, 44])
  })
})

describe('SDK HMAC golden vectors (shared with the Go gateway)', () => {
  it('keeps the documented known vector', () => {
    expect(signDeployPayload('{"revision":43}\n', SECRET)).toBe(
      '1df6e6d3b327a6740ecb38ef01a5b29f0f1541cc54d57ec5e78d92bc9661b319',
    )
  })

  it.each(vectors.hmacVectors.map((v) => [v.name, v] as const))('hmac vector %s', async (_n, v) => {
    expect(verifyDeploySignature(v.body, v.signature, v.secret)).toBe(v.expectVerify)
    expect(await verifyDeploySignatureWebCrypto(v.body, v.signature, v.secret)).toBe(v.expectVerify)
    if (v.secret.trim() === '') {
      expect(() => signDeployPayload(v.body, v.secret)).toThrow()
      await expect(signDeployPayloadWebCrypto(v.body, v.secret)).rejects.toThrow()
      return
    }
    const sig = signDeployPayload(v.body, v.secret)
    expect(await signDeployPayloadWebCrypto(v.body, v.secret)).toBe(sig)
    expect(sig === v.signature.toLowerCase()).toBe(v.expectVerify)
  })

  it.each(vectors.manifestVectors.map((v) => [v.name, v] as const))('manifest vector %s', async (_n, v) => {
    const parsed = ReleaseManifestSchema.parse(JSON.parse(v.body))
    expect(`${JSON.stringify(parsed, null, 2)}\n`).toBe(v.body)
    expect(signDeployPayload(v.body, v.secret)).toBe(v.signature)
    expect(await verifyDeploySignatureWebCrypto(v.body, v.signature, v.secret)).toBe(true)
  })

  it('covers all three migration modes', () => {
    expect(new Set(vectors.manifestVectors.map((v) => v.migrationMode))).toEqual(
      new Set(['none', 'expand_safe', 'exclusive_lock']),
    )
  })

  it.each(vectors.invalidManifestVectors.map((v) => [v.name, v] as const))('invalid manifest %s is rejected', (_n, v) => {
    let value: unknown
    try {
      value = JSON.parse(v.body)
    } catch {
      return // malformed JSON is rejected before the schema runs
    }
    expect(ReleaseManifestSchema.safeParse(value).success, v.reason).toBe(false)
  })

  it('the packager deployable vector is a valid, correctly signed manifest', () => {
    const v = vectors.deployableVectors[0]
    if (!v) throw new Error('deployableVectors is empty')
    const m = ReleaseManifestSchema.parse(JSON.parse(v.manifestBody))
    expect(m.sha256).toBe(createHash('sha256').update(Buffer.from(v.artifactBase64, 'base64')).digest('hex'))
    expect(verifyDeploySignature(v.manifestBody, v.signature, v.secret)).toBe(true)
  })
})
