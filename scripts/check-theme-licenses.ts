/**
 * Commercial-license and exact-pinning guard.
 *
 * Scans manifests, installed packages, the lockfile and source imports.
 * Fails closed: any violation exits 1. `TEST_SCAN_DIR` overrides the scan root.
 * No network, no `glob` package.
 */
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type ViolationCode =
  | 'CARET_RANGE'
  | 'INVALID_WORKSPACE_DEP'
  | 'FORBIDDEN_LICENSE'
  | 'FORBIDDEN_IMPORT'
  | 'HEAVY_ANIMATION'
  | 'BUILD_TOOL_IN_RUNTIME'
  | 'FLOATING_TAG'

export interface Violation {
  code: ViolationCode
  subject: string
  detail: string
}

const ALLOWED_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'CC0-1.0',
  '0BSD',
  'Unlicense',
  'BlueOak-1.0.0',
  // Extended permissive set for transitive packages.
  'BSD-1-Clause',
  'Zlib',
  'Python-2.0',
  'CC-BY-4.0',
  'CC-BY-3.0',
  'WTFPL',
  'MIT-CMU',
])

/**
 * First-party AGPL licence. Allowed only on this repo's own root, `apps/*` and `packages/*` manifests, never on
 * starters, installed packages or lockfile entries, so a third-party GPL/AGPL dependency or theme still fails.
 */
const FIRST_PARTY_LICENSES = new Set(['AGPL-3.0', 'AGPL-3.0-only'])

/**
 * Reviewed exceptions for installed packages, keyed by exact package name.
 * The reported license must equal the recorded one (`null` means the manifest has no
 * license field), so a changed license or any other package still fails.
 */
export const LICENSE_EXCEPTIONS: Readonly<Record<string, string | null>> = {
  'parse-cache-control': 'BSD',
  lightningcss: 'MPL-2.0',
  'lightningcss-linux-x64-gnu': 'MPL-2.0',
  'lightningcss-linux-x64-musl': 'MPL-2.0',
  'axe-core': 'MPL-2.0',
  '@axe-core/playwright': 'MPL-2.0',
  '@img/sharp-libvips-linux-x64': 'LGPL-3.0-or-later',
  '@img/sharp-libvips-linuxmusl-x64': 'LGPL-3.0-or-later',
  '@puckeditor/plugin-ai': null,
  '@puckeditor/cloud-client': null,
  '@getbrevo/brevo': null,
}

/** Libraries banned from manifests, installed packages and the lockfile (exact name match). */
const FORBIDDEN_PACKAGES = new Set(['motion', 'framer-motion', 'lottie-web', 'three'])

/** Import specifiers banned in production sources. */
const FORBIDDEN_IMPORTS: Array<{ test: (spec: string) => boolean; code: ViolationCode }> = [
  ...[...FORBIDDEN_PACKAGES].map((name) => ({
    test: (spec: string) => spec === name || spec.startsWith(`${name}/`),
    code: 'HEAVY_ANIMATION' as ViolationCode,
  })),
  ...['@tailark-oss/quartz', 'coss-ui'].map((name) => ({
    test: (spec: string) => spec === name || spec.startsWith(`${name}/`),
    code: 'FORBIDDEN_IMPORT' as ViolationCode,
  })),
  { test: (spec) => /^@mastra\/[^/]+(?:\/.+)?\/ee(?:\/|$)/.test(spec), code: 'FORBIDDEN_IMPORT' },
  { test: (spec) => /^@payloadcms\/[^/]*-enterprise(?:\/|$)/.test(spec), code: 'FORBIDDEN_IMPORT' },
]

/** An unpinned CLI tag such as `shadcn@latest` (scoped `@next/...` packages are not tags). */
const FLOATING_TAG_RE = /[\w.-]@(?:latest|next|canary)(?![\w/-])/

const BUILD_TOOLS = ['esbuild', 'tsx', 'tailwindcss-cli', '@tailwindcss/cli', 'webpack', 'vite', 'rollup']
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/* ------------------------------ SPDX parsing ------------------------------ */

