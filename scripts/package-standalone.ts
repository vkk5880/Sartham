/**
 * 3-zone pure standalone artifact packager.
 *
 * Turns `<cmsRoot>/.next/standalone` into `rev_<N>.tar.gz` plus `release.json`
 * (and optionally `release.hmac`). Fails closed: any violation throws and no
 * output file is written.
 *
 * Only `node:*` built-ins and the SDK manifest contract (relative path) are
 * imported: `/scripts` cannot resolve `tar`, `zod` or `@sartham/sdk`. The ustar
 * and PAX writer below is therefore dependency-free.
 *
 * Usage: tsx scripts/package-standalone.ts --revision <N> --artifact-url <uri> [flags]
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGzip } from 'node:zlib'
import {
  MIGRATION_MODES,
  ReleaseManifestSchema,
  signDeployPayload,
  type MigrationMode,
  type ReleaseManifest,
} from '../packages/sdk/src/deploy/releaseManifest'

export const SERVER_JS_RELATIVE = 'apps/cms/server.js'

/** Limits enforced by the Go deployer (`deployer.go`). */
export const MAX_ENTRIES = 200_000
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
export const MAX_FILE_BYTES = 128 * 1024 * 1024

export interface PackageStandaloneOptions {
  cmsRoot: string
  outDir: string
  revision: number
  migrationMode: MigrationMode
  artifactUrl: string
  requireWasm?: boolean
  failOnZoneLeak?: boolean
  hmacSecret?: string
  now?: Date
}

export interface PackageStandaloneResult {
  tarballPath: string
  manifestPath: string
  manifest: ReleaseManifest
  sizeBytes: number
  entryCount: number
  wasmFiles: string[]
  strippedPaths: string[]
  hmacSignature?: string
}

/** Thrown for every fail-closed condition; `violations` lists each offending path. */
export class PackagingError extends Error {
  readonly violations: string[]
  constructor(message: string, violations: string[] = []) {
    super(violations.length > 0 ? `${message}\n${violations.map((v) => `  - ${v}`).join('\n')}` : message)
    this.name = 'PackagingError'
    this.violations = violations
  }
}

/* ------------------------------------------------------------------ paths */

/** Converts a raw entry name to a POSIX relative name, or throws on anything unsafe. */
export function normalizeTarEntryPath(raw: string): string {
  if (typeof raw !== 'string' || raw === '') throw new PackagingError('empty tar entry path')
  if (raw.includes('\0')) throw new PackagingError('NUL byte in tar entry path')
  let name = raw.replaceAll('\\', '/')
  if (/^[A-Za-z]:/.test(name)) throw new PackagingError(`drive-letter tar entry path: ${raw}`)
  if (name.startsWith('/')) throw new PackagingError(`absolute tar entry path: ${raw}`)
  while (name.startsWith('./')) name = name.slice(2)
  if (name === '' || name === '.') throw new PackagingError(`empty tar entry path: ${raw}`)
  if (name.split('/').includes('..')) throw new PackagingError(`parent reference in tar entry path: ${raw}`)
  return name
}

/* ------------------------------------------------------------- scanning */

type Kind = 'zone' | 'unsafe'
interface Finding {
  kind: Kind
  path: string
  reason: string
}

const ZONE2_DIRS = new Set(['starters', 'spikes', 'scratch', 'data'])
const ZONE3_ROOT_DIRS = new Set(['uploads', 'themes', 'plugins', 'telemetry'])

function isEnvName(name: string): boolean {
  return name.startsWith('.env')
}

function isZone3DbName(name: string): boolean {
  return (
    name.startsWith('cms.db') ||
    name.endsWith('.sqlite') ||
    name.endsWith('.sqlite-wal') ||
    name.endsWith('.sqlite-shm') ||
    name.startsWith('.installed') ||
    name === '.setup-token'
  )
}

/** Lexical containment check of a symlink target, as the Go deployer does. */
function symlinkProblem(relPath: string, target: string): string | null {
  if (target === '' || target.includes('\0') || target.includes('\\') || target.startsWith('/')) {
    return 'symlink target is absolute or malformed'
  }
  const resolved = posix.join(posix.dirname(relPath), target)
  if (resolved === '..' || resolved.startsWith('../')) return 'symlink target escapes the staging root'
  return null
}

