// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CodeBlock } from '@/components/lexical/CodeBlock'
import { MediaBlock } from '@/components/lexical/MediaBlock'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const XSS = 'const x = "<script>alert(1)</script>";'

describe('CodeBlock', () => {
  it('renders tokens and keeps <script> as literal text', () => {
    const { container } = render(<CodeBlock code={XSS} language="ts" filename="example.ts" />)
    expect(container.querySelectorAll('[data-token]').length).toBeGreaterThan(0)
    expect(container.querySelectorAll('script')).toHaveLength(0)
    expect(container.querySelector('code')?.textContent).toBe(XSS)
    expect(screen.getByText('example.ts')).toBeTruthy()
  })

  it('shows a copied state after clicking copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    render(<CodeBlock code={XSS} language="ts" />)
    const button = screen.getByRole('button', { name: /copy code/i })
    await act(async () => {
      fireEvent.click(button)
    })
    expect(writeText).toHaveBeenCalledWith(XSS)
    expect(button.textContent).toBe('Copied')
  })

  it('does not use dangerouslySetInnerHTML or payload imports', () => {
    for (const file of ['CodeBlock.tsx', 'MediaBlock.tsx']) {
      const src = readFileSync(resolve(__dirname, '../src/components/lexical', file), 'utf8')
      expect(src).not.toContain('dangerouslySetInnerHTML')
      expect(src).not.toMatch(/from ['"](@payloadcms\/|payload['"])/)
    }
  })
})

describe('MediaBlock', () => {
  const media = { id: 'm1', url: '/media/a.webp', alt: 'A figure', width: 640, height: 480 }

  it('renders figure, accessible alt, dimensions and caption', () => {
    const { container } = render(<MediaBlock media={media} caption="Editorial figure" />)
    expect(container.querySelector('figure')).toBeTruthy()
    const img = screen.getByRole('img', { name: 'A figure' })
    expect(img.getAttribute('width')).toBe('640')
    expect(img.getAttribute('height')).toBe('480')
    expect(img.getAttribute('loading')).toBe('lazy')
    expect(screen.getByText('Editorial figure').tagName).toBe('FIGCAPTION')
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.test/a.png', ' java\nscript:alert(1)'])(
    'rejects unsafe URL %s',
    (url) => {
      const { container } = render(<MediaBlock media={{ ...media, url }} />)
      expect(container.querySelector('img')).toBeNull()
    },
  )
})