/** Evaluates an SPDX expression (`AND` binds tighter than `OR`). Malformed input is `false`. */
export function evaluateSpdx(expression: string): boolean {
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? []
  let pos = 0
  let failed = false

  const parseOr = (): boolean => {
    let value = parseAnd()
    while (tokens[pos] === 'OR') {
      pos++
      const rhs = parseAnd()
      value = value || rhs
    }
    return value
  }
  const parseAnd = (): boolean => {
    let value = parseAtom()
    while (tokens[pos] === 'AND') {
      pos++
      const rhs = parseAtom()
      value = value && rhs
    }
    return value
  }
  const parseAtom = (): boolean => {
    const token = tokens[pos]
    if (token === undefined || token === ')' || token === 'AND' || token === 'OR') {
      failed = true
      return false
    }
    pos++
    if (token === '(') {
      const inner = parseOr()
      if (tokens[pos] !== ')') {
        failed = true
        return false
      }
      pos++
      return inner
    }
    return ALLOWED_LICENSES.has(token)
  }

  if (tokens.length === 0) return false
  const result = parseOr()
  if (failed || pos !== tokens.length) return false
  return result
}

function licenseOf(manifest: Record<string, unknown>): string | undefined {
  const { license, licenses } = manifest
  if (typeof license === 'string') return license
  if (license && typeof license === 'object' && typeof (license as { type?: unknown }).type === 'string') {
    return (license as { type: string }).type
  }
  if (Array.isArray(licenses) && licenses.length > 0) {
    const types = licenses.map((l) => (l && typeof l === 'object' ? (l as { type?: unknown }).type : undefined))
    if (types.every((t): t is string => typeof t === 'string')) return types.join(' OR ')
  }
  return undefined
}

/* -------------------------------- scanning -------------------------------- */

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function glob(root: string, pattern: string): string[] {
  return globSync(pattern, { cwd: root }).map((p) => join(root, p))
}

