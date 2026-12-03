// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts'
import {
  CollectionEditor,
  DEFAULT_SCHEMA_RBAC_RULES,
  createDefaultSchemaDefinition,
  toSchemaSlug,
  validateCollectionSlug,
} from '@/components/schema-builder/CollectionEditor'

afterEach(() => cleanup())

function Harness({ initial, onChange, isEditingExisting }: { initial: CustomSchemaDefinition; onChange: (v: CustomSchemaDefinition) => void; isEditingExisting?: boolean }) {
  const [value, setValue] = React.useState(initial)
  return (
    <div className="cms-admin-surface">
      <CollectionEditor
        value={value}
        isEditingExisting={isEditingExisting}
        onChange={(next) => {
          setValue(next)
          onChange(next)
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

describe('CollectionEditor helpers', () => {
  it('defaults new schemas to editor read/create/update and superadmin delete', () => {
    expect(DEFAULT_SCHEMA_RBAC_RULES).toEqual({ read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' })
    expect(createDefaultSchemaDefinition().rbacRules).toEqual(DEFAULT_SCHEMA_RBAC_RULES)
  })

  it('builds and validates slugs', () => {
    expect(toSchemaSlug('Job Postings')).toBe('job-postings')
    expect(toSchemaSlug('Job Postings', 'table')).toBe('job_postings')
    expect(validateCollectionSlug('posts')).toMatch(/reserved/)
    expect(validateCollectionSlug('ext_events')).toMatch(/ext_/)
    expect(validateCollectionSlug('__proto__')).not.toBeNull()
    expect(validateCollectionSlug('job-postings', 'table')).toMatch(/SQL-safe/)
    expect(validateCollectionSlug('a'.repeat(60), 'table')).toMatch(/59/)
    expect(validateCollectionSlug('job_postings', 'table')).toBeNull()
  })
})

describe('CollectionEditor', () => {
  it('auto-generates the slug from the label and normalizes it for table storage', async () => {
    const onChange = vi.fn()
    render(<Harness initial={createDefaultSchemaDefinition()} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Job Postings' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'Job Postings', slug: 'job-postings' }))
    await pick(screen.getByTestId('storage-engine'), 'Table (ext_<slug>)')
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ storageEngine: 'table', slug: 'job_postings' }))
  })

  it('shows inline errors for reserved and invalid slugs', () => {
    render(<Harness initial={createDefaultSchemaDefinition()} onChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'posts' } })
    expect(screen.getByRole('alert').textContent).toMatch(/reserved/)
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'ext_events' } })
    expect(screen.getByRole('alert').textContent).toMatch(/ext_/)
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'constructor' } })
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('withholds public RBAC changes until confirmed and reverts on cancel', async () => {
    const onChange = vi.fn()
    render(<Harness initial={{ ...createDefaultSchemaDefinition(), slug: 'jobs', label: 'Jobs' }} onChange={onChange} />)
    for (const action of ['read', 'create', 'update'] as const) {
      onChange.mockClear()
      await pick(screen.getByTestId(`rbac-${action}`), 'public')
      expect(onChange).not.toHaveBeenCalled()
      const dialog = screen.getByRole('alertdialog')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByTestId(`rbac-${action}`).textContent).toContain('editor')
    }
    await pick(screen.getByTestId('rbac-read'), 'public')
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Make public' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ rbacRules: expect.objectContaining({ read: 'public' }) }))
    onChange.mockClear()
    await pick(screen.getByTestId('rbac-delete'), 'editor')
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ rbacRules: expect.objectContaining({ delete: 'editor' }) }))
  })

  it('locks slug and storage engine when editing an existing schema', () => {
    const onChange = vi.fn()
    render(<Harness initial={{ ...createDefaultSchemaDefinition(), slug: 'jobs', label: 'Jobs' }} onChange={onChange} isEditingExisting />)
    const slug = screen.getByLabelText(/^Slug/) as HTMLInputElement
    expect(slug.disabled).toBe(true)
    expect(screen.getAllByText('Locked')).toHaveLength(2)
    const engine = screen.getByTestId('storage-engine')
    expect(engine.hasAttribute('disabled') || engine.getAttribute('aria-disabled') === 'true' || engine.hasAttribute('data-disabled')).toBe(true)
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Jobs Board' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'Jobs Board', slug: 'jobs' }))
  })

  it('keeps Select portals inside .cms-admin-surface', async () => {
    render(<Harness initial={createDefaultSchemaDefinition()} onChange={vi.fn()} />)
    fireEvent.click(screen.getByTestId('rbac-read'))
    const option = await screen.findByRole('option', { name: 'superadmin' })
    expect(option.closest('.cms-admin-surface')).not.toBeNull()
  })
})
