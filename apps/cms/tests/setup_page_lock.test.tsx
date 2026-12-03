// @vitest-environment jsdom
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stand-ins for the Payload boot and the DB-derived status. The lockfile itself is real (temp CMS_DATA_DIR).
const state = vi.hoisted(() => ({
  payloadError: null as Error | null,
  status: { installed: false, requiresBootstrapToken: true } as Record<string, unknown>,
  statusError: null as Error | null,
  statusCalls: 0,
}))

vi.mock('@/payload.config', () => ({ default: {} }))
vi.mock('payload', () => ({
  getPayload: async () => {
    if (state.payloadError) throw state.payloadError
    return {}
  },
}))
vi.mock('@/lib/setup/wizard', () => ({
  getSetupStatus: async () => {
    state.statusCalls += 1
    if (state.statusError) throw state.statusError
    return state.status
  },
}))

import SetupPage, { dynamic, metadata, revalidate } from '@/app/(frontend)/setup/page'
import SetupError from '@/app/(frontend)/setup/error'
import { getInstalledLockPath } from '@/lib/setup/lockfile'

let dataDir: string
const saved = { dir: process.env.CMS_DATA_DIR, mode: process.env.CMS_MODE }

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-setup-page-'))
  process.env.CMS_DATA_DIR = dataDir
  delete process.env.CMS_MODE
  state.payloadError = null
  state.statusError = null
  state.status = { installed: false, requiresBootstrapToken: true }
  state.statusCalls = 0
})

afterEach(() => {
  cleanup()
  if (saved.dir === undefined) delete process.env.CMS_DATA_DIR
  else process.env.CMS_DATA_DIR = saved.dir
  if (saved.mode === undefined) delete process.env.CMS_MODE
  else process.env.CMS_MODE = saved.mode
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const installedMarker = () =>
  fs.writeFileSync(
    getInstalledLockPath(),
    JSON.stringify({ version: 1, installedAt: '2026-01-01T00:00:00.000Z', archetype: 'business-agency', siteName: 'Acme' }),
    { mode: 0o600 },
  )

async function expectNotFound() {
  let thrown: unknown
  let output: unknown
  try {
    output = await SetupPage()
  } catch (error) {
    thrown = error
  }
  expect(output).toBeUndefined()
  expect(String((thrown as { digest?: string })?.digest ?? '')).toMatch(/404/)
}

async function expectUnavailable() {
  let thrown: unknown
  let output: unknown
  try {
    output = await SetupPage()
  } catch (error) {
    thrown = error
  }
  expect(output).toBeUndefined()
  expect(thrown).toMatchObject({ name: 'SetupServiceUnavailableError', status: 503 })
}

describe('/setup page', () => {
  it('is force-dynamic, never revalidated and not indexed', () => {
    expect(dynamic).toBe('force-dynamic')
    expect(revalidate).toBe(0)
    expect(metadata.title).toBe('First-Boot Setup | Sartham')
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })

  it('renders the wizard inside main#main-content when uninstalled', async () => {
    process.env.CMS_MODE = 'headless'
    const { container } = render(await SetupPage())
    expect(container.querySelector('main#main-content')).not.toBeNull()
    expect(container.textContent).toContain('Root superadmin')
    expect(container.querySelector('input[name="bootstrapToken"]')).not.toBeNull()
  })

  it('falls back to visual mode for an invalid CMS_MODE', async () => {
    process.env.CMS_MODE = 'bogus'
    const { container } = render(await SetupPage())
    expect(container.querySelector('main#main-content')).not.toBeNull()
  })

  it('calls notFound before any JSX when .installed exists', async () => {
    installedMarker()
    await expectNotFound()
    expect(state.statusCalls).toBe(0)
  })

  it('calls notFound when a user exists or the DB state is installed', async () => {
    state.status = { installed: true, requiresBootstrapToken: false, metadata: {} }
    await expectNotFound()
  })

  it('fails closed with a 503 on a corrupt marker, a Payload failure or a status failure', async () => {
    fs.writeFileSync(getInstalledLockPath(), '{corrupt')
    await expectUnavailable()
    fs.rmSync(getInstalledLockPath())

    state.payloadError = new Error('db down')
    await expectUnavailable()
    state.payloadError = null

    state.statusError = new Error('status failed')
    await expectUnavailable()
  })

  it('renders a 503 boundary with no inputs and no error details', () => {
    const { container } = render(<SetupError />)
    expect(container.textContent).toContain('503 Service Unavailable')
    expect(container.querySelectorAll('input, form, button')).toHaveLength(0)
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
  })
})

describe('/setup headers and source rules', () => {
  it('adds a private, no-store header rule in next.config.ts', async () => {
    const { default: nextConfig } = await import('../next.config')
    const rules = await (nextConfig as { headers?: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> }).headers?.()
    const setup = rules?.find((rule) => rule.source === '/setup')
    expect(setup?.headers).toContainEqual({ key: 'Cache-Control', value: 'private, no-store' })
  })

  it('keeps page.tsx and error.tsx cache-pure and free of admin imports', () => {
    for (const file of ['page.tsx', 'error.tsx']) {
      const source = fs.readFileSync(path.resolve(__dirname, '../src/app/(frontend)/setup', file), 'utf8')
      expect(source).not.toMatch(/\bcookies\s*\(|\bheaders\s*\(|\bdraftMode\s*\(/)
      expect(source).not.toMatch(/@payloadcms\/|custom\.css|admin-shell|next\/headers|redirect\(/)
    }
    const error = fs.readFileSync(path.resolve(__dirname, '../src/app/(frontend)/setup/error.tsx'), 'utf8')
    expect(error.startsWith("'use client'")).toBe(true)
    expect(error).not.toMatch(/error\.(message|stack)/)
  })
})