export function scan(root: string): Violation[] {
  const violations: Violation[] = []
  const rel = (file: string): string => relative(root, file).split('\\').join('/') || '.'
  const add = (code: ViolationCode, subject: string, detail: string): void => {
    violations.push({ code, subject, detail })
  }

  const manifestFiles = [
    join(root, 'package.json'),
    ...glob(root, 'apps/*/package.json'),
    ...glob(root, 'packages/*/package.json'),
    ...glob(root, 'starters/*/package.json'),
  ].filter((f) => existsSync(f))

  const workspaceNames = new Set<string>()
  for (const file of [...glob(root, 'apps/*/package.json'), ...glob(root, 'packages/*/package.json')]) {
    const name = readJson(file)?.name
    if (typeof name === 'string') workspaceNames.add(name)
  }

  // 1. Direct manifests: pins, workspace links, build tools, licenses.
  for (const file of manifestFiles) {
    const manifest = readJson(file)
    if (!manifest) {
      add('FORBIDDEN_LICENSE', rel(file), 'manifest is not valid JSON')
      continue
    }
    const isCms = rel(file) === 'apps/cms/package.json'

    for (const field of DEP_FIELDS) {
      const deps = manifest[field]
      if (!deps || typeof deps !== 'object') continue
      for (const [name, rawSpec] of Object.entries(deps as Record<string, unknown>)) {
        const spec = String(rawSpec)
        if (FORBIDDEN_PACKAGES.has(name)) add('HEAVY_ANIMATION', `${rel(file)}:${name}`, 'forbidden library')
        if (spec === 'workspace:*') {
          if (!workspaceNames.has(name)) add('INVALID_WORKSPACE_DEP', `${rel(file)}:${name}`, 'workspace:* on an unknown package')
        } else if (spec.startsWith('workspace:')) {
          add('INVALID_WORKSPACE_DEP', `${rel(file)}:${name}`, `${spec} (only workspace:* is allowed)`)
        } else if (!EXACT_VERSION.test(spec) && !/^npm:.+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(spec)) {
          add('CARET_RANGE', `${rel(file)}:${name}`, `${spec} is not an exact version`)
        }
      }
    }

    const scripts = manifest.scripts
    if (scripts && typeof scripts === 'object') {
      for (const [key, cmd] of Object.entries(scripts as Record<string, unknown>)) {
        if (typeof cmd === 'string' && FLOATING_TAG_RE.test(cmd)) {
          add('FLOATING_TAG', `${rel(file)}:scripts.${key}`, 'unpinned @latest/@next/@canary tag')
        }
      }
    }

    if (isCms) {
      const runtime = (manifest.dependencies ?? {}) as Record<string, unknown>
      for (const tool of BUILD_TOOLS) {
        if (tool in runtime) add('BUILD_TOOL_IN_RUNTIME', `${rel(file)}:${tool}`, 'build tool in apps/cms dependencies')
      }
    }

    const license = licenseOf(manifest)
    const firstParty = !rel(file).startsWith('starters/') && license !== undefined && FIRST_PARTY_LICENSES.has(license.trim())
    if (!firstParty && (license === undefined || license.trim() === '' || !evaluateSpdx(license))) {
      add('FORBIDDEN_LICENSE', rel(file), `license ${license === undefined ? 'is missing' : `"${license}" is not allowed`}`)
    }
  }

  // 2. Installed packages (flat and pnpm virtual store).
  const seen = new Set<string>()
  const installed = [
    ...glob(root, 'node_modules/*/package.json'),
    ...glob(root, 'node_modules/@*/*/package.json'),
    ...glob(root, 'node_modules/.pnpm/*/node_modules/*/package.json'),
    ...glob(root, 'node_modules/.pnpm/*/node_modules/@*/*/package.json'),
  ]
  for (const file of installed) {
    let real: string
    try {
      real = realpathSync(file)
    } catch {
      continue
    }
    if (seen.has(real)) continue
    seen.add(real)
    const manifest = readJson(real)
    if (!manifest) continue
    const name = typeof manifest.name === 'string' ? manifest.name : rel(file)
    // Workspace links are covered by the direct-manifest scan.
    if (workspaceNames.has(name)) continue
    if (FORBIDDEN_PACKAGES.has(name)) add('HEAVY_ANIMATION', `node_modules:${name}`, 'forbidden library installed')
    const license = licenseOf(manifest)
    if (name in LICENSE_EXCEPTIONS && LICENSE_EXCEPTIONS[name] === (license ?? null)) continue
    if (license === undefined || license.trim() === '' || !evaluateSpdx(license)) {
      add('FORBIDDEN_LICENSE', `node_modules:${name}`, `license ${license === undefined ? 'is missing' : `"${license}" is not allowed`}`)
    }
  }

  // 3. Lockfile entries that declare a `license:` key.
  const lockFile = join(root, 'pnpm-lock.yaml')
  if (existsSync(lockFile)) {
    let current = ''
    let inPackages = false
    for (const line of readFileSync(lockFile, 'utf8').split('\n')) {
      if (/^\S/.test(line)) inPackages = line.startsWith('packages:') || line.startsWith('snapshots:')
      if (!inPackages) continue
      const key = /^ {2}(?:'([^']+)'|"([^"]+)"|([^\s:'"][^\s]*)):\s*$/.exec(line)
      if (key) {
        current = key[1] ?? key[2] ?? key[3] ?? ''
        const pkgName = /^(@?[^@]+)@/.exec(current)?.[1] ?? current
        if (FORBIDDEN_PACKAGES.has(pkgName)) add('HEAVY_ANIMATION', `pnpm-lock.yaml:${current}`, 'forbidden library')
      }
      const lic = /^ {4}license:\s*(.*)$/.exec(line)
      if (lic) {
        const value = (lic[1] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2')
        if (value === '' || !evaluateSpdx(value)) add('FORBIDDEN_LICENSE', `pnpm-lock.yaml:${current}`, `license "${value}" is not allowed`)
      }
    }
  }

  // 4. Forbidden imports in source.
  const skipDir = /(?:^|\/)(?:node_modules|dist|\.next|tests)\//
  const skipFile = /(?:\.d\.ts|\.test\.[^/]+|\.spec\.[^/]+)$/
  const importRe = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g
  for (const base of ['apps', 'packages', 'starters']) {
    if (!existsSync(join(root, base))) continue
    for (const file of glob(root, `${base}/**/*`)) {
      const r = rel(file)
      if (!SOURCE_EXT.test(r) || skipDir.test(`${r}`) || skipFile.test(r)) continue
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      if (FLOATING_TAG_RE.test(text)) add('FLOATING_TAG', r, 'unpinned @latest/@next/@canary tag')
      for (const match of text.matchAll(importRe)) {
        const spec = match[2] ?? ''
        for (const rule of FORBIDDEN_IMPORTS) {
          if (rule.test(spec)) add(rule.code, r, `imports ${spec}`)
        }
      }
    }
  }

  return violations
}

/* ----------------------------------- main ---------------------------------- */

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url))
  const root = process.env.TEST_SCAN_DIR ? resolve(process.env.TEST_SCAN_DIR) : resolve(here, '..')
  const violations = scan(root)

  for (const v of violations) console.error(`[${v.code}] ${v.subject}: ${v.detail}`)

  const counts = new Map<string, number>()
  for (const v of violations) counts.set(v.code, (counts.get(v.code) ?? 0) + 1)
  const summary = [...counts].map(([code, n]) => `${code}=${n}`).join(' ')
  console.log(`check-theme-licenses: ${violations.length} violation(s)${summary ? ` (${summary})` : ''}`)
  process.exit(violations.length === 0 ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
