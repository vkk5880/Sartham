// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUILTIN_CUSTOM_FIELD_TYPES } from '@sartham/sdk/schemas/customEntryContracts'
import { LiveJsonSchemaPreview, buildJsonSchemaPreview, buildTypeScriptInterfacePreview } from '@/components/schema-builder/LiveJsonSchemaPreview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const jobs = {
  slug: 'job-listings',
  label: 'Job Postings',
  storageEngine: 'jsonb',
  fields: [
    { name: 'jobTitle', type: 'text', required: true, validation: { minLength: 3 }, liveSlotPublic: true },
    { name: 'salary', type: 'number', validation: { min: 0 }, liveSlotPublic: false },
    { name: 'department', type: 'select', options: [{ label: 'Eng', value: 'eng' }, { label: 'Sales', value: 'sales' }], liveSlotPublic: false },
    { name: 'perks', type: 'array', fields: [{ name: 'label', type: 'text', required: true, liveSlotPublic: false }], liveSlotPublic: false },
  ],
}

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('buildJsonSchemaPreview', () => {
  it('returns a Draft 2020-12 object schema', () => {
    const s = buildJsonSchemaPreview(jobs) as any
    expect(s.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(s.type).toBe('object')
    expect(s.additionalProperties).toBe(false)
    expect(s.required).toEqual(['jobTitle'])
    expect(s.properties.jobTitle).toMatchObject({ type: 'string', minLength: 3 })
    expect(s.properties.salary).toMatchObject({ type: 'number', minimum: 0 })
    expect(s.properties.department.enum).toEqual(['eng', 'sales'])
    expect(s.properties.perks.items).toMatchObject({ type: 'object', required: ['label'], additionalProperties: false })
  })

  it('covers all 14 field types and tolerates empty or partial drafts', () => {
    const fields = BUILTIN_CUSTOM_FIELD_TYPES.map((type, i) => ({ name: `f${i}`, type, liveSlotPublic: false }))
    const s = buildJsonSchemaPreview({ slug: 'all', fields }) as any
    expect(Object.keys(s.properties)).toHaveLength(14)
    expect(() => buildJsonSchemaPreview({})).not.toThrow()
    expect(() => buildJsonSchemaPreview({ fields: [{ type: 'text' }, {}] })).not.toThrow()
    expect(() => buildTypeScriptInterfacePreview({ fields: [{}] })).not.toThrow()
  })
})

describe('buildTypeScriptInterfacePreview', () => {
  it('marks optional fields and unions selects', () => {
    const ts = buildTypeScriptInterfacePreview(jobs)
    expect(ts).toContain('export interface JobListings {')
    expect(ts).toContain('  jobTitle: string;')
    expect(ts).toContain('  salary?: number;')
    expect(ts).toContain('  department?: "eng" | "sales";')
    expect(ts).toContain('perks?: Array<{')
  })
})

describe('LiveJsonSchemaPreview', () => {
  it('renders without fetch or dynamic evaluation and switches tabs with the keyboard', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const evalSpy = vi.spyOn(globalThis, 'eval')
    render(<LiveJsonSchemaPreview schema={jobs} />)
    expect(screen.getByTestId('engine-badge').textContent).toBe('jsonb')
    expect(screen.getByTestId('field-count-badge').textContent).toBe('4 fields')
    expect(screen.getByTestId('json-preview').textContent).toContain('"jobTitle"')
    const tsTab = screen.getByRole('tab', { name: 'TypeScript Interface' })
    fireEvent.click(tsTab)
    expect((await screen.findByTestId('ts-preview')).textContent).toContain('interface JobListings')
    tsTab.focus()
    fireEvent.keyDown(tsTab, { key: 'ArrowLeft' })
    const jsonTab = screen.getByRole('tab', { name: 'JSON Schema' })
    await waitFor(() => expect(document.activeElement).toBe(jsonTab))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(evalSpy).not.toHaveBeenCalled()
  })

  it('announces copies without navigator.clipboard', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    render(<LiveJsonSchemaPreview schema={jobs} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    })
    const status = screen.getByTestId('preview-status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('JSON Schema copied')
  })
})

describe('properties', () => {
  it('Feature: v1-m4, Property 12: preview builders are deterministic', () => {
    const r = rng(12)
    for (let i = 0; i < 120; i++) {
      const fields = Array.from({ length: Math.floor(r() * 10) }, (_, j) => ({
        name: `f${j}_${Math.floor(r() * 100)}`,
        type: BUILTIN_CUSTOM_FIELD_TYPES[Math.floor(r() * BUILTIN_CUSTOM_FIELD_TYPES.length)] as string,
        required: r() > 0.5,
        options: [{ label: 'A', value: 'a' }],
        liveSlotPublic: false,
      }))
      const schema = { slug: `s${i}`, label: `S ${i}`, fields }
      expect(JSON.stringify(buildJsonSchemaPreview(schema))).toBe(JSON.stringify(buildJsonSchemaPreview(schema)))
      expect(buildTypeScriptInterfacePreview(schema)).toBe(buildTypeScriptInterfacePreview(schema))
    }
  })
})