function analyze(root: string): Finding[] {
  const findings: Finding[] = []
  const walk = (dirRel: string, inNodeModules: boolean): void => {
    const abs = dirRel === '' ? root : join(root, dirRel)
    for (const name of readdirSync(abs).sort()) {
      const rel = dirRel === '' ? name : `${dirRel}/${name}`
      if (name.includes('\\') || name.includes('\0')) {
        findings.push({ kind: 'unsafe', path: rel, reason: 'entry name contains a backslash or NUL' })
        continue
      }
      if (isEnvName(name)) continue // stripped, not a violation
      const st = lstatSync(join(root, rel))
      if (st.isSymbolicLink()) {
        const problem = symlinkProblem(rel, readlinkSync(join(root, rel)))
        if (problem) findings.push({ kind: 'unsafe', path: rel, reason: problem })
        continue
      }
      if (!st.isDirectory() && !st.isFile()) {
        findings.push({ kind: 'unsafe', path: rel, reason: 'device, FIFO or socket entry' })
        continue
      }
      if (st.isFile() && st.nlink > 1) {
        findings.push({ kind: 'unsafe', path: rel, reason: 'hard link' })
        continue
      }
      if (!inNodeModules) {
        if (isZone3DbName(name)) {
          findings.push({ kind: 'zone', path: rel, reason: 'Zone 3 database or install marker' })
          continue
        }
        if (st.isDirectory()) {
          if (ZONE2_DIRS.has(name)) {
            findings.push({ kind: 'zone', path: `${rel}/`, reason: `Zone 2 directory "${name}"` })
            continue
          }
          if (ZONE3_ROOT_DIRS.has(name) && (rel === name || rel === `apps/cms/${name}`)) {
            findings.push({ kind: 'zone', path: `${rel}/`, reason: `Zone 3 directory "${name}"` })
            continue
          }
        }
      }
      if (st.isDirectory()) walk(rel, inNodeModules || name === 'node_modules')
    }
  }
  walk('', false)
  return findings
}

/** Returns one violation string per offending path in the staging tree (empty when pure). */
export async function scanBundlePurity(stagingRoot: string): Promise<string[]> {
  return analyze(resolve(stagingRoot)).map((f) => `${f.path}: ${f.reason}`)
}

/* --------------------------------------------------------------- staging */

/**
 * Copies `src` into `dst`, skipping every `.env*` name. Returns the stripped relative
 * paths and source-only problems (hard links, devices) that the staging copy hides.
 */
function stageCopy(src: string, dst: string, prefix: string, stripped: string[], problems: string[]): void {
  mkdirSync(dst, { recursive: true })
  for (const name of readdirSync(src).sort()) {
    const rel = prefix === '' ? name : `${prefix}/${name}`
    if (isEnvName(name)) {
      stripped.push(rel)
      continue
    }
    const from = join(src, name)
    const to = join(dst, name)
    const st = lstatSync(from)
    if (st.isSymbolicLink()) {
      rmSync(to, { recursive: true, force: true })
      symlinkSync(readlinkSync(from), to)
    } else if (st.isDirectory()) {
      stageCopy(from, to, rel, stripped, problems)
    } else if (st.isFile()) {
      if (st.nlink > 1) problems.push(`${rel}: hard link`)
      rmSync(to, { recursive: true, force: true })
      copyFileSync(from, to)
      chmodSync(to, st.mode & 0o777)
    } else {
      problems.push(`${rel}: device, FIFO or socket entry`)
    }
  }
}

/* ------------------------------------------------------------- tar writer */

interface Entry {
  name: string // POSIX, directories end with '/'
  type: 'file' | 'dir' | 'symlink'
  abs: string
  size: number
  mode: number
  linkTarget?: string
}

