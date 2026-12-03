// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { computeJsonPatch, executePluginDryRun } from '@/lib/plugins/dryRun'
import { DryRunViewer } from '@/components/plugins/DryRunViewer'

afterEach(() => cleanup())

const HOOKS = `var __cmsPlugin = { hooks: {
  beforeChange: (d) => { d.title = d.title.toUpperCase(); d.tags.push('new'); delete d.draftNote; d.seo = { score: 9 }; return d; },
  spin: () => { while (true) {} },
} };`

const post = () => ({ id: 7, title: 'hello', tags: ['a'], draftNote: 'x', status: 'draft' })

describe('executePluginDryRun', () => {
  it('returns an accurate patch and never mutates the source record', async () => {
    const source = post()
    const snapshot = structuredClone(source)
    const res = await executePluginDryRun({ pluginId: 'hello-wasm', hookName: 'beforeChange', sourceRecord: source, runtimeCode: HOOKS })
    expect(res.error).toBeUndefined()
    expect(source).toEqual(snapshot)
    expect(res.before).toEqual(snapshot)
    expect(res.after).toEqual({ id: 7, title: 'HELLO', tags: ['a', 'new'], status: 'draft', seo: { score: 9 } })
    expect(res.jsonPatch).toEqual([
      { op: 'replace', path: '/title', value: 'HELLO' },
      { op: 'replace', path: '/tags', value: ['a', 'new'] },
      { op: 'remove', path: '/draftNote' },
      { op: 'add', path: '/seo', value: { score: 9 } },
    ])
    // The < 10 ms latency target is a benchmark (manual GitHub Actions run only).
    expect(res.cpuMs).toBeGreaterThanOrEqual(0)
    expect(res.heapBytes).toBeLessThanOrEqual(16 * 1024 * 1024)
  })

  it('reports a runaway hook as timedOut without throwing', async () => {
    const res = await executePluginDryRun({ pluginId: 'hello-wasm', hookName: 'spin', sourceRecord: post(), runtimeCode: HOOKS })
    expect(res.timedOut).toBe(true)
    expect(res.jsonPatch).toEqual([])
    expect(res.after).toEqual(res.before)
  })

  it('has no database or host bridge to write through', async () => {
    const res = await executePluginDryRun({
      pluginId: 'hello-wasm',
      hookName: 'beforeChange',
      sourceRecord: post(),
      runtimeCode: `var __cmsPlugin = { beforeChange: () => host.call('records:write', { recordKey: 'x' }) };`,
    })
    expect(res.error).toMatch(/No host bridge/)
  })

  it('escapes JSON pointer segments', () => {
    expect(computeJsonPatch({ 'a/b': 1, 'c~d': 1 }, { 'a/b': 2, 'c~d': 1 })).toEqual([{ op: 'replace', path: '/a~1b', value: 2 }])
  })
})

describe('DryRunViewer', () => {
  it('renders patch paths, CPU and heap badges', async () => {
    const res = await executePluginDryRun({ pluginId: 'hello-wasm', hookName: 'beforeChange', sourceRecord: post(), runtimeCode: HOOKS })
    render(<DryRunViewer pluginId="hello-wasm" result={res} open onOpenChange={() => undefined} />)
    const viewer = await screen.findByTestId('dry-run-viewer')
    expect(viewer.className).toContain('cms-admin-surface')
    expect(screen.getByTestId('dry-run-cpu').textContent).toMatch(/CPU \d+\.\d{2} ms/)
    expect(screen.getByTestId('dry-run-heap').textContent).toMatch(/Heap/)
    const paths = [...document.querySelectorAll('[data-patch-path]')].map((n) => n.getAttribute('data-patch-path'))
    expect(paths).toEqual(['/title', '/tags', '/draftNote', '/seo'])
  })

  it('imports nothing from @payloadcms', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/components/plugins/DryRunViewer.tsx'), 'utf8')
    expect(src).not.toMatch(/@payloadcms\//)
  })
})
