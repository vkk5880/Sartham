// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Stand-ins for the 2C.2.2 presenters (contract: design.md 2C.2.2). Test-only.
vi.mock('@/components/lexical/CodeBlock', () => ({
  CodeBlock: ({ code }: { code: string }) => <pre data-testid="code-block">{code}</pre>,
}))
vi.mock('@/components/lexical/MediaBlock', () => ({
  MediaBlock: ({ media, caption }: { media: { url: string; alt: string }; caption?: string }) => (
    <figure data-testid="media-block">
      <img src={media.url} alt={media.alt} />
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  ),
}))

import { CalloutBlock } from '@/components/lexical/CalloutBlock'
import { LexicalRenderer, sanitizeHref } from '@/components/lexical/LexicalRenderer'

const text = (t: string, format = 0) => ({ type: 'text', text: t, format, detail: 0, mode: 'normal', style: '', version: 1 })
const el = (type: string, children: unknown[], extra: Record<string, unknown> = {}) => ({
  type,
  children,
  direction: 'ltr',
  format: '',
  indent: 0,
  version: 1,
  ...extra,
})
const link = (url: string, label: string) =>
  el('link', [text(label)], { fields: { linkType: 'custom', url, newTab: false } })
const li = (t: string, value: number) => el('listitem', [text(t)], { value })

const doc = {
  root: el('root', [
    el('heading', [text('Heading two')], { tag: 'h2' }),
    el('heading', [text('Heading three')], { tag: 'h3' }),
    el('list', [li('bullet one', 1)], { listType: 'bullet', tag: 'ul', start: 1 }),
    el('list', [li('ordered one', 1)], { listType: 'number', tag: 'ol', start: 1 }),
    el('quote', [text('A quote')]),
    el('table', [
      el('tablerow', [el('tablecell', [el('paragraph', [text('cell')])], { headerState: 0, colSpan: 1, rowSpan: 1 })]),
    ]),
    {
      type: 'upload',
      version: 3,
      relationTo: 'media',
      id: 'u1',
      fields: { caption: 'Editorial figure' },
      value: { id: 'm1', url: '/media/a.webp', alt: 'Alt text', width: 10, height: 10, mimeType: 'image/webp', filename: 'a.webp' },
    },
    { type: 'block', version: 2, format: '', fields: { id: 'b1', blockType: 'code', language: 'ts', code: 'const a = 1' } },
    { type: 'block', version: 2, format: '', fields: { id: 'b2', blockType: 'callout', tone: 'warning', title: 'Heads up', body: 'Callout body' } },
    el('paragraph', [link('https://example.com/ok', 'safe link')]),
    el('paragraph', [link('javascript:alert(1)', 'js probe')]),
    el('paragraph', [link('data:text/html,<script>alert(1)</script>', 'data probe')]),
    el('paragraph', [link(' \tjavascript:alert(1)', 'ws probe')]),
    el('paragraph', [text('<script>alert(1)</script>')]),
  ]),
}

afterEach(cleanup)

describe('sanitizeHref', () => {
  it('allows safe protocols and relative paths', () => {
    expect(sanitizeHref('https://a.com/x')).toBe('https://a.com/x')
    expect(sanitizeHref('http://a.com')).toBe('http://a.com')
    expect(sanitizeHref('mailto:a@b.co')).toBe('mailto:a@b.co')
    expect(sanitizeHref('/blog/post')).toBe('/blog/post')
    expect(sanitizeHref('#top')).toBe('#top')
  })

  it('rejects unsafe and obfuscated URLs', () => {
    for (const bad of [
      'javascript:alert(1)',
      ' \tjavascript:alert(1)',
      'java\nscript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      '//evil.example',
      '',
      undefined,
    ]) {
      expect(sanitizeHref(bad)).toBe('#')
    }
  })
})

describe('CalloutBlock', () => {
  it('renders tone, title and body as text', () => {
    const { container } = render(<CalloutBlock tone="tip" title="T" body="<b>x</b>" />)
    const aside = container.querySelector('aside')!
    expect(aside.getAttribute('data-tone')).toBe('tip')
    expect(aside.textContent).toContain('<b>x</b>')
    expect(container.querySelector('b')).toBeNull()
  })
})

describe('LexicalRenderer', () => {
  it('returns null for empty data', () => {
    expect(render(<LexicalRenderer data={null} />).container.innerHTML).toBe('')
    expect(render(<LexicalRenderer data={{}} />).container.innerHTML).toBe('')
  })

  it('renders semantic content inside .typeset with size and leading attributes', () => {
    const { container } = render(<LexicalRenderer data={doc} typesetSize="lg" typesetLeading="relaxed" />)
    const wrap = container.querySelector('.typeset')!
    expect(wrap.getAttribute('data-typeset-size')).toBe('lg')
    expect(wrap.getAttribute('data-typeset-leading')).toBe('relaxed')
    expect(wrap.querySelector('h2')?.textContent).toBe('Heading two')
    expect(wrap.querySelector('h3')?.textContent).toBe('Heading three')
    expect(wrap.querySelector('ul li')?.textContent).toBe('bullet one')
    expect(wrap.querySelector('ol li')?.textContent).toBe('ordered one')
    expect(wrap.querySelector('blockquote')?.textContent).toBe('A quote')
    expect(wrap.querySelector('table')).not.toBeNull()
    expect(wrap.querySelector('[data-testid="media-block"] img')?.getAttribute('alt')).toBe('Alt text')
    expect(wrap.querySelector('[data-testid="code-block"]')?.textContent).toBe('const a = 1')
    expect(wrap.querySelector('aside[data-tone="warning"]')?.textContent).toContain('Callout body')
  })

  it('defaults size and leading attributes', () => {
    const { container } = render(<LexicalRenderer data={doc} className="extra" />)
    const wrap = container.querySelector('.typeset')!
    expect(wrap.getAttribute('data-typeset-size')).toBe('base')
    expect(wrap.getAttribute('data-typeset-leading')).toBe('normal')
    expect(wrap.classList.contains('extra')).toBe(true)
  })

  it('neutralizes unsafe links and creates no script elements', () => {
    const { container } = render(<LexicalRenderer data={doc} />)
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])
    expect(hrefs).toEqual([
      ['safe link', 'https://example.com/ok'],
      ['js probe', '#'],
      ['data probe', '#'],
      ['ws probe', '#'],
    ])
    expect(container.querySelectorAll('script').length).toBe(0)
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })
})