function collectEntries(root: string, skip: ReadonlySet<string>): Entry[] {
  const entries: Entry[] = []
  const walk = (dirRel: string): void => {
    const abs = dirRel === '' ? root : join(root, dirRel)
    for (const name of readdirSync(abs)) {
      const rel = dirRel === '' ? name : `${dirRel}/${name}`
      if (isEnvName(name) || skip.has(rel)) continue
      const full = join(root, rel)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        const target = readlinkSync(full)
        entries.push({
          name: normalizeTarEntryPath(rel),
          type: 'symlink',
          abs: full,
          size: 0,
          mode: 0o755,
          linkTarget: target,
        })
      } else if (st.isDirectory()) {
        entries.push({ name: `${normalizeTarEntryPath(rel)}/`, type: 'dir', abs: full, size: 0, mode: 0o755 })
        walk(rel)
      } else if (st.isFile()) {
        if (st.size > MAX_FILE_BYTES) {
          throw new PackagingError(`file exceeds ${MAX_FILE_BYTES} bytes`, [`${rel}: ${st.size} bytes`])
        }
        entries.push({
          name: normalizeTarEntryPath(rel),
          type: 'file',
          abs: full,
          size: st.size,
          mode: (st.mode & 0o111) !== 0 ? 0o755 : 0o644,
        })
      } else {
        throw new PackagingError('unsupported entry type', [rel])
      }
    }
  }
  walk('')
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
  return entries
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`)
  let len = body.length + String(body.length).length
  if (String(len).length !== String(body.length).length) len = body.length + String(len).length
  return Buffer.concat([Buffer.from(String(len)), body])
}

function header(opts: {
  name: string
  mode: number
  size: number
  mtime: number
  typeflag: string
  linkname?: string
}): Buffer {
  const block = Buffer.alloc(512)
  block.write(opts.name.slice(0, 100), 0, 100, 'utf8')
  block.write(octal(opts.mode, 8), 100, 8, 'ascii')
  block.write(octal(0, 8), 108, 8, 'ascii')
  block.write(octal(0, 8), 116, 8, 'ascii')
  block.write(octal(opts.size, 12), 124, 12, 'ascii')
  block.write(octal(opts.mtime, 12), 136, 12, 'ascii')
  block.write('        ', 148, 8, 'ascii')
  block.write(opts.typeflag, 156, 1, 'ascii')
  if (opts.linkname) block.write(opts.linkname.slice(0, 100), 157, 100, 'utf8')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

function padTo512(data: Buffer): Buffer {
  const rem = data.length % 512
  return rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem)])
}

function needsPax(value: string): boolean {
  return Buffer.byteLength(value) > 100 || /[^\x00-\x7f]/.test(value)
}

function* tarChunks(entries: Entry[], mtime: number): Generator<Buffer> {
  for (const entry of entries) {
    const records: Buffer[] = []
    if (needsPax(entry.name)) records.push(paxRecord('path', entry.name))
    if (entry.linkTarget !== undefined && needsPax(entry.linkTarget)) {
      records.push(paxRecord('linkpath', entry.linkTarget))
    }
    if (records.length > 0) {
      const data = Buffer.concat(records)
      const base = posix.basename(entry.name.replace(/\/$/, '')).slice(0, 40)
      yield header({ name: `PaxHeaders/${base}`, mode: 0o644, size: data.length, mtime, typeflag: 'x' })
      yield padTo512(data)
    }
    if (entry.type === 'dir') {
      yield header({ name: entry.name, mode: entry.mode, size: 0, mtime, typeflag: '5' })
    } else if (entry.type === 'symlink') {
      yield header({
        name: entry.name,
        mode: entry.mode,
        size: 0,
        mtime,
        typeflag: '2',
        linkname: entry.linkTarget,
      })
    } else {
      const data = readFileSync(entry.abs)
      if (data.length !== entry.size) throw new PackagingError('file changed while packaging', [entry.name])
      yield header({ name: entry.name, mode: entry.mode, size: data.length, mtime, typeflag: '0' })
      if (data.length > 0) yield padTo512(data)
    }
  }
  yield Buffer.alloc(1024)
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/* -------------------------------------------------------------- packager */

function findWasm(entries: Entry[]): string[] {
  return entries
    .filter((e) => e.type === 'file' && e.name.toLowerCase().endsWith('.wasm'))
    .map((e) => e.name)
}

function assertUsable(options: PackageStandaloneOptions): { createdAt: string; mtime: number } {
  const now = options.now ?? new Date()
  if (Number.isNaN(now.getTime())) throw new PackagingError('invalid "now" date')
  const createdAt = now.toISOString()
  // Fail fast on a bad revision, mode or URL with a placeholder digest.
  const probe = ReleaseManifestSchema.safeParse({
    revision: options.revision,
    sha256: '0'.repeat(64),
    migrationMode: options.migrationMode,
    artifactUrl: options.artifactUrl,
    createdAt,
  })
  if (!probe.success) {
    throw new PackagingError(
      'invalid release options',
      probe.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`),
    )
  }
  return { createdAt, mtime: Math.max(0, Math.floor(now.getTime() / 1000)) }
}

