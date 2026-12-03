// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AICheckpoint } from '@/components/ai-elements/checkpoint'
import { AIConfirmation } from '@/components/ai-elements/confirmation'
import { AITrace, type AITraceSpan } from '@/components/ai-elements/trace'

afterEach(cleanup)

const skins = ['default', 'paper', 'midnight', 'contrast'] as const

function Surface({ skin, children }: { skin: string; children: React.ReactNode }) {
  return (
    <div className="cms-admin-surface" data-admin-skin={skin} data-theme="dark">
      {children}
    </div>
  )
}

const spans: AITraceSpan[] = [
  {
    id: 's1',
    name: 'Plan',
    status: 'completed',
    durationMs: 200,
    children: [{ id: 's1a', name: 'Child step', status: 'failed', durationMs: 50, detail: 'boom <b>x</b>' }],
  },
  { id: 's2', name: 'Apply', status: 'running', durationMs: 800 },
]

describe('AI governance primitives across skins', () => {
  for (const skin of skins) {
    it(`renders all three in skin ${skin}`, () => {
      const { container } = render(
        <Surface skin={skin}>
          <AICheckpoint aiBatchId="batch-1" diffs={[{ field: 'title', before: 'a', after: 'b' }]} />
          <AIConfirmation title="Approve changes" onApprove={() => {}} onReject={() => {}} />
          <AITrace spans={spans} totalDurationMs={1000} />
        </Surface>,
      )
      expect(container.querySelector('.cms-admin-surface')).not.toBeNull()
      expect(screen.getByText('batch-1')).toBeTruthy()
      expect(screen.getByText('Approve changes')).toBeTruthy()
      expect(screen.getByText('Plan')).toBeTruthy()
    })
  }
})

describe('AICheckpoint', () => {
  it('renders diff values literally as text with fixed-dimension panes', () => {
    const { container } = render(
      <AICheckpoint diffs={[{ field: 'body', before: '<script>alert(1)</script>', after: { n: 1n } }]} />,
    )
    expect(container.querySelector('script')).toBeNull()
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy()
    const panes = container.querySelectorAll('[data-diff-pane]')
    expect(panes.length).toBe(2)
    panes.forEach((p) => {
      expect(p.className).toMatch(/max-h-/)
      expect(p.className).toMatch(/overflow-auto/)
      expect(p.className).toMatch(/min-h-/)
    })
    expect(screen.getByText(/"1"|1/, { selector: '[data-diff-pane="after"]' })).toBeTruthy()
  })

  it('handles cycles and undefined safely', () => {
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    expect(() => render(<AICheckpoint diffs={[{ field: 'c', before: cyc, after: undefined }]} />)).not.toThrow()
  })

  it('hides unchanged fields unless showUnchanged', () => {
    const diffs = [
      { field: 'same', before: 1, after: 1 },
      { field: 'diff', before: 1, after: 2 },
    ]
    const { unmount } = render(<AICheckpoint diffs={diffs} />)
    expect(screen.queryByText('same')).toBeNull()
    expect(screen.getByText('diff')).toBeTruthy()
    unmount()
    render(<AICheckpoint diffs={diffs} showUnchanged />)
    expect(screen.getByText('same')).toBeTruthy()
  })

  it('calls onRestore and reflects isRestoring', () => {
    const onRestore = vi.fn()
    const { rerender } = render(<AICheckpoint diffs={[]} onRestore={onRestore} restoreLabel="Restore it" />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore it' }))
    expect(onRestore).toHaveBeenCalledTimes(1)
    rerender(<AICheckpoint diffs={[]} onRestore={onRestore} restoreLabel="Restore it" isRestoring />)
    const btn = screen.getByRole('button', { name: 'Restore it' })
    expect(btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(btn.getAttribute('aria-busy')).toBe('true')
  })
})

describe('AIConfirmation', () => {
  it('approves with notes and rejects', async () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    render(<AIConfirmation title="T" onApprove={onApprove} onReject={onReject} />)
    fireEvent.change(screen.getByLabelText('Review notes'), { target: { value: 'ok' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('ok'))
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(onReject).toHaveBeenCalledWith('ok'))
  })

  it('requires notes on reject when configured', async () => {
    const onReject = vi.fn()
    render(<AIConfirmation title="T" onApprove={() => {}} onReject={onReject} requireNotesOnReject />)
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(onReject).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/notes/i)
    fireEvent.change(screen.getByLabelText('Review notes'), { target: { value: 'why' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(onReject).toHaveBeenCalledWith('why'))
  })

  it('disables while submitting or not pending; rollback optional', () => {
    const onRollback = vi.fn()
    const { rerender } = render(<AIConfirmation title="T" onApprove={() => {}} onReject={() => {}} isSubmitting />)
    expect(screen.getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Rollback' })).toBeNull()
    rerender(<AIConfirmation title="T" status="approved" onApprove={() => {}} onReject={() => {}} onRollback={onRollback} />)
    expect(screen.getByRole('button', { name: 'Reject' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Rollback' }))
    expect(onRollback).toHaveBeenCalledTimes(1)
  })

  it('announces status in a polite live region', () => {
    const { rerender } = render(<AIConfirmation title="T" onApprove={() => {}} onReject={() => {}} />)
    const live = document.querySelector('[aria-live="polite"]')!
    expect(live).not.toBeNull()
    rerender(<AIConfirmation title="T" status="rejected" onApprove={() => {}} onReject={() => {}} reviewedBy="ann" />)
    expect(live.textContent).toMatch(/rejected/i)
  })
})

describe('AITrace', () => {
  it('renders spans, nested spans, statuses and proportional bars as text', () => {
    const { container } = render(<AITrace spans={spans} totalDurationMs={1000} title="Run" />)
    expect(screen.getByText('Run')).toBeTruthy()
    expect(screen.getByText('Apply')).toBeTruthy()
    expect(screen.getByText('200 ms')).toBeTruthy()
    expect(screen.getByText('running')).toBeTruthy()
    const bars = container.querySelectorAll<HTMLElement>('[data-trace-bar]')
    expect(bars.length).toBeGreaterThanOrEqual(2)
    expect(bars[0]!.style.width).toBe('20%')
    // nested content lives in accordion panel
    fireEvent.click(screen.getByRole('button', { name: /Plan/ }))
    fireEvent.click(screen.getByRole('button', { name: /Child step/ }))
    expect(screen.getByText('boom <b>x</b>')).toBeTruthy()
    expect(container.querySelector('b')).toBeNull()
    expect(within(container).getByText('failed')).toBeTruthy()
  })
})

describe('import boundaries', () => {
  for (const f of ['checkpoint', 'confirmation', 'trace']) {
    it(`${f}.tsx is admin-only`, () => {
      const src = fs.readFileSync(path.join(__dirname, `../src/components/ai-elements/${f}.tsx`), 'utf8')
      expect(src.startsWith("'use client'")).toBe(true)
      expect(src).not.toMatch(/\(frontend\)|globals\.css|@\/themes|@payloadcms|dangerouslySetInnerHTML|export \*/)
    })
  }
})
