// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomFieldDefinition, CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts'
import { ValidationRules, buildZodPreviewExpression, validateRegexDraft } from '@/components/schema-builder/ValidationRules'
import { TemplateLinker, formatCustomLiveSlotToken, formatEntryRoutePattern } from '@/components/schema-builder/TemplateLinker'
import { SchemaBuilderShell } from '@/components/schema-builder/SchemaBuilderShell'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function RulesHarness({ initial, onChange }: { initial: CustomFieldDefinition; onChange: (v: unknown) => void }) {
  const [field, setField] = React.useState(initial)
  return (
    <ValidationRules
      field={field}
      onChange={(validation) => {
        setField({ ...field, validation })
        onChange(validation)
      }}
    />
  )
}

async function pick(trigger: HTMLElement, label: string) {
  fireEvent.click(trigger)
  const option = await screen.findByRole('option', { name: label })
  fireEvent.pointerMove(option)
  fireEvent.mouseMove(option)
  fireEvent.click(option)
}

const text = (name: string, extra: Partial<CustomFieldDefinition> = {}): CustomFieldDefinition => ({ name, type: 'text', liveSlotPublic: false, ...extra })

describe('ValidationRules', () => {
  it('emits unique and minLength and previews the Zod expression', () => {
    const onChange = vi.fn()
    render(<RulesHarness initial={text('jobTitle')} onChange={onChange} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Unique' }))
    fireEvent.change(screen.getByLabelText('Min length'), { target: { value: '3' } })
    expect(onChange).toHaveBeenLastCalledWith({ minLength: 3, unique: true })
    expect(screen.getByTestId('zod-preview').textContent).toContain('z.string().min(3)')
  })

  it('omits format when switched back to none', async () => {
    const onChange = vi.fn()
    render(<RulesHarness initial={text('email')} onChange={onChange} />)
    await pick(screen.getByTestId('validation-format'), 'Email')
    expect(onChange).toHaveBeenLastCalledWith({ format: 'email' })
    await pick(screen.getByTestId('validation-format'), 'None')
    const last = onChange.mock.calls.at(-1)?.[0]
    expect(last === undefined || !('format' in last)).toBe(true)
  })

  it('warns on malformed and ReDoS-unsafe patterns', () => {
    render(<RulesHarness initial={text('code')} onChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Pattern'), { target: { value: '[unclosed' } })
    expect(screen.getByRole('alert').textContent).toMatch(/not a valid/)
    fireEvent.change(screen.getByLabelText('Pattern'), { target: { value: '(a+)+' } })
    expect(screen.getByRole('alert').textContent).toMatch(/backtracking/)
    expect(validateRegexDraft('^[A-Z]{2,4}$')).toBeNull()
  })

  it('disables unique with an explanation on unsupported types', () => {
    render(<RulesHarness initial={{ name: 'body', type: 'richText', liveSlotPublic: false }} onChange={vi.fn()} />)
    const sw = screen.getByRole('switch', { name: 'Unique' })
    expect(sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true' || sw.hasAttribute('data-disabled')).toBe(true)
    expect(screen.getByTestId('unique-explanation')).toBeTruthy()
    expect(buildZodPreviewExpression({ type: 'number', required: true, validation: { min: 0 } })).toBe('z.number().min(0)')
  })
})

describe('ValidationRules state reset in the schema builder (FIX-15)', () => {
  async function addField(type: string, name: string) {
    fireEvent.click(screen.getByRole('button', { name: `Add ${type} field` }))
    const input = (await screen.findByLabelText('Field name')) as HTMLInputElement
    fireEvent.change(input, { target: { value: name } })
  }
  const patternInput = () => screen.getByLabelText('Pattern') as HTMLInputElement
  const closeInspector = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  // The open inspector is modal, so the field list behind it is aria-hidden; click it directly.
  const editWhileOpen = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Edit ${name}`, hidden: true }))

  it('does not carry a draft pattern from one field into the next selected field', async () => {
    render(<SchemaBuilderShell schemas={[]} fetchImpl={vi.fn() as never} />)
    await addField('Text', 'alpha')
    fireEvent.change(patternInput(), { target: { value: '^A$' } })
    closeInspector()
    await addField('Text', 'beta')
    expect((screen.getByLabelText('Field name') as HTMLInputElement).value).toBe('beta')
    expect(patternInput().value).toBe('')

    // Switch selection while the inspector stays open: ValidationRules must remount for the new field.
    editWhileOpen('alpha')
    expect((screen.getByLabelText('Field name') as HTMLInputElement).value).toBe('alpha')
    expect(patternInput().value).toBe('^A$')
    editWhileOpen('beta')
    expect(patternInput().value).toBe('')
  })

  it('drops an invalid unsaved pattern draft when another field is selected', async () => {
    render(<SchemaBuilderShell schemas={[]} fetchImpl={vi.fn() as never} />)
    await addField('Text', 'alpha')
    closeInspector()
    await addField('Text', 'beta')
    fireEvent.change(patternInput(), { target: { value: '[unclosed' } })
    expect(screen.getByRole('alert').textContent).toMatch(/not a valid/)
    editWhileOpen('alpha')
    expect(patternInput().value).toBe('')
    expect(screen.queryByText(/not a valid regular expression/)).toBeNull()
  })
})

function LinkerHarness({ initial }: { initial: CustomSchemaDefinition }) {
  const [schema, setSchema] = React.useState(initial)
  return (
    <>
      <button type="button" onClick={() => setSchema({ ...schema, storageEngine: 'table' })}>
        to-table
      </button>
      <TemplateLinker schema={schema} onChange={(patch) => setSchema({ ...schema, ...patch })} />
    </>
  )
}

const jobs: CustomSchemaDefinition = {
  slug: 'job-listings',
  label: 'Jobs',
  storageEngine: 'jsonb',
  ownerKind: 'user',
  status: 'draft',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
  fields: [text('jobTitle', { liveSlotPublic: true }), text('internalNotes', { liveSlotPublic: false })],
}

describe('TemplateLinker', () => {
  it('shows tokens only for liveSlotPublic fields and copies without navigator.clipboard', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    render(<LinkerHarness initial={jobs} />)
    const tokens = screen.getAllByTestId('live-token').map((n) => n.textContent)
    expect(tokens).toEqual(['{{live:job-listings:jobTitle:id}}'])
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy token for jobTitle' }))
    })
    const status = screen.getByTestId('linker-status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('Copied')
  })

  it('shows an empty state with no exposed field', () => {
    render(<LinkerHarness initial={{ ...jobs, fields: [text('internalNotes')] }} />)
    expect(screen.getByTestId('no-live-fields')).toBeTruthy()
    expect(screen.queryByTestId('live-token')).toBeNull()
  })

  it('links templates to the entry route and switches tokens to ext_ for table', () => {
    render(<LinkerHarness initial={jobs} />)
    fireEvent.change(screen.getByLabelText('Puck template slug'), { target: { value: 'job-post' } })
    expect((screen.getByLabelText('Puck template slug') as HTMLInputElement).value).toBe('job-post')
    expect(screen.getByTestId('entry-route').textContent).toBe('/job-listings/<entrySlug>')
    fireEvent.click(screen.getByRole('button', { name: 'to-table' }))
    expect(screen.getByTestId('live-token').textContent).toBe('{{live:ext_job-listings:jobTitle:id}}')
  })

  it('formats tokens and routes purely', () => {
    expect(formatCustomLiveSlotToken({ schemaSlug: 'events', storageEngine: 'table', fieldName: 'ticket_price' })).toBe('{{live:ext_events:ticket_price:id}}')
    expect(formatEntryRoutePattern('job-listings')).toBe('/job-listings/<entrySlug>')
  })
})
