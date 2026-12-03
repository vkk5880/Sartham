// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomFieldDefinition } from '@sartham/sdk/schemas/customEntryContracts'
import { FIELD_PALETTE_ITEMS, FieldEditor, toFieldName } from '@/components/schema-builder/FieldEditor'

afterEach(() => cleanup())

function Harness(props: { initial?: CustomFieldDefinition[]; onChange: (f: CustomFieldDefinition[]) => void; storageEngine?: string; availableSchemaSlugs?: string[]; withSlot?: boolean }) {
  const [fields, setFields] = React.useState<CustomFieldDefinition[]>(props.initial ?? [])
  return (
    <div className="cms-admin-surface">
      <FieldEditor
        fields={fields}
        storageEngine={props.storageEngine}
        availableSchemaSlugs={props.availableSchemaSlugs}
        renderValidation={props.withSlot ? (field) => <p data-testid="slot">rules for {field.name}</p> : undefined}
        onChange={(next) => {
          setFields(next)
          props.onChange(next)
        }}
      />
    </div>
  )
}

async function pick(trigger: HTMLElement, label: string) {
  fireEvent.click(trigger)
  const option = await screen.findByRole('option', { name: label })
  fireEvent.pointerMove(option)
  fireEvent.mouseMove(option)
  fireEvent.click(option)
}

const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)?.[0] as CustomFieldDefinition[]
const hasUiKey = (fields: CustomFieldDefinition[]): boolean => fields.some((f) => '_uiKey' in f || hasUiKey(f.fields ?? []))

async function addNamed(type: string, name: string) {
  fireEvent.click(screen.getByRole('button', { name: `Add ${FIELD_PALETTE_ITEMS.find((p) => p.type === type)!.label} field` }))
  const input = (await screen.findByLabelText('Field name')) as HTMLInputElement
  fireEvent.change(input, { target: { value: name } })
  return input
}

function closeInspector() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
}

describe('toFieldName', () => {
  it('formats camelCase for jsonb and snake_case for table', () => {
    expect(toFieldName('Job Title')).toBe('jobTitle')
    expect(toFieldName('jobTitle')).toBe('jobTitle')
    expect(toFieldName('Job Title', 'table')).toBe('job_title')
    expect(toFieldName('jobTitle', 'table')).toBe('job_title')
    expect(toFieldName('9lives')).toBe('lives')
  })
})

