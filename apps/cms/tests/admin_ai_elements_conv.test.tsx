// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AIChat } from '@/components/ai-elements/chat'
import { AIPromptInput } from '@/components/ai-elements/prompt-input'
import { AIReasoning } from '@/components/ai-elements/reasoning'
import { AITool } from '@/components/ai-elements/tool'

afterEach(cleanup)

const SKINS = ['midnight', 'paper', 'contrast', 'default'] as const

function Surface({ skin, children }: { skin: string; children: React.ReactNode }) {
  return (
    <div className="cms-admin-surface" data-admin-skin={skin} data-theme="dark" data-testid="surface">
      {children}
    </div>
  )
}

describe('AIChat', () => {
  it.each(SKINS)('renders a live log inside the %s skin', (skin) => {
    render(
      <Surface skin={skin}>
        <AIChat
          title="Assistant"
          isStreaming
          messages={[
            { id: '1', role: 'user', content: 'Hello' },
            { id: '2', role: 'assistant', content: '<script>alert(1)</script>', status: 'streaming' },
          ]}
        />
      </Surface>,
    )
    const log = screen.getByRole('log')
    expect(log.getAttribute('aria-live')).toBe('polite')
    expect(log.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByText('<script>alert(1)</script>').tagName).toBe('P')
    expect(document.querySelector('script')).toBeNull()
    expect(screen.getByTestId('surface').getAttribute('data-admin-skin')).toBe(skin)
  })

  it('shows empty state, header action and footer', () => {
    render(<AIChat messages={[]} title="T" emptyState="Nothing" headerAction={<button>act</button>} footer={<i>foot</i>} />)
    expect(screen.getByText('Nothing')).toBeTruthy()
    expect(screen.getByText('act')).toBeTruthy()
    expect(screen.getByText('foot')).toBeTruthy()
    expect(screen.getByRole('log').getAttribute('aria-busy')).toBe('false')
  })
})

describe('AIPromptInput', () => {
  it('submits trimmed text on Enter and clears (uncontrolled)', () => {
    const onSubmit = vi.fn()
    render(<Surface skin="paper"><AIPromptInput onSubmit={onSubmit} /></Surface>)
    const box = screen.getByLabelText('Prompt') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '  hi  ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('hi')
    expect(box.value).toBe('')
  })

  it('does not submit on Shift+Enter, empty, composing, loading or disabled', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(<AIPromptInput onSubmit={onSubmit} defaultValue="x" />)
    const box = screen.getByLabelText('Prompt')
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    rerender(<AIPromptInput onSubmit={onSubmit} defaultValue="x" isLoading />)
    fireEvent.keyDown(screen.getByLabelText('Prompt'), { key: 'Enter' })
    rerender(<AIPromptInput onSubmit={onSubmit} defaultValue="x" disabled isLoading={false} />)
    fireEvent.keyDown(screen.getByLabelText('Prompt'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('ignores empty prompts', () => {
    const onSubmit = vi.fn()
    render(<AIPromptInput onSubmit={onSubmit} defaultValue="   " />)
    fireEvent.keyDown(screen.getByLabelText('Prompt'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('supports controlled value and maxLength', () => {
    const onValueChange = vi.fn()
    render(<AIPromptInput onSubmit={vi.fn()} value="ab" onValueChange={onValueChange} maxLength={3} ariaLabel="Ask" />)
    const box = screen.getByLabelText('Ask') as HTMLTextAreaElement
    expect(box.value).toBe('ab')
    expect(box.maxLength).toBe(3)
    fireEvent.change(box, { target: { value: 'abcdef' } })
    expect(onValueChange).toHaveBeenCalledWith('abc')
    expect(box.value).toBe('ab')
  })

  it('shows Stop while loading and calls onStop', () => {
    const onStop = vi.fn()
    render(<AIPromptInput onSubmit={vi.fn()} isLoading onStop={onStop} helperText="help" />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(screen.getByText('help')).toBeTruthy()
  })
})

describe('AIReasoning', () => {
  it.each(SKINS)('opens and closes in the %s skin', (skin) => {
    render(
      <Surface skin={skin}>
        <AIReasoning summary="Thought" content="step <b>one</b>" durationMs={1500} />
      </Surface>,
    )
    const trigger = screen.getByRole('button', { name: /Thought/ })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('1.5s')).toBeTruthy()
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('step <b>one</b>')).toBeTruthy()
    expect(document.querySelector('b')).toBeNull()
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('honors defaultOpen and shows streaming indicator', () => {
    render(<AIReasoning content="c" defaultOpen isStreaming />)
    expect(screen.getByRole('button', { name: /Reasoning/ }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('status').textContent).toContain('Thinking')
  })
})

describe('AITool', () => {
  it.each(['pending', 'running', 'completed', 'denied'] as const)('shows %s status', (status) => {
    render(<Surface skin="contrast"><AITool name="search" status={status} durationMs={12} /></Surface>)
    const root = document.querySelector('[data-slot="ai-tool"]')!
    expect(root.getAttribute('data-status')).toBe(status)
    expect(screen.getByText('12ms')).toBeTruthy()
  })

  it('shows input/output/error as text, tolerating cycles and BigInt', () => {
    const cyc: Record<string, unknown> = { big: BigInt(5), html: '<script>x</script>' }
    cyc.self = cyc
    render(<AITool name="t" status="completed" defaultOpen input={cyc} output={{ ok: true }} errorText="<img src=x>" />)
    expect(screen.getByRole('tab', { name: 'Input' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Input' }))
    const pre = document.querySelector('pre')!
    expect(pre.textContent).toContain('5n')
    expect(pre.textContent).toContain('[Circular]')
    expect(pre.textContent).toContain('<script>x</script>')
    expect(document.querySelector('script')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Error' }))
    expect(document.body.textContent).toContain('<img src=x>')
    expect(document.querySelector('img')).toBeNull()
  })
})

describe('static source boundaries', () => {
  const cmsRoot = path.resolve(__dirname, '..')
  const own = ['chat', 'prompt-input', 'reasoning', 'tool'].map((n) =>
    path.join(cmsRoot, 'src/components/ai-elements', `${n}.tsx`),
  )
  const walk = (dir: string): string[] =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const p = path.join(dir, e.name)
          return e.isDirectory() ? walk(p) : /\.(tsx?|css)$/.test(e.name) ? [p] : []
        })
      : []

  it('owned files avoid forbidden imports and unsafe HTML', () => {
    for (const file of own) {
      const src = fs.readFileSync(file, 'utf8')
      expect(src.startsWith("'use client'")).toBe(true)
      expect(src).not.toMatch(/from\s+['"][^'"]*(\(frontend\)|globals\.css|@\/themes|@payloadcms)/)
      expect(src).not.toMatch(/dangerouslySetInnerHTML/)
      expect(src).not.toMatch(/export\s+\*/)
    }
  })

  it('frontend, themes and ui never import ai-elements', () => {
    const files = ['src/app/(frontend)', 'src/themes', 'src/components/ui'].flatMap((d) => walk(path.join(cmsRoot, d)))
    for (const file of files) {
      expect(fs.readFileSync(file, 'utf8'), file).not.toMatch(/ai-elements/)
    }
  })
})
