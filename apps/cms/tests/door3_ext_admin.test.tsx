// @vitest-environment jsdom
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness'

const state = vi.hoisted(() => ({ headers: new Headers(), listCalls: 0, user: null as any, payload: null as any }))
vi.mock('next/headers', () => ({ headers: async () => state.headers }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;${to}` })
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))
// Test stand-in for the M2B shell (real shell is covered by admin_custom_view_shell.test.ts). It follows the
// requireAdminRole contract: no user redirects to login, a role outside allowedRoles gets the 403 panel.
// JWT login is avoided because jose rejects jsdom's Uint8Array realm.
vi.mock('@/lib/admin/renderAdminCustomView', () => ({
  renderAdminCustomView: async (opts: any) => {
    const { redirect } = await import('next/navigation')
    if (!state.user) redirect('/admin/login')
    const roles: string[] = state.user.roles ?? []
    if (!roles.some((r) => opts.allowedRoles.includes(r))) return <div data-admin-forbidden="403" />
    const children = await opts.render({ payload: state.payload, user: state.user, roles, params: (await opts.params) ?? {}, searchParams: (await opts.searchParams) ?? {} })
    return <div className="cms-admin-surface">{children}</div>
  },
}))
vi.mock('@/lib/schemas/extQueryExecutor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/schemas/extQueryExecutor')>()
  return {
    ...actual,
    listEntries: (...args: Parameters<typeof actual.listEntries>) => {
      state.listCalls += 1
      return actual.listEntries(...args)
    },
  }
})

import CustomExtAdminPage from '@/app/(payload)/admin/custom/ext/[pluginId]/page'
import {
  DynamicEntryManager,
  getDynamicFieldControl,
  listRegisteredDynamicFieldControls,
  registerDynamicFieldControl,
  resetDynamicFieldControls,
} from '@/components/schema-builder/DynamicEntryManager'
import { actorFromUser, createEntry } from '@/lib/schemas/extQueryExecutor'
import { publishSchema } from '@/lib/schemas/schemaLifecycle'

let h: PayloadHarness
const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'editor' }

const users: Record<string, any> = {}
function as(role?: string) {
  state.user = role ? users[role] : null
}
async function page(pluginId: string) {
  return render(await CustomExtAdminPage({ params: { pluginId } }))
}

beforeAll(async () => {
  h = await bootPayload('cms-m4-door3-')
  state.payload = h.payload
  for (const role of ['superadmin', 'editor', 'member']) users[role] = await createUser(h.payload, [role])
  await publishSchema(h.payload, {
    definition: { slug: 'properties', label: 'Properties', puckTemplateSlug: 'property', rbacRules: rbac, fields: [{ name: 'title', type: 'text', required: true }, { name: 'price', type: 'number' }] },
  })
  await publishSchema(h.payload, { definition: { slug: 'secrets', label: 'Secrets', rbacRules: { ...rbac, read: 'superadmin' }, fields: [{ name: 'title', type: 'text' }] } })
  await createEntry(h.payload, 'properties', { slug: 'villa', status: 'published', title: 'Villa', price: 10 }, actorFromUser({ id: 1, roles: ['editor'] }))
  const plugins = path.join(h.dir, 'plugins')
  fs.mkdirSync(path.join(plugins, 'bookings-pro'), { recursive: true })
  fs.writeFileSync(path.join(plugins, 'bookings-pro', 'manifest.json'), JSON.stringify({ slug: 'bookings-pro', name: 'Bookings Pro', version: '1.2.0', license: 'MIT', runtime: 'wasm', entrypoints: { ui: 'dist/ui.esm.js' } }))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-door3-out-'))
  fs.writeFileSync(path.join(outside, 'manifest.json'), '{}')
  fs.symlinkSync(outside, path.join(plugins, 'evil-link'))
  fs.mkdirSync(path.join(plugins, 'properties'))
  fs.writeFileSync(path.join(plugins, 'properties', 'manifest.json'), JSON.stringify({ id: 'properties', name: 'Shadow' }))
}, 120_000)
afterAll(async () => h?.cleanup())
afterEach(() => {
  cleanup()
  resetDynamicFieldControls()
})

describe('Door 3 page', () => {
  it('redirects unauthenticated callers and 404s traversal ids', async () => {
    as()
    await expect(CustomExtAdminPage({ params: { pluginId: 'properties' } })).rejects.toThrow(/NEXT_REDIRECT:\/admin\/login/)
    as('editor')
    for (const id of ['../etc', '..', 'a/b', 'Bad']) {
      cleanup()
      const { container } = await page(id)
      expect(container.querySelector('[data-door3-status="404"]'), id).not.toBeNull()
    }
  })

  it('shows a 409 warning for symlink escapes and schema/plugin collisions without CRUD', async () => {
    as('superadmin')
    let r = await page('evil-link')
    expect(r.container.querySelector('[data-door3-status="409"]')).not.toBeNull()
    cleanup()
    const before = state.listCalls
    r = await page('properties')
    expect(r.container.querySelector('[data-door3-status="409"]')).not.toBeNull()
    expect(r.container.querySelector('[data-door3-schema]')).toBeNull()
    expect(state.listCalls).toBe(before)
    fs.rmSync(path.join(h.dir, 'plugins', 'properties'), { recursive: true })
  })

  it('gates a plugin to superadmins and fails closed until it is consented (V2-M1 6.3.5)', async () => {
    as('editor')
    let r = await page('bookings-pro')
    expect(r.container.querySelector('[data-door3-status="403"]')).not.toBeNull()
    cleanup()
    as('member')
    r = await page('bookings-pro')
    expect(r.container.querySelector('[data-admin-forbidden="403"]')).not.toBeNull()
    cleanup()
    as('superadmin')
    r = await page('bookings-pro')
    expect(r.container.querySelector('[data-door3-status="403"]')?.textContent).toContain('Bookings Pro')
    expect(r.container.querySelector('iframe')).toBeNull()
    expect(r.container.querySelector('script')).toBeNull()
  })

  it('loads schema entries through the executor after the read check', async () => {
    as('editor')
    const before = state.listCalls
    let r = await page('properties')
    expect(state.listCalls).toBe(before + 1)
    const manager = r.container.querySelector('[data-door3-schema="properties"]')
    expect(manager?.closest('.cms-admin-surface')).not.toBeNull()
    expect(within(manager as HTMLElement).getByText('villa')).toBeTruthy()
    cleanup()
    r = await page('secrets')
    expect(r.container.querySelector('[data-door3-status="403"]')).not.toBeNull()
    expect(state.listCalls).toBe(before + 1)
    cleanup()
    r = await page('nothing-here')
    expect(r.container.querySelector('[data-door3-status="404"]')?.closest('.cms-admin-surface')).not.toBeNull()
  })
})

describe('DynamicEntryManager', () => {
  const allTypes = ['text', 'textarea', 'number', 'boolean', 'date', 'select', 'radio', 'checkboxGroup', 'tags', 'richText', 'relationship', 'upload', 'array', 'json']
  const schema = {
    slug: 'properties',
    label: 'Properties',
    storageEngine: 'jsonb',
    puckTemplateSlug: 'property',
    fields: [
      { name: 'title', type: 'text', required: true, liveSlotPublic: false },
      { name: 'loc', type: 'ext:geo:point', liveSlotPublic: false },
    ],
  }
  const entries = [
    { id: 7, slug: 'villa', status: 'published', data: { title: 'Villa', loc: { lat: 1, lng: 2 } } },
    { id: 8, slug: 'flat', status: 'draft', data: { title: 'Flat' } },
  ]

  function mockFetch() {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fn = vi.fn(async (url: any, init: any = {}) => {
      calls.push({ url: String(url), init })
      if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ docs: entries }), { status: 200 })
      if (init.method === 'POST' && String(init.body).includes('"bad"')) {
        return new Response(JSON.stringify({ error: 'Validation failed.', details: [{ path: 'title', message: 'Too short' }] }), { status: 400 })
      }
      return new Response(JSON.stringify({ doc: entries[0] }), { status: 200 })
    })
    return { fn: fn as unknown as typeof fetch, calls }
  }

  it('pre-registers 14 controls and supports custom ones', () => {
    expect(listRegisteredDynamicFieldControls()).toEqual([...allTypes].sort())
    const Point = ({ id, value, onChange }: any) => <input id={id} data-testid="geo" value={JSON.stringify(value ?? null)} onChange={(e) => onChange(JSON.parse(e.target.value))} />
    registerDynamicFieldControl('ext:geo:point', Point)
    expect(getDynamicFieldControl('ext:geo:point')).toBe(Point)
    resetDynamicFieldControls()
    expect(getDynamicFieldControl('ext:geo:point')).toBeUndefined()
  })

  it('renders every built-in control', async () => {
    const fields = allTypes.map((type, i) => ({ name: `f${i}`, type, liveSlotPublic: false, ...(type === 'select' || type === 'radio' || type === 'checkboxGroup' ? { options: [{ label: 'A', value: 'a' }] } : {}) }))
    render(<DynamicEntryManager schema={{ ...schema, fields }} initialEntries={[]} fetchImpl={mockFetch().fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'New entry' }))
    const dialog = await screen.findByRole('dialog')
    for (let i = 0; i < allTypes.length; i++) expect(dialog.querySelector(`[data-field="f${i}"] [id]`), allTypes[i]).not.toBeNull()
    expect(within(dialog).queryByRole('note')).toBeNull()
  })

  it('shows a notice for unknown types, keeps the raw value and sends custom control values', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={schema} initialEntries={entries} fetchImpl={fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit villa' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('note').textContent).toContain('ext:geo:point')
    expect(within(dialog).getByTestId('raw-loc').textContent).toBe('{"lat":1,"lng":2}')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    const patch = calls.find((c) => c.init.method === 'PATCH')!
    expect(patch.url).toBe('/api/ext/properties/7?by=id')
    expect(JSON.parse(String(patch.init.body)).data.loc).toEqual({ lat: 1, lng: 2 })
    cleanup()

    registerDynamicFieldControl('ext:geo:point', ({ id, onChange }: any) => (
      <button type="button" id={id} onClick={() => onChange({ lat: 5, lng: 6 })}>
        set-point
      </button>
    ))
    const second = mockFetch()
    render(<DynamicEntryManager schema={schema} initialEntries={entries} fetchImpl={second.fn} />)
    fireEvent.click(screen.getByRole('button', { name: 'New entry' }))
    const d2 = await screen.findByRole('dialog')
    fireEvent.change(within(d2).getByLabelText('Entry slug'), { target: { value: 'new-one' } })
    fireEvent.click(within(d2).getByText('set-point'))
    await act(async () => {
      fireEvent.click(within(d2).getByRole('button', { name: 'Save' }))
    })
    const created = second.calls.find((c) => c.init.method === 'POST')!
    expect(created.url).toBe('/api/ext/properties')
    expect(JSON.parse(String(created.init.body))).toMatchObject({ slug: 'new-one', data: { loc: { lat: 5, lng: 6 } } })
  })

  it('deletes and archives by id and shows inline errors with aria-live feedback', async () => {
    const { fn, calls } = mockFetch()
    render(<DynamicEntryManager schema={schema} initialEntries={entries} fetchImpl={fn} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete villa' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Archive flat' }))
    })
    const deletes = calls.filter((c) => c.init.method === 'DELETE').map((c) => c.url)
    expect(deletes).toEqual(['/api/ext/properties/7?by=id', '/api/ext/properties/8?by=id&soft=true'])
    expect(screen.getByTestId('door3-status').getAttribute('aria-live')).toBe('polite')
    fireEvent.click(screen.getByRole('button', { name: 'New entry' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Entry slug'), { target: { value: 'bad' } })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    })
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Too short'))
  })

  it('links drafts to preview, published to view, and badges missing templates', () => {
    const { container, unmount } = render(<DynamicEntryManager schema={schema} initialEntries={entries} fetchImpl={mockFetch().fn} />)
    expect(container.querySelector('a[href="/properties/villa"]')?.textContent).toBe('View')
    expect(container.querySelector('a[href="/__preview/properties/flat"]')?.textContent).toBe('Preview')
    unmount()
    render(<DynamicEntryManager schema={{ ...schema, puckTemplateSlug: null }} initialEntries={entries} fetchImpl={mockFetch().fn} />)
    expect(screen.getAllByText('No template linked')).toHaveLength(2)
  })

  it('filters by search and status and paginates', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, slug: `item-${i}`, status: i % 2 ? 'draft' : 'published', data: { title: `T${i}` } }))
    render(<DynamicEntryManager schema={schema} initialEntries={many} fetchImpl={mockFetch().fn} />)
    expect(screen.getByTestId('page-indicator').textContent).toBe('Page 1 of 3')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByTestId('page-indicator').textContent).toBe('Page 2 of 3')
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'draft' } })
    expect(screen.getByTestId('page-indicator').textContent).toBe('Page 1 of 2')
    fireEvent.change(screen.getByLabelText('Search entries'), { target: { value: 'item-13' } })
    expect(screen.getAllByRole('row')).toHaveLength(2)
  })

  it('imports nothing from the frontend plane', () => {
    for (const file of ['src/components/schema-builder/DynamicEntryManager.tsx', 'src/app/(payload)/admin/custom/ext/[pluginId]/page.tsx']) {
      const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')
      expect(src, file).not.toMatch(/@\/app\/\(frontend\)|globals\.css|@\/themes\//)
    }
    expect(fs.readFileSync(path.resolve(__dirname, '../src/components/schema-builder/DynamicEntryManager.tsx'), 'utf8')).not.toMatch(/@payloadcms\//)
  })
})

describe('DynamicEntryManager stale form state (FIX-15)', () => {
  const schema = {
    slug: 'listings',
    label: 'Listings',
    storageEngine: 'jsonb',
    puckTemplateSlug: 'listing',
    fields: [
      { name: 'title', type: 'text', liveSlotPublic: false },
      { name: 'meta', type: 'json', liveSlotPublic: false },
    ],
  }
  const entries = [
    { id: 1, slug: 'alpha', status: 'draft', data: { title: 'Alpha', meta: { a: 1 } } },
    { id: 2, slug: 'beta', status: 'draft', data: { title: 'Beta', meta: { b: 2 } } },
  ]
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ docs: entries }), { status: 200 })) as unknown as typeof fetch
  const jsonBox = (dialog: HTMLElement) => dialog.querySelector('[data-field="meta"] textarea') as HTMLTextAreaElement
  // The open dialog is modal, so the table behind it is aria-hidden; click it directly.
  const editWhileOpen = (slug: string) => fireEvent.click(screen.getByRole('button', { name: `Edit ${slug}`, hidden: true }))

  it('replaces an unsaved, invalid JSON draft when another entry is opened', async () => {
    render(<DynamicEntryManager schema={schema} initialEntries={entries} fetchImpl={fetchImpl} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit alpha' }))
    let dialog = await screen.findByRole('dialog')
    expect(JSON.parse(jsonBox(dialog).value)).toEqual({ a: 1 })
    fireEvent.change(jsonBox(dialog), { target: { value: '{"a": 1, oops' } })
    expect(jsonBox(dialog).getAttribute('aria-invalid')).toBe('true')

    editWhileOpen('beta')
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Edit beta' })).toBeTruthy()
    expect(JSON.parse(jsonBox(dialog).value)).toEqual({ b: 2 })
    expect(jsonBox(dialog).getAttribute('aria-invalid')).toBeNull()
    expect((within(dialog).getByLabelText('Entry slug') as HTMLInputElement).value).toBe('beta')

    fireEvent.click(screen.getByRole('button', { name: 'New entry', hidden: true }))
    dialog = await screen.findByRole('dialog')
    expect(jsonBox(dialog).value).toBe('')
    expect(jsonBox(dialog).getAttribute('aria-invalid')).toBeNull()
  })

  it('JsonControl follows external value changes but keeps the text the user typed', () => {
    const Json = getDynamicFieldControl('json')!
    const emitted: unknown[] = []
    function Harness() {
      const [value, setValue] = React.useState<unknown>({ a: 1 })
      return (
        <>
          <button type="button" onClick={() => setValue({ z: 9 })}>
            replace
          </button>
          <Json
            id="meta"
            field={{ name: 'meta', type: 'json', liveSlotPublic: false } as never}
            value={value}
            invalid={false}
            onChange={(next) => {
              emitted.push(next)
              setValue(next)
            }}
          />
        </>
      )
    }
    const { container } = render(<Harness />)
    const box = () => container.querySelector('textarea') as HTMLTextAreaElement
    expect(JSON.parse(box().value)).toEqual({ a: 1 })

    // A value the control emitted itself must not reformat what the user typed.
    fireEvent.change(box(), { target: { value: '{"a":2}' } })
    expect(emitted.at(-1)).toEqual({ a: 2 })
    expect(box().value).toBe('{"a":2}')

    // An invalid draft is dropped once the parent supplies a new value.
    fireEvent.change(box(), { target: { value: '{nope' } })
    expect(box().getAttribute('aria-invalid')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'replace' }))
    expect(JSON.parse(box().value)).toEqual({ z: 9 })
    expect(box().getAttribute('aria-invalid')).toBeNull()

    // Clearing emits null and leaves the box empty.
    fireEvent.change(box(), { target: { value: '' } })
    expect(emitted.at(-1)).toBeNull()
    expect(box().value).toBe('')
  })
})