describe('FieldEditor', () => {
  it('shows all 14 field types in the palette', () => {
    render(<Harness onChange={vi.fn()} />)
    expect(FIELD_PALETTE_ITEMS).toHaveLength(14)
    for (const item of FIELD_PALETTE_ITEMS) expect(screen.getByRole('button', { name: `Add ${item.label} field` })).toBeTruthy()
  })

  it('adds fields, reorders with Move Up and strips _uiKey from emitted fields', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    await addNamed('text', 'jobTitle')
    closeInspector()
    await addNamed('number', 'salary')
    closeInspector()
    await addNamed('select', 'department')
    fireEvent.change(screen.getByLabelText('Options (one per line)'), { target: { value: 'Engineering\nSales\nSupport' } })
    closeInspector()
    await addNamed('richText', 'description')
    closeInspector()
    await addNamed('boolean', 'remote')
    closeInspector()
    let emitted = last(onChange)
    expect(emitted.map((f) => f.name)).toEqual(['jobTitle', 'salary', 'department', 'description', 'remote'])
    expect(emitted.find((f) => f.name === 'department')?.options?.map((o) => o.value)).toEqual(['engineering', 'sales', 'support'])
    fireEvent.click(await screen.findByRole('button', { name: 'Move salary up' }))
    emitted = last(onChange)
    expect(emitted.map((f) => f.name).slice(0, 2)).toEqual(['salary', 'jobTitle'])
    expect(hasUiKey(emitted)).toBe(false)
  })

  it('strips _uiKey from nested sub-fields', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    await addNamed('array', 'perks')
    fireEvent.click(screen.getByRole('button', { name: 'Add sub-field' }))
    const emitted = last(onChange)
    expect(emitted[0]?.fields?.map((f) => f.name)).toEqual(['item1'])
    expect(hasUiKey(emitted)).toBe(false)
  })

  it('edits name, required and liveSlotPublic in the Sheet without losing focus', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const input = await addNamed('text', 'job')
    input.focus()
    fireEvent.change(input, { target: { value: 'jobTitle' } })
    expect(document.activeElement).toBe(screen.getByLabelText('Field name'))
    const live = screen.getByRole('switch', { name: 'Expose in Public LiveSlots' })
    expect(live.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(live)
    fireEvent.click(screen.getByRole('switch', { name: 'Required' }))
    expect(last(onChange)[0]).toMatchObject({ name: 'jobTitle', required: true, liveSlotPublic: true })
    expect(screen.getByTestId('field-inspector')).toBeTruthy()
    expect(screen.queryByRole('switch', { name: /localized/i })).toBeNull()
    expect(screen.queryByText(/localized/i)).toBeNull()
  })

  it('disables unique on non-scalar types and clears it on type change', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    await addNamed('text', 'code')
    fireEvent.click(screen.getByRole('switch', { name: 'Unique' }))
    expect(last(onChange)[0]?.validation).toEqual({ unique: true })
    await pick(screen.getByTestId('field-type'), 'Rich text')
    expect(last(onChange)[0]?.validation).toBeUndefined()
    const unique = screen.getByRole('switch', { name: 'Unique' })
    expect(unique.hasAttribute('disabled') || unique.getAttribute('aria-disabled') === 'true' || unique.hasAttribute('data-disabled')).toBe(true)
    for (const label of ['Array', 'JSON', 'Checkbox group', 'Tags', 'Relationship', 'Upload', 'Textarea', 'Boolean']) {
      await pick(screen.getByTestId('field-type'), label)
      const sw = screen.getByRole('switch', { name: 'Unique' })
      expect(sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true' || sw.hasAttribute('data-disabled'), label).toBe(true)
    }
  })

  it('blocks duplicate names at one level and formats snake_case for table', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} storageEngine="table" />)
    await addNamed('text', 'Job Title')
    expect(last(onChange)[0]?.name).toBe('job_title')
    closeInspector()
    await addNamed('text', 'job_title')
    expect(screen.getByRole('alert').textContent).toMatch(/already exists/)
    expect(last(onChange).map((f) => f.name)).toEqual(['job_title', 'field_2'])
  })

  it('offers relation targets with hasMany and upload presets', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} availableSchemaSlugs={['job-listings']} />)
    await addNamed('relationship', 'owner')
    fireEvent.click(screen.getByTestId('relation-target'))
    for (const t of ['users', 'pages', 'posts', 'media', 'job-listings']) expect(await screen.findByRole('option', { name: t })).toBeTruthy()
    const opt = screen.getByRole('option', { name: 'job-listings' })
    fireEvent.pointerMove(opt)
    fireEvent.mouseMove(opt)
    fireEvent.click(opt)
    fireEvent.click(screen.getByRole('switch', { name: 'Allow many' }))
    expect(last(onChange)[0]).toMatchObject({ relationTo: 'job-listings', hasMany: true })
    await pick(screen.getByTestId('field-type'), 'Upload')
    fireEvent.click(screen.getByTestId('media-preset'))
    for (const p of ['image', 'document', 'video', 'any']) expect(await screen.findByRole('option', { name: p })).toBeTruthy()
  })

  it('labels every row action and mounts the validation slot', async () => {
    render(<Harness onChange={vi.fn()} withSlot initial={[{ name: 'title', type: 'text', liveSlotPublic: false }]} />)
    for (const name of ['Move title up', 'Move title down', 'Edit title', 'Remove title']) expect(screen.getByRole('button', { name })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    expect((await screen.findByTestId('slot')).textContent).toBe('rules for title')
  })
})
