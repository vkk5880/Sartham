import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { Posts, validatePostContentSafety, validatePostJsonLdUrls } from '@/collections/Posts'
import { findUnsafeLexicalContent, isSafeContentUrl } from '@/fields/lexicalEditor'
import { isSafeJsonLdUrl, serializeJsonLd } from '@/lib/seo/jsonLd'
import { LexicalRenderer, sanitizeHref } from '@/components/lexical/LexicalRenderer'

const link = (url: string) => ({
  root: {
    type: 'root',
    children: [{ type: 'paragraph', children: [{ type: 'link', fields: { linkType: 'custom', url }, children: [{ type: 'text', text: 'x' }] }] }],
  },
})
const text = (t: string) => ({ root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: t }] }] } })
const run = (hook: any, value: unknown) => hook({ value } as any)

describe('content URL safety', () => {
  it.each(['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.com', 'https://a.com/\u0001', ' java\nscript:x', '/\\evil.com'])(
    'rejects %j',
    (u) => {
      expect(isSafeContentUrl(u)).toBe(false)
      expect(findUnsafeLexicalContent(link(u))).not.toBeNull()
      expect(() => run(validatePostContentSafety, link(u))).toThrow()
    },
  )
  it.each(['https://a.com/x', 'http://a.com', 'mailto:a@b.co', '/path', '#anchor'])('accepts %s', (u) => {
    expect(isSafeContentUrl(u)).toBe(true)
    expect(run(validatePostContentSafety, link(u))).toEqual(link(u))
  })
  it('accepts internal document links and empty content', () => {
    const internal = { root: { type: 'root', children: [{ type: 'link', fields: { linkType: 'internal', doc: { relationTo: 'posts', value: 3 } }, children: [] }] } }
    expect(findUnsafeLexicalContent(internal)).toBeNull()
    expect(run(validatePostContentSafety, undefined)).toBeUndefined()
    expect(run(validatePostContentSafety, null)).toBeNull()
  })
  it('rejects unsafe upload URLs and raw script or HTML text', () => {
    const upload = { root: { type: 'root', children: [{ type: 'upload', value: { url: 'javascript:x' } }] } }
    expect(findUnsafeLexicalContent(upload)).not.toBeNull()
    expect(findUnsafeLexicalContent(text('<script>alert(1)</script>'))).not.toBeNull()
    expect(findUnsafeLexicalContent(text('<img src=x onerror=alert(1)>'))).not.toBeNull()
    expect(findUnsafeLexicalContent(text('plain 1 < 2 text'))).toBeNull()
  })
  it('agrees with sanitizeHref on the allowlist', () => {
    for (const u of ['https://a.com', '/p', '#a', 'mailto:a@b.co', 'javascript:x', '//x']) {
      expect(isSafeContentUrl(u)).toBe(sanitizeHref(u) !== '#' || u.startsWith('#'))
    }
  })
})

describe('JSON-LD URL safety', () => {
  it('rejects unsafe featured image URLs and accepts safe or missing ones', () => {
    expect(isSafeJsonLdUrl('javascript:x')).toBe(false)
    expect(isSafeJsonLdUrl('//evil.com/a.png')).toBe(false)
    expect(isSafeJsonLdUrl('https://cdn.example.com/a.png')).toBe(true)
    expect(() => run(validatePostJsonLdUrls, { id: 1, url: 'data:image/png;base64,AA' })).toThrow()
    expect(run(validatePostJsonLdUrls, { id: 1, url: '/media/a.png' })).toEqual({ id: 1, url: '/media/a.png' })
    expect(run(validatePostJsonLdUrls, 5)).toBe(5)
    expect(run(validatePostJsonLdUrls, undefined)).toBeUndefined()
  })
})

describe('Posts wiring', () => {
  it('attaches beforeValidate hooks to content and featuredImage', () => {
    const f = (n: string) => (Posts.fields as any[]).find((x) => x.name === n)
    expect(f('content').hooks.beforeValidate).toContain(validatePostContentSafety)
    expect(f('featuredImage').hooks.beforeValidate).toContain(validatePostJsonLdUrls)
  })
})

describe('render-time second layer', () => {
  it('neutralizes a stored unsafe link and escapes </script>', () => {
    const html = renderToStaticMarkup(createElement(LexicalRenderer as any, { data: link('javascript:alert(1)') }))
    expect(html).not.toContain('javascript:')
    expect(serializeJsonLd({ headline: '</script><script>' })).not.toContain('<')
  })
})
