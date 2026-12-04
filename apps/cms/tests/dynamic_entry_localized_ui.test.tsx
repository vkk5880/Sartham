// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomFieldDefinition } from '@sartham/sdk/schemas/customEntryContracts'
import { FieldEditor } from '@/components/schema-builder/FieldEditor'
import { DynamicEntryManager, type DynamicEntry, type DynamicEntryManagerSchema } from '@/components/schema-builder/DynamicEntryManager'

afterEach(() => cleanup())

function Harness(props: { initial?: CustomFieldDefinition[]; allow?: boolean; onChange: (f: CustomFieldDefinition[]) => void }) {
  const [fields, setFields] = React.useState<CustomFieldDefinition[]>(props.initial ?? [])
  return (
    <FieldEditor
      fields={fields}
      allowLocalized={props.allow !== false}
      onChange={(next) => {
        setFields(next)
        props.onChange(next)
      }}
    />
  )
}

const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)?.[0] as CustomFieldDefinition[]

describe('FieldEditor Localized switch', () => {
  it('emits localized true without _uiKey, and removes the key when turned off', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} initial={[{ name: 'title', type: 'text', liveSlotPublic: false }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    const sw = await screen.findByRole('switch', { name: 'Localized' })
    fireEvent.click(sw)
    expect(last(onChange)[0]).toMatchObject({ name: 'title', localized: true })
    expect(JSON.stringify(last(onChange))).not.toContain('_uiKey')
    fireEvent.click(screen.getByRole('switch', { name: 'Localized' }))
    expect('localized' in last(onChange)[0]!).toBe(false)
  })

  it('hides the switch unless allowed and adds no localized key to V1 output', async () => {
    const onChange = vi.fn()
    render(<Harness allow={false} onChange={onChange} initial={[{ name: 'title', type: 'text', liveSlotPublic: false }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    fireEvent.click(await screen.findByRole('switch', { name: 'Required' }))
    expect(screen.queryByRole('switch', { name: 'Localized' })).toBeNull()
    expect('localized' in last(onChange)[0]!).toBe(false)
  })

  it.each([
    ['relationship', { relationTo: 'users' }],
    ['upload', { mediaPreset: 'image' as const }],
  ])('disables Localized for %s with a hint', async (type, extra) => {
    render(<Harness onChange={vi.fn()} initial={[{ name: 'ref', type, liveSlotPublic: false, ...extra }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit ref' }))
    const sw = await screen.findByRole('switch', { name: 'Localized' })
    expect(sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true' || sw.hasAttribute('data-disabled')).toBe(true)
    expect(screen.getByText(/cannot be localized/i)).toBeTruthy()
  })
})

const fields: CustomFieldDefinition[] = [
  { name: 'title', type: 'text', liveSlotPublic: false, localized: true },
  { name: 'price', type: 'number', liveSlotPublic: false },
]
const entries: DynamicEntry[] = [{ id: 7, slug: 'villa', status: 'published', data: { title: 'Villa', price: 5 } }]
const multi: DynamicEntryManagerSchema = { slug: 'properties', storageEngine: 'jsonb', fields, defaultLocale: 'en', supportedLocales: ['en', 'fr'] }
const single: DynamicEntryManagerSchema = { slug: 'properties', storageEngine: 'jsonb', fields: [{ name: 'title', type: 'text', liveSlotPublic: false }] }

function mockFetch() {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  const fn = vi.fn(async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body as string | undefined })
    if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ docs: entries }), { status: 200 })
    return new Response(JSON.stringify({ doc: entries[0] }), { status: 200 })
  })
  return { fn: fn as unknown as typeof fetch, calls }
}

describe('DynamicEntryManager locales', () => {
  it('single-locale schema has no switcher or badges and fires V1 requests', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={single} initialEntries={entries} fetchImpl={fn} />)
    expect(screen.queryByRole('group', { name: 'Locale' })).toBeNull()
    expect(screen.queryByText('Per-locale')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New entry' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByText('Shared')).toBeNull()
    fireEvent.change(within(dialog).getByLabelText('Entry slug'), { target: { value: 'x' } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/ext/properties', 'GET /api/ext/properties?limit=100&sort=-updatedAt'])
    const one: DynamicEntryManagerSchema = { ...single, supportedLocales: ['en'] }
    cleanup()
    render(<DynamicEntryManager schema={one} initialEntries={entries} fetchImpl={fn} />)
    expect(screen.queryByRole('button', { name: 'fr' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'en' })).toBeNull()
  })

  it('shows tabs with aria-pressed and switching fetches the locale', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={multi} initialEntries={entries} fetchImpl={fn} />)
    expect(screen.getByRole('button', { name: 'en' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'fr' }).getAttribute('aria-pressed')).toBe('false')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'fr' }))
    })
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: '/api/ext/properties?locale=fr&limit=100&sort=-updatedAt' })
    expect(screen.getByRole('button', { name: 'fr' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'en' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('saves a non-default locale with PATCH ?by=id&locale=fr and only changed fields', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={multi} initialEntries={entries} initialLocale="fr" fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit villa' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByText('Per-locale')).toHaveLength(1)
    expect(within(dialog).getAllByText('Shared')).toHaveLength(1)
    fireEvent.change(within(dialog).getByLabelText('title'), { target: { value: 'Villa FR' } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    const patch = calls.find((c) => c.method === 'PATCH')!
    expect(patch.url).toBe('/api/ext/properties/7?by=id&locale=fr')
    expect(JSON.parse(patch.body!).data).toEqual({ title: 'Villa FR' })
    expect(calls.at(-1)!.url).toBe('/api/ext/properties?locale=fr&limit=100&sort=-updatedAt')
  })

  it('creates only in the default locale and never fires a rejected POST', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={multi} initialEntries={entries} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'New entry' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Entry slug'), { target: { value: 'new' } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/ext/properties?locale=en' })
    cleanup()
    const second = mockFetch()
    render(<DynamicEntryManager schema={multi} initialEntries={entries} initialLocale="fr" fetchImpl={second.fn} />)
    const create = screen.getByRole('button', { name: 'New entry' }) as HTMLButtonElement
    expect(create.disabled).toBe(true)
    expect(screen.getByText(/Create entries in the default locale first/)).toBeTruthy()
    fireEvent.click(create)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(second.calls).toEqual([])
  })

  it('keeps V1 PATCH url for single-locale schemas', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={single} initialEntries={entries} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit villa' }))
    const dialog = await screen.findByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    expect(calls.find((c) => c.method === 'PATCH')!.url).toBe('/api/ext/properties/7?by=id')
  })
})
