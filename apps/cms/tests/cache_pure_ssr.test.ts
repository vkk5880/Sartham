/**
 * Cache-pure public SSR static audit (Task 2D.4.4, Requirements 13.1 to 13.5, 13.9).
 * Pure source scans: comments are stripped before every pattern check.
 */
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const CMS_ROOT = path.resolve(__dirname, '..')
const SRC = path.join(CMS_ROOT, 'src')
const FRONTEND = path.join(SRC, 'app/(frontend)')
const THEME = path.join(SRC, 'themes/editorial-newsroom')
const TESTS = path.join(CMS_ROOT, 'tests')

const read = (file: string) => fs.readFileSync(file, 'utf8')

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

const isCode = (file: string) => /\.(ts|tsx)$/.test(file)

/** Removes block and line comments while leaving string and template literals intact. */
function stripComments(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const c = source[i]
    const n = source[i + 1]
    if (c === '/' && n === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
    } else if (c === '/' && n === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
    } else if (c === '"' || c === "'" || c === '`') {
      const quote = c
      out += c
      i += 1
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          out += source[i]
          i += 1
        }
        out += source[i] ?? ''
        i += 1
      }
      out += quote
      i += 1
    } else {
      out += c
      i += 1
    }
  }
  return out
}

const code = (file: string) => stripComments(read(file))

function importSpecifiers(source: string): string[] {
  const specs: string[] = []
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) for (const m of source.matchAll(re)) specs.push(m[1])
  return specs
}

function resolveLocal(fromFile: string, spec: string): string | null {
  let base: string
  if (spec.startsWith('@/')) base = path.join(SRC, spec.slice(2))
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec)
  else return null
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null
}

const norm = (file: string) => file.split(path.sep).join('/')

describe('editorial-newsroom barrel (Req 13.1)', () => {
  const barrelPath = path.join(THEME, 'index.ts')
  const barrel = code(barrelPath)
  const exported = new Set<string>()
  for (const m of barrel.matchAll(/export\s+(type\s+)?\{([^}]*)\}\s*from/g)) {
    for (const part of m[2].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name) exported.add(name)
    }
  }

  it('has no export-star and no direct declarations', () => {
    expect(barrel).not.toMatch(/export\s*\*/)
    expect(barrel).not.toMatch(/export\s+(const|function|class|let|var|default)\b/)
  })

  it('exports the manifest, the 6 templates, the partials and THEME_MODE_STORAGE_KEY by name', () => {
    const required = [
      'editorialNewsroomManifest',
      'Home',
      'PostLayout',
      'PostBanner',
      'PostSimple',
      'BlogIndex',
      'Archive',
      'Header',
      'MobileDrawer',
      'Footer',
      'ThemeToggle',
      'THEME_MODE_STORAGE_KEY',
      'SearchTrigger',
      'SkipToContent',
      'ArticleCard',
      'AuthorCard',
      'PostHero',
      'ReadingProgress',
      'NewsletterCallout',
      'PaywallCTA',
      'RelatedPosts',
    ]
    for (const name of required) expect(exported.has(name), name).toBe(true)
  })

  it('exports prop and variant types for the partials and templates', () => {
    for (const name of [
      'HeaderProps',
      'FooterProps',
      'ArticleCardProps',
      'ArticleCardVariant',
      'PostHeroProps',
      'PostHeroVariant',
      'HomeProps',
      'BlogIndexProps',
      'ArchiveTemplateProps',
      'PostTemplateProps',
    ]) {
      expect(exported.has(name), name).toBe(true)
    }
  })

  it('exports no mapper or Payload server symbol and does not import the mapper', () => {
    for (const name of exported) expect(name).not.toMatch(/mapper|payload|resolveNavigationData|resolveEditorial/i)
    expect(barrel).not.toMatch(/editorialMapper/)
    for (const spec of importSpecifiers(barrel)) expect(spec.startsWith('.'), spec).toBe(true)
  })
})

