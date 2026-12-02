// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArchetypeCardGrid } from '@/app/(frontend)/setup/ArchetypeCardGrid'
import { PRESET_LABELS, SetupWizardClient } from '@/app/(frontend)/setup/SetupWizardClient'
import type { SetupArchetypeId } from '@/lib/setup/contracts'

const PASSWORD = 'Str0ng!Passphrase'
const TOKEN = 'b'.repeat(64)

type FetchArgs = [string, RequestInit | undefined]
let fetchMock: ReturnType<typeof vi.fn<(...args: FetchArgs) => Promise<Response>>>

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  })
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const postCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')

function GridHarness({ initial = 'editorial-newsroom' as SetupArchetypeId }) {
  const [value, setValue] = React.useState<SetupArchetypeId>(initial)
  return <ArchetypeCardGrid value={value} onChange={setValue} presetLabels={PRESET_LABELS} labelledBy="x" />
}

describe('ArchetypeCardGrid', () => {
  it('renders five radio cards with layer badges and a roving tabindex', () => {
    render(<GridHarness />)
    const group = screen.getByRole('radiogroup')
    const radios = screen.getAllByRole('radio')
    expect(group).toBeTruthy()
    expect(radios).toHaveLength(5)
    expect(radios.filter((r) => r.tabIndex === 0)).toHaveLength(1)
    expect(radios.filter((r) => r.tabIndex === -1)).toHaveLength(4)
    expect(radios[0]?.getAttribute('aria-checked')).toBe('true')
    expect(group.textContent).toContain('Layer 1: Universal Blocks')
    expect(group.textContent).toContain('Layer 3: Headless API')
  })

  it('moves focus and selection with arrows, Home and End, wrapping around', () => {
    render(<GridHarness />)
    const checked = () => screen.getAllByRole('radio').findIndex((r) => r.getAttribute('aria-checked') === 'true')
    const focused = () => screen.getAllByRole('radio').indexOf(document.activeElement as HTMLElement)
    const press = (key: string) => fireEvent.keyDown(document.activeElement as HTMLElement, { key })

    screen.getAllByRole('radio')[0]?.focus()
    press('ArrowRight')
    expect(checked()).toBe(1)
    expect(focused()).toBe(1)
    press('ArrowDown')
    expect(checked()).toBe(2)
    press('ArrowLeft')
    expect(checked()).toBe(1)
    press('ArrowUp')
    expect(checked()).toBe(0)
    press('ArrowUp')
    expect(checked()).toBe(4)
    expect(focused()).toBe(4)
    press('Home')
    expect(checked()).toBe(0)
    press('End')
    expect(checked()).toBe(4)
    expect(screen.getAllByRole('radio')[4]?.tabIndex).toBe(0)
  })
})

function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

async function completeStep1(password = PASSWORD, token = TOKEN) {
  fill(/^Full name/, 'Root Admin')
  fill(/^Email address/, 'root@example.com')
  fill(/^Password/, password)
  fill(/^Bootstrap token/, token)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  })
}

async function goToReview(archetypeIndex = 0) {
  await completeStep1()
  fill(/^Site name/, 'Acme')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  })
  const radio = screen.getAllByRole('radio')[archetypeIndex] as HTMLElement
  radio.focus()
  fireEvent.keyDown(radio, { key: ' ' })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  })
}

