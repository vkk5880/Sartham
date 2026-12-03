// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness'

const state = vi.hoisted(() => ({ headers: new Headers(), user: null as any, renders: 0 }))
vi.mock('next/headers', () => ({ headers: async () => state.headers }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;${to}` })
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))
// Test stand-in for the M2B shell: the real requireAdminRole decides, Payload's DefaultTemplate is skipped.
vi.mock('@/lib/admin/renderAdminCustomView', async () => {
  const { requireAdminRole, AdminAuthError } = await import('@/lib/admin/requireAdminRole')
  return {
    renderAdminCustomView: async (opts: any) => {
      let auth
      try {
        auth = await requireAdminRole(opts.allowedRoles, { loginPath: opts.loginPath })
      } catch (err) {
        if (err instanceof AdminAuthError && err.status === 403) return <div data-admin-forbidden="403" />
        throw err
      }
      state.renders += 1
      const children = await opts.render({ ...auth, params: (await opts.params) ?? {}, searchParams: (await opts.searchParams) ?? {} })
      return <div className="cms-admin-surface">{children}</div>
    },
  }
})

import SchemaBuilderAdminPage from '@/app/(payload)/admin/custom/schema-builder/page'
import CustomExtAdminPage from '@/app/(payload)/admin/custom/ext/[pluginId]/page'
import { POST as PUBLISH } from '@/app/(payload)/api/admin/schemas/publish/route'
import { GET as EXT_GET, PATCH as EXT_PATCH, POST as EXT_POST } from '@/app/api/ext/[...slug]/route'
import { getAdminCapabilities } from '@/lib/admin/capabilities'
import { evolveSchema } from '@/lib/schemas/schemaLifecycle'
import { deriveSingularLabel } from '@/components/schema-builder/SchemaBuilderShell'

let h: PayloadHarness
const users: Record<string, any> = {}
const calls: Array<{ method: string; url: string }> = []

function as(role?: string) {
  state.user = role ? users[role] : null
  state.headers = new Headers(role ? { authorization: 'JWT test-token', host: 'localhost:3000' } : { host: 'localhost:3000' })
}

/** Routes the shell's same-origin fetches to the real route handlers. */
const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input), 'http://localhost:3000')
  const method = (init.method ?? 'GET').toUpperCase()
  calls.push({ method, url: url.pathname + url.search })
  const headers = new Headers(init.headers)
  headers.set('authorization', 'JWT test-token')
  state.headers = headers
  const req = new Request(url, { ...init, headers })
  if (url.pathname === '/api/admin/schemas/publish') return PUBLISH(req)
  if (url.pathname === '/api/_custom_schemas') {
    const slug = url.searchParams.get('where[slug][equals]') ?? ''
    const res = await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: slug } }, overrideAccess: false, user: state.user, depth: 0 })
    return new Response(JSON.stringify(res), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.pathname.startsWith('/api/ext/')) {
    const slug = url.pathname.slice('/api/ext/'.length).split('/')
    const ctx = { params: Promise.resolve({ slug }) }
    return method === 'POST' ? EXT_POST(req, ctx) : method === 'PATCH' ? EXT_PATCH(req, ctx) : EXT_GET(req, ctx)
  }
  return new Response('{}', { status: 404 })
}) as typeof fetch

beforeAll(async () => {
  h = await bootPayload('cms-m4-builder-ui-')
  for (const role of ['superadmin', 'editor', 'member']) users[role] = await createUser(h.payload, [role])
  // Test stand-in for JWT verification: jose rejects jsdom's Uint8Array realm. Role checks stay real.
  h.payload.auth = (async ({ headers }: { headers: Headers }) => ({ user: headers.get('authorization') ? state.user : null })) as never
}, 120_000)
afterAll(async () => h?.cleanup())
afterEach(() => cleanup())

async function pick(trigger: HTMLElement, label: string) {
  fireEvent.click(trigger)
  const option = await screen.findByRole('option', { name: label })
  fireEvent.pointerMove(option)
  fireEvent.mouseMove(option)
  fireEvent.click(option)
}

async function addField(type: string, name: string) {
  fireEvent.click(screen.getByRole('button', { name: `Add ${type} field` }))
  const input = (await screen.findByLabelText('Field name')) as HTMLInputElement
  fireEvent.change(input, { target: { value: name } })
}
const closeInspector = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

async function mountShell() {
  // The page module injects no fetch; render the shell it returns with the routing fetch.
  const el = (await SchemaBuilderAdminPage()) as React.ReactElement<{ children: React.ReactElement<any> }>
  const shell = el.props.children
  return render(<div className="cms-admin-surface">{React.cloneElement(shell, { fetchImpl })}</div>)
}

describe('schema builder page access', () => {
  it('rejects editor and member with 403 and zero render calls, and redirects anonymous callers', async () => {
    for (const role of ['editor', 'member']) {
      as(role)
      const before = state.renders
      const { container } = render(await SchemaBuilderAdminPage())
      expect(container.querySelector('[data-admin-forbidden="403"]'), role).not.toBeNull()
      expect(container.querySelector('[data-testid="schema-builder-shell"]')).toBeNull()
      expect(state.renders).toBe(before)
      cleanup()
    }
    as()
    await expect(SchemaBuilderAdminPage()).rejects.toThrow(/NEXT_REDIRECT:\/admin\/login/)
  })

  it('enables schema-builder and custom-ext only with _custom_schemas registered and routes mounted', () => {
    expect(getAdminCapabilities(h.payload).enabledFeatures.has('schema-builder')).toBe(true)
    expect(getAdminCapabilities(h.payload).enabledFeatures.has('custom-ext')).toBe(true)
    expect(getAdminCapabilities({ collections: [{ slug: 'posts' }] }).enabledFeatures.has('schema-builder')).toBe(false)
  })
})

describe('end-to-end schema loop', () => {
  it('creates, publishes, edits, handles a stale version, and serves Door 2 and Door 3', async () => {
    as('superadmin')
    await mountShell()

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Job Postings' } })
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'job-listings' } })
    fireEvent.change(screen.getByLabelText('Puck template slug'), { target: { value: 'job-post' } })

    await addField('Text', 'jobTitle')
    fireEvent.click(screen.getByRole('switch', { name: 'Required' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Expose in Public LiveSlots' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Unique' }))
    closeInspector()
    await addField('Number', 'salary')
    fireEvent.change(screen.getByLabelText('Minimum'), { target: { value: '0' } })
    closeInspector()
    await addField('Select', 'department')
    fireEvent.change(screen.getByLabelText('Options (one per line)'), { target: { value: 'Engineering\nSales' } })
    closeInspector()
    await addField('Rich text', 'description')
    closeInspector()
    await addField('Boolean', 'remote')
    closeInspector()

    expect(screen.getByTestId('json-preview').textContent).toContain('"jobTitle"')
    expect(screen.getAllByTestId('live-token').map((n) => n.textContent)).toEqual(['{{live:job-listings:jobTitle:id}}'])

    // Keyboard: tabs move with arrows, reorder and inspector actions are native buttons.
    const jsonTab = screen.getByRole('tab', { name: 'JSON Schema' })
    jsonTab.focus()
    fireEvent.keyDown(jsonTab, { key: 'ArrowRight' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'TypeScript Interface' })))
    for (const name of ['Move salary up', 'Edit salary', 'Publish schema']) expect(screen.getByRole('button', { name }).tagName).toBe('BUTTON')
    fireEvent.click(screen.getByRole('button', { name: 'Move salary up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move salary down' }))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish schema' }))
    })
    await waitFor(() => expect(screen.getByTestId('builder-status').textContent).toMatch(/Published job-listings \(version 1\)/))
    expect(screen.getByTestId('builder-status').getAttribute('aria-live')).toBe('polite')
    expect(screen.getByTestId('publish-links').querySelector('a[href="/admin/custom/ext/job-listings"]')).not.toBeNull()
    const stored = (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'job-listings' } }, overrideAccess: true })).docs[0]
    expect(stored).toMatchObject({ status: 'published', puckTemplateSlug: 'job-post', schemaVersion: 1 })
    expect(stored.fields.find((f: any) => f.name === 'jobTitle')).toMatchObject({ required: true, liveSlotPublic: true, validation: { unique: true } })

    await addField('Text', 'location')
    closeInspector()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }))
    })
    await waitFor(() => expect(screen.getByTestId('builder-status').textContent).toMatch(/version 2/))

    // Someone else publishes version 3; this tab still holds version 2.
    const latest = (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'job-listings' } }, overrideAccess: true })).docs[0]
    const { slug, label, storageEngine, rbacRules, puckTemplateSlug, fields } = latest
    await evolveSchema(h.payload, { definition: { slug, label, storageEngine, rbacRules, puckTemplateSlug, fields: [...fields, { name: 'other', type: 'text' }] }, expectedSchemaVersion: 2 })
    await addField('Text', 'stale')
    closeInspector()
    const publishCallsBefore = calls.filter((c) => c.url === '/api/admin/schemas/publish').length
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }))
    })
    const banner = await screen.findByTestId('conflict-banner')
    expect(banner.textContent).toMatch(/version 3/)
    await new Promise((r) => setTimeout(r, 50))
    expect(calls.filter((c) => c.url === '/api/admin/schemas/publish').length).toBe(publishCallsBefore + 1)
    expect(screen.getByText('stale')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(banner).getByRole('button', { name: 'Reload Latest Schema' }))
    })
    await waitFor(() => expect(screen.queryByTestId('conflict-banner')).toBeNull())
    expect(screen.queryByText('stale')).toBeNull()
    expect(screen.getByText('other')).toBeTruthy()

    // Door 2 works immediately, without a restart.
    const post = await fetchImpl('/api/ext/job-listings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'senior-eng', jobTitle: 'Senior Engineer', salary: 10, remote: true }) })
    expect(post.status).toBe(201)
    const id = ((await post.json()) as any).doc.id
    expect(((await (await fetchImpl('/api/ext/job-listings?where[jobTitle][equals]=Senior%20Engineer')).json()) as any).docs).toHaveLength(1)
    const patched = await fetchImpl(`/api/ext/job-listings/${id}?by=id`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ salary: 20 }) })
    expect(((await patched.json()) as any).doc.data).toMatchObject({ jobTitle: 'Senior Engineer', salary: 20 })
    cleanup()

    // Door 3 shows the persisted entry with its preview link.
    const door3 = render(await CustomExtAdminPage({ params: { pluginId: 'job-listings' } }))
    const row = door3.container.querySelector(`[data-entry-id="${id}"]`) as HTMLElement
    expect(row.textContent).toContain('senior-eng')
    expect(row.querySelector('a[href="/__preview/job-listings/senior-eng"]')).not.toBeNull()
  }, 60_000)
})

describe('singularLabel (FIX-15)', () => {
  it('derives a singular label from the plural label', () => {
    expect(deriveSingularLabel('Job Postings')).toBe('Job Posting')
    expect(deriveSingularLabel('  Events  ')).toBe('Event')
    expect(deriveSingularLabel('Categories')).toBe('Category')
    expect(deriveSingularLabel('CATEGORIES')).toBe('CATEGORY')
    expect(deriveSingularLabel('Keys')).toBe('Key')
    expect(deriveSingularLabel('Glass')).toBe('Glass')
    expect(deriveSingularLabel('Staff')).toBe('Staff')
    expect(deriveSingularLabel('')).toBe('')
  })

  const stored = async (slug: string) =>
    (await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: slug } }, overrideAccess: true, depth: 0 })).docs[0]
  const publishBody = () => {
    const call = [...publishBodies].at(-1)
    return call ? (JSON.parse(call) as { schema: Record<string, unknown> }).schema : undefined
  }
  const publishBodies: string[] = []
  const recordingFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (new URL(String(input), 'http://localhost:3000').pathname === '/api/admin/schemas/publish') publishBodies.push(String(init.body))
    return fetchImpl(input, init)
  }) as typeof fetch

  async function mountRecordingShell() {
    const el = (await SchemaBuilderAdminPage()) as React.ReactElement<{ children: React.ReactElement<any> }>
    return render(<div className="cms-admin-surface">{React.cloneElement(el.props.children, { fetchImpl: recordingFetch })}</div>)
  }

  it('fills a blank singular label from the label on publish and stores it', async () => {
    as('superadmin')
    await mountRecordingShell()
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Team Members' } })
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'team-members' } })
    expect((screen.getByLabelText('Singular label') as HTMLInputElement).value).toBe('')
    await addField('Text', 'fullName')
    closeInspector()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish schema' }))
    })
    await waitFor(() => expect(screen.getByTestId('builder-status').textContent).toMatch(/Published team-members/))
    expect(publishBody()).toMatchObject({ label: 'Team Members', singularLabel: 'Team Member' })
    expect(await stored('team-members')).toMatchObject({ label: 'Team Members', singularLabel: 'Team Member' })
  }, 60_000)

  it('keeps an explicit singular label and lets clearing it fall back to the derived one', async () => {
    as('superadmin')
    await mountRecordingShell()
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'People' } })
    fireEvent.change(screen.getByLabelText(/^Slug/), { target: { value: 'people-dir' } })
    const singular = screen.getByLabelText('Singular label') as HTMLInputElement
    fireEvent.change(singular, { target: { value: 'Person' } })
    expect(singular.value).toBe('Person')
    expect(screen.getByTestId('json-preview').textContent).toBeDefined()
    await addField('Text', 'fullName')
    closeInspector()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish schema' }))
    })
    await waitFor(() => expect(screen.getByTestId('builder-status').textContent).toMatch(/Published people-dir/))
    expect(publishBody()).toMatchObject({ singularLabel: 'Person' })
    expect(await stored('people-dir')).toMatchObject({ label: 'People', singularLabel: 'Person' })

    // Clearing the input removes the explicit value; the next publish derives it from the label.
    fireEvent.change(screen.getByLabelText('Singular label'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Directory Entries' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }))
    })
    await waitFor(() => expect(screen.getByTestId('builder-status').textContent).toMatch(/version 2/))
    expect(publishBody()).toMatchObject({ label: 'Directory Entries', singularLabel: 'Directory Entry' })
    expect(await stored('people-dir')).toMatchObject({ singularLabel: 'Directory Entry' })
  }, 60_000)
})
