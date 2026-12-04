// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SchemaBuilderShell, type SchemaBuilderSchema } from '@/components/schema-builder/SchemaBuilderShell'

afterEach(() => cleanup())

const textField = { name: 'title', type: 'text', liveSlotPublic: false }
const stored = (extra: Record<string, unknown> = {}): SchemaBuilderSchema =>
  ({
    slug: 'jobs',
    label: 'Jobs',
    singularLabel: 'Job',
    storageEngine: 'jsonb',
    fields: [textField],
    status: 'published',
    schemaVersion: 2,
    ...extra,
  }) as unknown as SchemaBuilderSchema

function mount(schemas: SchemaBuilderSchema[]) {
  const bodies: any[] = []
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    return new Response(JSON.stringify({ schema: { ...body.schema, schemaVersion: 3, status: 'published' } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  render(<SchemaBuilderShell schemas={schemas} fetchImpl={fetchImpl} />)
  return { bodies, fetchImpl }
}

const open = () => fireEvent.click(screen.getByRole('button', { name: /Jobs/ }))
const setLocales = (def: string, supported: string) => {
  fireEvent.change(screen.getByLabelText('Default locale'), { target: { value: def } })
  fireEvent.change(screen.getByLabelText('Supported locales'), { target: { value: supported } })
}
const publish = () => fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }))

describe('schema builder locale wiring', () => {
  it('shows the Localized switch in the field inspector', async () => {
    mount([stored()])
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    expect(await screen.findByRole('switch', { name: 'Localized' })).toBeTruthy()
  })

  it('hydrates the locale inputs from a stored schema and clears them for a V1 schema', () => {
    mount([stored({ defaultLocale: 'en', supportedLocales: ['en', 'fr-CA'] }), stored({ slug: 'v1', label: 'Plain' })])
    open()
    expect((screen.getByLabelText('Default locale') as HTMLInputElement).value).toBe('en')
    expect((screen.getByLabelText('Supported locales') as HTMLInputElement).value).toBe('en, fr-CA')
    fireEvent.click(screen.getByRole('button', { name: /Plain/ }))
    expect((screen.getByLabelText('Default locale') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Supported locales') as HTMLInputElement).value).toBe('')
  })

  it('publishes canonical locale keys and localized: true only when set', async () => {
    const { bodies } = mount([stored({ fields: [{ ...textField, localized: true }] })])
    open()
    setLocales('EN', 'en, fr-ca')
    publish()
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0].schema.defaultLocale).toBe('en')
    expect(bodies[0].schema.supportedLocales).toEqual(['en', 'fr-CA'])
    expect(bodies[0].schema.fields[0].localized).toBe(true)
  })

  it('publishes a V1 schema without any locale keys', async () => {
    const { bodies } = mount([stored()])
    open()
    publish()
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect('defaultLocale' in bodies[0].schema).toBe(false)
    expect('supportedLocales' in bodies[0].schema).toBe(false)
    expect('localized' in bodies[0].schema.fields[0]).toBe(false)
  })

  it('blocks publish with inline errors for invalid locale input', async () => {
    const { fetchImpl } = mount([stored()])
    open()
    setLocales('en', 'fr, de')
    expect(screen.getByText(/Default locale must be one of the supported locales/)).toBeTruthy()
    publish()
    setLocales('en', 'en, !!')
    expect(screen.getByText(/Invalid locale code/)).toBeTruthy()
    publish()
    setLocales('en', 'en, EN')
    expect(screen.getByText(/Duplicate locale/)).toBeTruthy()
    publish()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
