import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../src/app/(frontend)')
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

describe('configured redirects on public not-found paths', () => {
  const routes: Array<[string, RegExp]> = [
    ['blog/[slug]/page.tsx', /performConfiguredRedirectIfFound\(`\/blog\/\$\{slug\}`, payload\);\s*notFound\(\)/],
    ['blog/tag/[slug]/page.tsx', /performConfiguredRedirectIfFound\(`\/blog\/tag\/\$\{tagSlug\}`, payload\);\s*notFound\(\)/],
    ['blog/author/[slug]/page.tsx', /performConfiguredRedirectIfFound\(`\/blog\/author\/\$\{rawSlug\}`, payload\);\s*notFound\(\)/],
  ]

  it.each(routes)('%s resolves a redirect right before notFound()', (rel, pattern) => {
    const src = read(rel)
    expect(src).toMatch(pattern)
    expect(src).not.toMatch(/\b(cookies|draftMode)\(/)
  })

  it('resolveRedirect no longer imports the migrator feature', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/lib/redirects/resolveRedirect.ts'), 'utf8')
    expect(src).not.toContain('@/features/migrator')
    expect(src).toContain("./normalizePath")
  })
})