export async function packageStandaloneRelease(options: PackageStandaloneOptions): Promise<PackageStandaloneResult> {
  const requireWasm = options.requireWasm ?? true
  const failOnZoneLeak = options.failOnZoneLeak ?? true
  const { createdAt, mtime } = assertUsable(options)

  const cmsRoot = resolve(options.cmsRoot)
  const outDir = resolve(options.outDir)
  const standaloneDir = join(cmsRoot, '.next', 'standalone')
  const staticDir = join(cmsRoot, '.next', 'static')
  const publicDir = join(cmsRoot, 'public')
  if (!existsSync(standaloneDir) || !statSync(standaloneDir).isDirectory()) {
    throw new PackagingError(`standalone build output not found: ${standaloneDir}`)
  }
  if (!existsSync(staticDir) || !statSync(staticDir).isDirectory()) {
    throw new PackagingError(`static build output not found: ${staticDir}`)
  }

  const work = mkdtempSync(join(tmpdir(), 'sartham-package-'))
  const written: string[] = []
  try {
    const staging = join(work, 'stage')
    const stripped: string[] = []
    const problems: string[] = []
    stageCopy(standaloneDir, staging, '', stripped, problems)
    if (existsSync(publicDir) && statSync(publicDir).isDirectory()) {
      stageCopy(publicDir, join(staging, 'apps', 'cms', 'public'), 'apps/cms/public', stripped, problems)
    }
    stageCopy(staticDir, join(staging, 'apps', 'cms', '.next', 'static'), 'apps/cms/.next/static', stripped, problems)

    if (!existsSync(join(staging, SERVER_JS_RELATIVE))) {
      throw new PackagingError(`${SERVER_JS_RELATIVE} is missing from the standalone output`)
    }

    const findings = analyze(staging)
    const fatal = [
      ...problems,
      ...findings
        .filter((f) => f.kind === 'unsafe' || failOnZoneLeak)
        .map((f) => `${f.path}: ${f.reason}`),
    ]
    if (fatal.length > 0) throw new PackagingError('bundle purity violations, nothing written', fatal)
    const skip = new Set(findings.filter((f) => f.kind === 'zone').map((f) => f.path.replace(/\/$/, '')))

    const entries = collectEntries(staging, skip)
    if (entries.length > MAX_ENTRIES) {
      throw new PackagingError(`archive has ${entries.length} entries, limit is ${MAX_ENTRIES}`)
    }
    const wasmFiles = findWasm(entries)
    if (requireWasm && wasmFiles.length === 0) {
      throw new PackagingError('no .wasm file found in the standalone bundle (use --no-require-wasm to allow)')
    }

    const tmpTar = join(work, `rev_${options.revision}.tar.gz`)
    await pipeline(Readable.from(tarChunks(entries, mtime), { objectMode: false }), createGzip(), createWriteStream(tmpTar))
    const sizeBytes = statSync(tmpTar).size
    if (sizeBytes > MAX_ARCHIVE_BYTES) {
      throw new PackagingError(`archive is ${sizeBytes} bytes, limit is ${MAX_ARCHIVE_BYTES}`)
    }

    const manifest = ReleaseManifestSchema.parse({
      revision: options.revision,
      sha256: await sha256File(tmpTar),
      migrationMode: options.migrationMode,
      artifactUrl: options.artifactUrl,
      createdAt,
    })
    const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`
    const secret = options.hmacSecret
    const hmacSignature = secret !== undefined && secret.trim() !== '' ? signDeployPayload(manifestBytes, secret) : undefined

    mkdirSync(outDir, { recursive: true })
    const tarballPath = join(outDir, `rev_${options.revision}.tar.gz`)
    const manifestPath = join(outDir, 'release.json')
    const hmacPath = join(outDir, 'release.hmac')
    written.push(tarballPath)
    copyFileSync(tmpTar, tarballPath)
    written.push(manifestPath)
    writeFileSync(manifestPath, manifestBytes)
    if (hmacSignature) {
      written.push(hmacPath)
      writeFileSync(hmacPath, `${hmacSignature}\n`)
    } else {
      rmSync(hmacPath, { force: true }) // never leave a stale signature next to a new manifest
    }

    return {
      tarballPath,
      manifestPath,
      manifest,
      sizeBytes,
      entryCount: entries.length,
      wasmFiles,
      strippedPaths: [...stripped].sort(),
      ...(hmacSignature ? { hmacSignature } : {}),
    }
  } catch (error) {
    for (const file of written) rmSync(file, { force: true })
    throw error
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/* ------------------------------------------------------------------- CLI */

const USAGE = `Usage: tsx scripts/package-standalone.ts --revision <N> --artifact-url <uri> [options]

Options:
  --revision <N>             positive integer release revision (required)
  --artifact-url <uri>       https URL (http only on loopback) where rev_<N>.tar.gz is hosted (required)
  --migration-mode <mode>    none | expand_safe | exclusive_lock (default: none)
  --cms-root <path>          CMS app root (default: <repo>/apps/cms)
  --out-dir <path>           output directory (default: <repo>/dist/release)
  --hmac-secret <secret>     sign release.json (else DEPLOY_HMAC_SECRET, else GATEWAY_HMAC_SECRET)
  --require-wasm             fail when the bundle has no .wasm file (default)
  --no-require-wasm          allow a bundle without .wasm files
  --help                     print this message

Writes rev_<N>.tar.gz, release.json and, when a secret is available, release.hmac.
Exit codes: 0 success, 1 packaging failure, 2 usage error.
`

class UsageError extends Error {}

const VALUE_FLAGS = new Set([
  '--revision',
  '--artifact-url',
  '--migration-mode',
  '--cms-root',
  '--out-dir',
  '--hmac-secret',
])

function parseArgs(argv: string[]): { values: Map<string, string>; requireWasm: boolean; help: boolean } {
  const values = new Map<string, string>()
  let requireWasm = true
  let help = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    const eq = arg.indexOf('=')
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg
    if (flag === '--help' || flag === '-h') help = true
    else if (flag === '--require-wasm') requireWasm = true
    else if (flag === '--no-require-wasm') requireWasm = false
    else if (VALUE_FLAGS.has(flag)) {
      let value: string | undefined
      if (arg.startsWith('--') && eq > 0) value = arg.slice(eq + 1)
      else {
        value = argv[i + 1]
        i += 1
      }
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) {
        throw new UsageError(`missing value for ${flag}`)
      }
      values.set(flag, value)
    } else throw new UsageError(`unknown argument: ${flag}`)
  }
  return { values, requireWasm, help }
}

/** Runs the CLI and returns the exit code (0 ok, 2 usage, 1 failure). `argv` excludes node and the script. */
export async function runCli(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  let options: PackageStandaloneOptions
  try {
    parsed = parseArgs(argv)
    if (parsed.help) {
      console.log(USAGE)
      return 0
    }
    const revisionRaw = parsed.values.get('--revision')
    if (revisionRaw === undefined) throw new UsageError('--revision is required')
    if (!/^[1-9][0-9]*$/.test(revisionRaw) || !Number.isSafeInteger(Number(revisionRaw))) {
      throw new UsageError('--revision must be a positive integer without leading zeros')
    }
    const artifactUrl = parsed.values.get('--artifact-url')
    if (artifactUrl === undefined) throw new UsageError('--artifact-url is required')
    const mode = parsed.values.get('--migration-mode') ?? 'none'
    if (!(MIGRATION_MODES as readonly string[]).includes(mode)) {
      throw new UsageError(`--migration-mode must be one of ${MIGRATION_MODES.join(', ')}`)
    }
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const secret = [parsed.values.get('--hmac-secret'), env.DEPLOY_HMAC_SECRET, env.GATEWAY_HMAC_SECRET].find(
      (s) => s !== undefined && s.trim() !== '',
    )
    options = {
      cmsRoot: resolve(parsed.values.get('--cms-root') ?? join(repoRoot, 'apps', 'cms')),
      outDir: resolve(parsed.values.get('--out-dir') ?? join(repoRoot, 'dist', 'release')),
      revision: Number(revisionRaw),
      migrationMode: mode as MigrationMode,
      artifactUrl,
      requireWasm: parsed.requireWasm,
      ...(secret !== undefined ? { hmacSecret: secret } : {}),
    }
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`package-standalone: ${error.message}\n`)
      console.error(USAGE)
      return 2
    }
    throw error
  }

  try {
    const result = await packageStandaloneRelease(options)
    console.log(`package-standalone: wrote ${result.tarballPath}`)
    console.log(`package-standalone: wrote ${result.manifestPath}`)
    if (result.hmacSignature) console.log(`package-standalone: wrote ${join(dirname(result.manifestPath), 'release.hmac')}`)
    console.log(
      `package-standalone: sha256=${result.manifest.sha256} size=${result.sizeBytes} entries=${result.entryCount} wasm=${result.wasmFiles.length} stripped=${result.strippedPaths.length}`,
    )
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`package-standalone: failed: ${message}`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code
  })
}