describe('SetupWizardClient', () => {
  it('masks the bootstrap token and explains where to find it', () => {
    render(<SetupWizardClient />)
    const token = screen.getByLabelText(/^Bootstrap token/) as HTMLInputElement
    expect(token.type).toBe('password')
    const help = document.getElementById(token.getAttribute('aria-describedby')?.split(' ').pop() ?? '')
    expect(help?.textContent).toContain('server startup logs')
    expect(help?.textContent).toContain('SETUP_BOOTSTRAP_TOKEN')
    expect(help?.textContent).toContain('pnpm --filter cms setup:reset-token')
    const toggle = screen.getByRole('button', { name: 'Show bootstrap token' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(token.type).toBe('text')
    expect(screen.getByRole('button', { name: 'Hide bootstrap token' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).type).toBe('password')
  })

  it('blocks step 1 on a weak password or empty token without calling the API', async () => {
    render(<SetupWizardClient />)
    await completeStep1('weakpassword', '')
    expect(fetchMock).not.toHaveBeenCalled()
    const summary = screen.getByTestId('setup-error-summary')
    expect(summary.getAttribute('role')).toBe('alert')
    const password = screen.getByLabelText(/^Password/)
    expect(password.getAttribute('aria-invalid')).toBe('true')
    expect(password.getAttribute('aria-describedby')).toContain('setup-adminPassword-error')
    const link = screen.getByRole('link', { name: /Bootstrap token/ })
    fireEvent.click(link)
    expect(document.activeElement).toBe(screen.getByLabelText(/^Bootstrap token/))
    expect(screen.getByText('Root superadmin', { selector: 'h2' })).toBeTruthy()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(window.location.href).not.toContain('weakpassword')
  })

  it('shows a live password checklist', () => {
    render(<SetupWizardClient />)
    fill(/^Password/, 'short')
    const items = screen.getByTestId('password-checklist').querySelectorAll('li')
    expect(items).toHaveLength(6)
    expect(screen.getByTestId('password-checklist').querySelector('[data-rule="length"]')?.getAttribute('data-passed')).toBe('false')
    fill(/^Password/, PASSWORD)
    expect(screen.getByTestId('password-checklist').querySelector('[data-rule="length"]')?.getAttribute('data-passed')).toBe('true')
  })

  it('moves focus to each step heading and keeps secrets out of the review', async () => {
    render(<SetupWizardClient />)
    await completeStep1()
    expect(document.activeElement?.textContent).toBe('Site details')
    expect((document.activeElement as HTMLElement).tabIndex).toBe(-1)
    fill(/^Site name/, 'Acme')
    expect(screen.getByTestId('setup-preset-preview').textContent).toContain('Newsroom Classic')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    })
    expect(document.activeElement?.textContent).toBe('Starter site archetype')
    const radio = screen.getAllByRole('radio')[1] as HTMLElement
    radio.focus()
    fireEvent.keyDown(radio, { key: 'Enter' })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    })
    expect(document.activeElement?.textContent).toBe('Review and install')
    const review = screen.getByTestId('setup-review').textContent ?? ''
    expect(review).toContain('Business and Agency')
    expect(review).toContain('Minimal SaaS')
    expect(document.body.textContent).not.toContain(PASSWORD)
    expect(document.body.textContent).not.toContain(TOKEN)
  })

  it('sends a single POST while pending', async () => {
    let resolve: (r: Response) => void = () => {}
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (resolve = r)))
    render(<SetupWizardClient />)
    await goToReview()
    const submit = screen.getByRole('button', { name: 'Install site' })
    await act(async () => {
      fireEvent.click(submit)
    })
    const pendingButton = screen.getByRole('button', { name: 'Installing…' })
    expect(pendingButton.hasAttribute('disabled') || pendingButton.getAttribute('aria-disabled') === 'true').toBe(true)
    await act(async () => {
      fireEvent.submit(pendingButton.closest('form') as HTMLFormElement)
    })
    expect(postCalls()).toHaveLength(1)
    const [url, init] = postCalls()[0] as FetchArgs
    expect(url).toBe('/api/setup')
    expect(init?.credentials).toBe('same-origin')
    const sent = init?.body as Blob
    expect(sent.type).toBe('application/json')
    expect(JSON.parse(await sent.text())).toMatchObject({ archetype: 'editorial-newsroom', presetId: 'newsroom-classic' })
    await act(async () => {
      resolve(json(201, { ok: true, archetype: 'editorial-newsroom', siteName: 'Acme', seededCounts: { posts: 5, pages: 1 } }))
    })
    await waitFor(() => expect(screen.getByText('Setup complete')).toBeTruthy())
  })

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 503', () => Promise.resolve(json(503, { error: 'Service unavailable' }))],
  ])('reconciles with GET /api/setup after %s and never posts twice', async (_label, first) => {
    fetchMock.mockImplementation((_url, init) => {
      if (init?.method === 'POST') return first()
      return Promise.resolve(
        json(200, {
          installed: true,
          requiresBootstrapToken: false,
          metadata: { version: 1, installedAt: '2026-01-01T00:00:00.000Z', archetype: 'directory-listings', siteName: 'Acme' },
        }),
      )
    })
    render(<SetupWizardClient />)
    await goToReview(2)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Install site' }))
    })
    await waitFor(() => expect(screen.getByText('Setup complete')).toBeTruthy())
    expect(postCalls()).toHaveLength(1)
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(1)
    expect(document.activeElement?.textContent).toBe('Setup complete')
  })

  it('shows /admin and / links after a visual directory-listings install', async () => {
    fetchMock.mockResolvedValue(json(201, { ok: true, archetype: 'directory-listings', siteName: 'Acme', seededCounts: { pages: 2, customEntries: 3 } }))
    render(<SetupWizardClient cmsMode="visual" />)
    await goToReview(2)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Install site' }))
    })
    await waitFor(() => expect(screen.getByText('Setup complete')).toBeTruthy())
    expect(screen.getByRole('link', { name: 'Open the admin panel' }).getAttribute('href')).toBe('/admin')
    expect(screen.getByRole('link', { name: 'View your site' }).getAttribute('href')).toBe('/')
    expect(screen.getByTestId('setup-seeded-counts').textContent).toContain('Entries: 3')
    expect(document.body.textContent).not.toContain(PASSWORD)
    expect(document.body.textContent).not.toContain(TOKEN)
  })

  it('shows /admin, the schema builder and API hints after a headless install', async () => {
    fetchMock.mockResolvedValue(
      json(201, {
        ok: true,
        archetype: 'headless-api',
        siteName: 'Acme',
        seededCounts: { customEntries: 1 },
        headlessSummary: {
          schemaSlug: 'api_items',
          extEndpoint: '/api/ext/api_items',
          adminExtPath: '/admin/custom/ext/api_items',
          schemaBuilderPath: '/admin/custom/schema-builder',
          authLoginEndpoint: '/api/users/login',
          authHeader: 'Authorization: JWT <token>',
          recommendedCmsMode: 'headless',
        },
      }),
    )
    render(<SetupWizardClient cmsMode="headless" />)
    await goToReview(4)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Install site' }))
    })
    await waitFor(() => expect(screen.getByText('Setup complete')).toBeTruthy())
    expect(screen.getByRole('link', { name: 'Open the admin panel' }).getAttribute('href')).toBe('/admin')
    expect(screen.getByRole('link', { name: 'Open the schema builder' }).getAttribute('href')).toBe('/admin/custom/schema-builder')
    expect(screen.queryByRole('link', { name: 'View your site' })).toBeNull()
    expect(screen.getByTestId('setup-api-hints').textContent).toContain('/api/ext/api_items')
  })

  it('shows an alert on 403 and clears both secrets', async () => {
    fetchMock.mockResolvedValue(json(403, { error: 'Invalid bootstrap token.' }))
    render(<SetupWizardClient />)
    await goToReview()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Install site' }))
    })
    await waitFor(() => expect(screen.getByTestId('setup-form-error').getAttribute('role')).toBe('alert'))
    expect(screen.getByTestId('setup-form-error').textContent).toContain('Invalid bootstrap token.')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(/^Bootstrap token/) as HTMLInputElement).value).toBe('')
  })

  it('imports nothing outside the allowed modules', () => {
    for (const file of ['SetupWizardClient.tsx', 'ArchetypeCardGrid.tsx']) {
      const source = fs.readFileSync(path.resolve(__dirname, '../src/app/(frontend)/setup', file), 'utf8')
      expect(source.startsWith("'use client'")).toBe(true)
      const imports = [...source.matchAll(/^import[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1] as string)
      for (const spec of imports) {
        const allowed =
          spec === 'react' ||
          spec.startsWith('@/components/ui/') ||
          spec === '@/lib/setup/contracts' ||
          spec === '@/lib/themes/presets' ||
          spec === './ArchetypeCardGrid'
        expect(allowed, `${file} imports ${spec}`).toBe(true)
      }
      expect(source).not.toMatch(/@payloadcms|next\/headers|next\/cookies|admin-shell|ai-elements|kibo|lib\/admin|custom\.css/)
      expect(source).not.toMatch(/localStorage|sessionStorage|document\.cookie|history\.(push|replace)State/)
    }
  })
})