describe('(frontend) static purity (Req 13.2)', () => {
  const files = walk(FRONTEND).filter(isCode)
  const forbiddenCalls = [/\bcookies\s*\(/, /\bheaders\s*\(/, /\bdraftMode\s*\(/]
  const forbiddenSpecs = [
    /^next\/headers$/,
    /^next\/cookies$/,
    /^@payloadcms\/ui(\/|$)/,
    /components\/admin-shell/,
    /lib\/admin(\/|$)/,
    /\(payload\)/,
    /\(frontend-preview\)/,
    /^@payload-inline-visual-editor\//,
  ]

  it('scans at least 8 files', () => {
    expect(files.length).toBeGreaterThanOrEqual(8)
  })

  it('has no forbidden calls or imports after stripping comments', () => {
    const findings: string[] = []
    for (const file of files) {
      const src = code(file)
      const rel = norm(path.relative(SRC, file))
      for (const re of forbiddenCalls) if (re.test(src)) findings.push(`${rel}: call ${re}`)
      for (const spec of importSpecifiers(src)) {
        for (const re of forbiddenSpecs) if (re.test(spec)) findings.push(`${rel}: import ${spec}`)
      }
    }
    expect(findings).toEqual([])
  })
})

describe('five public editorial routes (Req 13.3)', () => {
  const routes = [
    'page.tsx',
    'blog/page.tsx',
    'blog/[slug]/page.tsx',
    'blog/tag/[slug]/page.tsx',
    'blog/author/[slug]/page.tsx',
  ]
  for (const route of routes) {
    it(`${route} enforces published, non-draft, access-checked reads`, () => {
      const src = code(path.join(FRONTEND, route))
      expect(src).toMatch(/draft:\s*false/)
      expect(src).toMatch(/overrideAccess:\s*false/)
      expect(src).toMatch(/_status:\s*\{\s*equals:\s*'published'\s*\}/)
      // The first argument is the Payload instance or its narrowed wrapper (`payload`, `like`, `editorial`).
      expect(src).toMatch(/resolveNavigationData\(\s*[A-Za-z_$][\w$]*\s*,\s*\{\s*draft:\s*false\s*\}\s*\)/)
      expect(src).toMatch(/inlineEdit=\{false\}/)
      expect(src).not.toMatch(/inlineEdit=\{true\}/)
    })
  }
})

describe('theme transitive import graph (Req 13.4)', () => {
  const themeFiles = walk(THEME).filter(isCode)
  const forbiddenSpecs = [
    /^payload$/,
    /^payload\//,
    /^@payloadcms\//,
    /(^|\/)db(\/|$)/,
    /components\/admin-shell/,
    /lib\/admin(\/|$)/,
    /lib\/themes(\/|$)/,
    /\(payload\)/,
    /\(frontend\)/,
    /\(frontend-preview\)/,
    /^next\/headers$/,
    /^next\/cookies$/,
    /^@payload-inline-visual-editor\/react$/,
    /^contentlayer2(\/|$)/,
    /^pliny(\/|$)/,
    /^gray-matter$/,
    /^remark/,
    /^rehype/,
  ]

  function transitiveGraph(): string[] {
    const seen = new Set<string>()
    const queue = [...themeFiles]
    while (queue.length) {
      const file = queue.pop() as string
      if (seen.has(file)) continue
      seen.add(file)
      for (const spec of importSpecifiers(code(file))) {
        const resolved = resolveLocal(file, spec)
        if (resolved && isCode(resolved) && !seen.has(resolved)) queue.push(resolved)
      }
    }
    return [...seen]
  }

  it('covers at least 21 theme files', () => {
    expect(themeFiles.length).toBeGreaterThanOrEqual(21)
  })

  it('has no forbidden imports or document.cookie across the transitive graph', () => {
    const graph = transitiveGraph()
    expect(graph.length).toBeGreaterThanOrEqual(themeFiles.length)
    const findings: string[] = []
    for (const file of graph) {
      const src = code(file)
      const rel = norm(path.relative(SRC, file))
      for (const spec of importSpecifiers(src)) {
        for (const re of forbiddenSpecs) if (re.test(spec)) findings.push(`${rel}: import ${spec}`)
      }
      if (/\bdocument\s*\.\s*cookie\b/.test(src)) findings.push(`${rel}: document.cookie`)
    }
    expect(findings).toEqual([])
  })

  it('contains no .hbs file', () => {
    expect(walk(THEME).filter((f) => f.endsWith('.hbs'))).toEqual([])
  })
})

describe('Puck renderer stays decoupled from the newsroom theme (Req 13.5)', () => {
  for (const rel of ['app/(frontend)/[...slug]/page.tsx', 'features/puck/hydratePageData.ts']) {
    it(`${rel} has no themes/editorial-newsroom import`, () => {
      const src = code(path.join(SRC, rel))
      for (const spec of importSpecifiers(src)) expect(spec, spec).not.toMatch(/themes\/editorial-newsroom/)
      expect(src).not.toMatch(/themes\/editorial-newsroom/)
    })
  }
})

describe('seeded sentinels stay under tests (Req 13.9)', () => {
  it('keeps draft, paid and member sentinels out of src', () => {
    const spec = read(path.join(TESTS, 'cache_pure_ssr_matrix.spec.ts'))
    expect(spec).toContain('DRAFT_BODY_SENTINEL')
    const findings: string[] = []
    for (const file of walk(SRC).filter(isCode)) {
      if (/(DRAFT|PAID|MEMBER|EDITOR)_[A-Z_]*SENTINEL/.test(read(file))) findings.push(norm(path.relative(SRC, file)))
    }
    expect(findings).toEqual([])
  })
})
