// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ renderAdminCustomView: vi.fn() }))

vi.mock('@/lib/admin/renderAdminCustomView', () => ({ renderAdminCustomView: h.renderAdminCustomView }))
// The real Dropzone is a sibling-owned file (6.4.5) with its own tests; here it is reduced to its contract.
vi.mock('@/components/kibo/Dropzone', () => ({
  MigratorDropzone: (props: {
    disabled?: boolean
    maxBytes?: number
    onUploadComplete: (res: unknown) => void
    onError?: (msg: string) => void
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'stub-dropzone', 'data-max-bytes': String(props.maxBytes ?? '') },
      React.createElement('button', {
        type: 'button',
        'data-testid': 'stub-upload-ok',
        disabled: props.disabled,
        onClick: () =>
          props.onUploadComplete({ ok: true, stagingId: 'sid-1', stagingPath: 'sid-1-export.xml', filename: 'export.xml', bytes: 1234 }),
      }),
      React.createElement('button', { type: 'button', 'data-testid': 'stub-upload-fail', onClick: () => props.onError?.('File too large') }),
    ),
}))

import AdminMigratorPage, { dynamic as pageDynamic, metadata } from '@/app/(payload)/admin/custom/migrator/page'
import { MigratorConsoleClient, type MigratorJobSummaryDto } from '@/features/migrator/MigratorConsoleClient'

const ROOT = path.resolve(__dirname, '..')
const SCHEMAS = [
  { slug: 'job-listing', label: 'Job listing' },
  { slug: 'event', label: 'Event' },
]

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  closed = false
  private listeners = new Map<string, Array<(ev: Event) => void>>()
  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }
  addEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  removeEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
  }
  close() {
    this.closed = true
  }
  emit(type: string, data?: unknown) {
    const ev = typeof data === 'undefined' ? new Event(type) : Object.assign(new Event(type), { data: typeof data === 'string' ? data : JSON.stringify(data) })
    act(() => {
      for (const fn of this.listeners.get(type) ?? []) fn(ev)
    })
  }
}

interface Call {
  url: string
  method: string
  body: unknown
  init: RequestInit | undefined
}

let calls: Call[]
let responder: (call: Call) => Response | Promise<Response>

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function jobsCalls(method: string): Call[] {
  return calls.filter((c) => c.method === method)
}

beforeEach(() => {
  calls = []
  FakeEventSource.instances = []
  responder = (call) => {
    if (call.method === 'GET') return json({ ok: true, jobs: [] })
    if (call.method === 'POST') return json({ ok: true, jobId: '42', status: 'queued' }, 202)
    return json({ ok: true, jobId: '42', status: 'cancelled' })
  }
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        init,
      }
      calls.push(call)
      return responder(call)
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function renderConsole(jobs: MigratorJobSummaryDto[] = []) {
  const view = render(<MigratorConsoleClient schemas={SCHEMAS} initialJobs={jobs} />)
  await waitFor(() => expect(jobsCalls('GET').length).toBeGreaterThan(0))
  return view
}

function uploadFile() {
  fireEvent.click(screen.getByTestId('stub-upload-ok'))
}

async function openRestTab() {
  fireEvent.click(screen.getByTestId('migrator-tab-rest'))
  await screen.findByTestId('migrator-site-url')
}

async function startJob() {
  uploadFile()
  fireEvent.click(screen.getByTestId('migrator-start-wxr'))
  await waitFor(() => expect(FakeEventSource.instances.length).toBe(1))
  return FakeEventSource.instances[0]!
}

const frame = (over: Record<string, unknown> = {}) => ({
  jobId: '42',
  status: 'processing',
  processedCount: 3,
  skippedCount: 1,
  mediaCount: 2,
  redirectCount: 3,
  message: 'Blocked media URL for item 7',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

describe('MigratorConsoleClient layout', () => {
  it('renders both tabs inside .cms-admin-surface', async () => {
    const { container } = await renderConsole()
    const surface = container.querySelector('.cms-admin-surface')
    expect(surface).not.toBeNull()
    expect(surface!.querySelector('[data-testid="migrator-dropzone"]')).not.toBeNull()
    expect(screen.getByTestId('migrator-tab-wxr').textContent).toBe('WXR XML / ZIP')
    await openRestTab()
    expect(screen.getByTestId('migrator-tab-rest').textContent).toBe('Live WP REST API')
    expect(container.querySelector('.cms-admin-surface [data-testid="migrator-site-url"]')).not.toBeNull()
  })

  it('loads recent jobs on mount and maps checkpointJson', async () => {
    responder = () =>
      json({
        ok: true,
        jobs: [{ id: 9, type: 'import', status: 'failed', attempts: 1, checkpointJson: { sourceType: 'wxr', processedCount: 5 }, error: 'boom', createdAt: 'c', updatedAt: 'u' }],
      })
    await renderConsole()
    await screen.findByTestId('migrator-job-9')
    expect(calls[0]).toMatchObject({ url: '/api/migrator/jobs', method: 'GET' })
    fireEvent.click(screen.getByTestId('migrator-job-9'))
    expect(screen.getByTestId('migrator-count-processed').textContent).toBe('5')
    expect(FakeEventSource.instances[0]?.url).toBe('/api/migrator/jobs/9/events')
    expect(screen.getByTestId('migrator-resume')).toBeTruthy()
  })

  it('shows the empty state and the jobs error as plain text', async () => {
    responder = () => json({ error: '<img src=x onerror=alert(1)>' }, 403)
    const { container } = await renderConsole()
    const el = await screen.findByTestId('migrator-jobs-error')
    expect(el.textContent).toBe('<img src=x onerror=alert(1)>')
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByTestId('migrator-jobs-empty')).toBeTruthy()
  })
})

describe('CPT mapper', () => {
  it('offers the schemas from props and removes rows', async () => {
    await renderConsole()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    const select = screen.getByTestId('migrator-cpt-schema-wxr-0') as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['', 'job-listing', 'event'])
    expect([...select.options].map((o) => o.textContent)).toEqual(['Select a schema', 'Job listing', 'Event'])
    fireEvent.click(screen.getByTestId('migrator-cpt-remove-wxr-0'))
    expect(screen.queryByTestId('migrator-cpt-row-wxr-0')).toBeNull()
  })

  it('rejects an invalid WordPress type before any request', async () => {
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-wxr-0'), { target: { value: 'Job Listing!' } })
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-wxr-0'), { target: { value: 'event' } })
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    expect(screen.getByTestId('migrator-form-error').textContent).toContain('not a valid WordPress post type')
    expect(jobsCalls('POST')).toHaveLength(0)
  })

  it('rejects a row without a schema and duplicate types', async () => {
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-wxr-0'), { target: { value: 'job_listing' } })
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    expect(screen.getByTestId('migrator-form-error').textContent).toContain('Choose a schema')
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-wxr-0'), { target: { value: 'event' } })
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-wxr-1'), { target: { value: 'job_listing' } })
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-wxr-1'), { target: { value: 'event' } })
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    expect(screen.getByTestId('migrator-form-error').textContent).toContain('more than once')
    expect(jobsCalls('POST')).toHaveLength(0)
  })

  it('rejects a prototype key through the SDK schema', async () => {
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-wxr-0'), { target: { value: '__proto__' } })
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-wxr-0'), { target: { value: 'event' } })
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    expect(screen.getByTestId('migrator-form-error').textContent).toContain('Invalid CPT mapping')
    expect(jobsCalls('POST')).toHaveLength(0)
  })
})

describe('WXR start', () => {
  it('keeps Start disabled until an upload completes, then enables it', async () => {
    await renderConsole()
    const start = screen.getByTestId('migrator-start-wxr') as HTMLButtonElement
    expect(start.disabled).toBe(true)
    uploadFile()
    expect(start.disabled).toBe(false)
    expect(screen.getByTestId('migrator-upload-summary').textContent).toContain('export.xml')
  })

  it('shows an upload error as text', async () => {
    await renderConsole()
    fireEvent.click(screen.getByTestId('stub-upload-fail'))
    expect(screen.getByTestId('migrator-upload-error').textContent).toBe('File too large')
  })

  it('sends the exact start body and attaches the SSE stream', async () => {
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-wxr-0'), { target: { value: 'job_listing' } })
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-wxr-0'), { target: { value: 'job-listing' } })
    fireEvent.click(screen.getByTestId('migrator-download-media-wxr'))
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    await waitFor(() => expect(jobsCalls('POST')).toHaveLength(1))
    const post = jobsCalls('POST')[0]!
    expect(post.url).toBe('/api/migrator/jobs')
    expect(post.init?.credentials).toBe('same-origin')
    expect(post.init?.headers).toEqual({ 'content-type': 'application/json' })
    expect(post.body).toEqual({
      action: 'start',
      config: {
        sourceType: 'wxr',
        stagingFilePath: 'sid-1-export.xml',
        cptMappings: { job_listing: 'job-listing' },
        downloadMedia: false,
        createRedirects: true,
      },
      executeNow: true,
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(FakeEventSource.instances[0]!.url).toBe('/api/migrator/jobs/42/events')
    // The staged file is consumed, so Start is disabled again.
    await waitFor(() => expect((screen.getByTestId('migrator-start-wxr') as HTMLButtonElement).disabled).toBe(true))
  })

  it('omits cptMappings when no row is filled', async () => {
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-cpt-add-wxr'))
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    await waitFor(() => expect(jobsCalls('POST')).toHaveLength(1))
    expect((jobsCalls('POST')[0]!.body as { config: Record<string, unknown> }).config).toEqual({
      sourceType: 'wxr',
      stagingFilePath: 'sid-1-export.xml',
      downloadMedia: true,
      createRedirects: true,
    })
  })

  it('renders a server error as plain text and stays idle', async () => {
    responder = (call) => (call.method === 'POST' ? json({ error: '<b>Quiescing</b>' }, 503) : json({ ok: true, jobs: [] }))
    const { container } = await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    const el = await screen.findByTestId('migrator-action-error')
    expect(el.textContent).toBe('<b>Quiescing</b>')
    expect(container.querySelector('b')).toBeNull()
    expect(FakeEventSource.instances).toHaveLength(0)
  })

  it('reports a network failure', async () => {
    responder = (call) => {
      if (call.method === 'POST') throw new Error('offline')
      return json({ ok: true, jobs: [] })
    }
    await renderConsole()
    uploadFile()
    fireEvent.click(screen.getByTestId('migrator-start-wxr'))
    expect((await screen.findByTestId('migrator-action-error')).textContent).toContain('could not be sent')
  })
})

describe('REST start', () => {
  it.each(['', 'ftp://example.com', 'not a url', 'https://user:pw@example.com'])('rejects site URL %j before any request', async (value) => {
    await renderConsole()
    await openRestTab()
    fireEvent.change(screen.getByTestId('migrator-site-url'), { target: { value } })
    fireEvent.click(screen.getByTestId('migrator-start-rest'))
    expect(screen.getByTestId('migrator-form-error').textContent).toBeTruthy()
    expect(jobsCalls('POST')).toHaveLength(0)
  })

  it('sends the exact rest body', async () => {
    await renderConsole()
    await openRestTab()
    fireEvent.change(screen.getByTestId('migrator-site-url'), { target: { value: ' https://blog.example.com ' } })
    fireEvent.click(screen.getByTestId('migrator-create-redirects-rest'))
    fireEvent.click(screen.getByTestId('migrator-cpt-add-rest'))
    fireEvent.change(screen.getByTestId('migrator-cpt-type-rest-0'), { target: { value: 'event' } })
    fireEvent.change(screen.getByTestId('migrator-cpt-schema-rest-0'), { target: { value: 'event' } })
    fireEvent.click(screen.getByTestId('migrator-start-rest'))
    await waitFor(() => expect(jobsCalls('POST')).toHaveLength(1))
    expect(jobsCalls('POST')[0]!.body).toEqual({
      action: 'start',
      config: {
        sourceType: 'rest',
        siteUrl: 'https://blog.example.com',
        cptMappings: { event: 'event' },
        downloadMedia: true,
        createRedirects: false,
      },
      executeNow: true,
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
  })
})

describe('SSE progress, cancel and resume', () => {
  it('updates counts live from progress frames and closes on end', async () => {
    await renderConsole()
    const es = await startJob()
    expect(screen.getByTestId('migrator-progress').getAttribute('aria-live')).toBe('polite')
    es.emit('progress', frame())
    expect(screen.getByTestId('migrator-count-processed').textContent).toBe('3')
    expect(screen.getByTestId('migrator-count-skipped').textContent).toBe('1')
    expect(screen.getByTestId('migrator-count-media').textContent).toBe('2')
    expect(screen.getByTestId('migrator-count-redirects').textContent).toBe('3')
    expect(screen.getByTestId('migrator-status').textContent).toBe('processing')
    expect(screen.getByTestId('migrator-progress-message').textContent).toBe('Blocked media URL for item 7')
    es.emit('progress', frame({ processedCount: 8, status: 'completed', message: undefined }))
    expect(screen.getByTestId('migrator-count-processed').textContent).toBe('8')
    expect(screen.getByTestId('migrator-warnings').textContent).toContain('Blocked media URL for item 7')
    expect(es.closed).toBe(false)
    const before = jobsCalls('GET').length
    es.emit('end', {})
    expect(es.closed).toBe(true)
    expect(screen.getByTestId('migrator-stream-state').getAttribute('data-state')).toBe('ended')
    await waitFor(() => expect(jobsCalls('GET').length).toBeGreaterThan(before))
  })

  it('ignores malformed and foreign frames', async () => {
    await renderConsole()
    const es = await startJob()
    es.emit('progress', '{not json')
    es.emit('progress', { jobId: '42', status: 'nope' })
    expect(screen.getByTestId('migrator-count-processed').textContent).toBe('0')
    es.emit('progress', frame({ jobId: '99', processedCount: 50 }))
    expect(screen.getByTestId('migrator-count-processed').textContent).toBe('0')
  })

  it('shows a retry hint on a stream error and reconnects', async () => {
    await renderConsole()
    const es = await startJob()
    es.emit('error')
    expect(es.closed).toBe(true)
    expect(screen.getByTestId('migrator-stream-state').textContent).toContain('Connection lost')
    fireEvent.click(screen.getByTestId('migrator-reconnect'))
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    expect(FakeEventSource.instances[1]!.url).toBe('/api/migrator/jobs/42/events')
  })

  it('closes the EventSource on unmount', async () => {
    const { unmount } = await renderConsole()
    const es = await startJob()
    unmount()
    expect(es.closed).toBe(true)
  })

  it('cancels a running job with DELETE ?id=', async () => {
    await renderConsole()
    const es = await startJob()
    es.emit('progress', frame())
    fireEvent.click(screen.getByTestId('migrator-cancel'))
    await waitFor(() => expect(jobsCalls('DELETE')).toHaveLength(1))
    expect(jobsCalls('DELETE')[0]).toMatchObject({ url: '/api/migrator/jobs?id=42' })
    expect(jobsCalls('DELETE')[0]!.init?.credentials).toBe('same-origin')
    expect((await screen.findByTestId('migrator-notice')).textContent).toBe('Import cancelled.')
  })

  it('hides Cancel for a finished job and shows Resume for a failed one', async () => {
    await renderConsole()
    const es = await startJob()
    es.emit('progress', frame({ status: 'failed', message: 'Fatal: disk full' }))
    expect(screen.queryByTestId('migrator-cancel')).toBeNull()
    expect(screen.getByTestId('migrator-progress-message').textContent).toBe('Fatal: disk full')
    fireEvent.click(screen.getByTestId('migrator-resume'))
    await waitFor(() => expect(jobsCalls('POST')).toHaveLength(2))
    expect(jobsCalls('POST')[1]!.body).toEqual({ action: 'resume', jobId: '42', executeNow: true })
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2))
  })

  it('shows cancel and resume failures as plain text', async () => {
    await renderConsole()
    const es = await startJob()
    es.emit('progress', frame())
    responder = (call) => (call.method === 'DELETE' ? json({ error: 'Job not found' }, 404) : json({ ok: true, jobs: [] }))
    fireEvent.click(screen.getByTestId('migrator-cancel'))
    expect((await screen.findByTestId('migrator-action-error')).textContent).toBe('Job not found')
  })
})

describe('admin-only boundaries', () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'src/features/migrator/MigratorConsoleClient.tsx'), 'utf8')
  const pageSrc = fs.readFileSync(path.join(ROOT, 'src/app/(payload)/admin/custom/migrator/page.tsx'), 'utf8')

  function importSpecifiers(src: string): string[] {
    return [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!)
  }

  it.each([
    ['MigratorConsoleClient.tsx', clientSrc],
    ['page.tsx', pageSrc],
  ])('%s has no forbidden imports or patterns', (_name, src) => {
    for (const spec of importSpecifiers(src)) {
      expect(spec).not.toMatch(/\(frontend\)|globals\.css|^@\/themes|^@payloadcms\//)
    }
    expect(src).not.toMatch(/export\s+\*/)
    expect(src).not.toMatch(/dangerouslySetInnerHTML/)
    expect(src).not.toMatch(/import\(\s*[^'"\s)]/)
    expect(src).not.toMatch(/\bconst module\b|\bfunction require\b|\bconst require\b/)
  })

  it('does not couple the page or console to unmerged job code', () => {
    expect(pageSrc).not.toMatch(/features\/migrator\/(jobRunner|staging)/)
    expect(clientSrc).not.toMatch(/features\/migrator\/(jobRunner|staging)/)
  })

  it("imports components/kibo only from the console and nothing under (frontend)", () => {
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(ts|tsx)$/.test(entry.name) && /components\/kibo/.test(fs.readFileSync(full, 'utf8'))) {
          hits.push(path.relative(ROOT, full).split(path.sep).join('/'))
        }
      }
    }
    walk(path.join(ROOT, 'src'))
    expect(hits.filter((f) => f.includes('(frontend)'))).toEqual([])
    expect(hits).toContain('src/features/migrator/MigratorConsoleClient.tsx')
  })
})

describe('/admin/custom/migrator page', () => {
  async function renderPage(docs: unknown[]) {
    const find = vi.fn(async () => ({ docs }))
    const user = { id: 1, roles: ['superadmin'] }
    h.renderAdminCustomView.mockImplementation(async (opts: { render: (ctx: unknown) => Promise<unknown> }) =>
      opts.render({ payload: { find }, user }),
    )
    const tree = (await AdminMigratorPage({})) as React.ReactElement<{ children: React.ReactNode[] }>
    return { tree, find, user }
  }

  it('exports force-dynamic, noindex metadata and gates on superadmin', async () => {
    expect(pageDynamic).toBe('force-dynamic')
    expect(metadata.robots).toEqual({ index: false, follow: false })
    await renderPage([])
    expect(h.renderAdminCustomView.mock.calls[0]?.[0]).toMatchObject({
      allowedRoles: ['superadmin'],
      route: '/admin/custom/migrator',
      segments: ['custom', 'migrator'],
    })
  })

  it('loads published schemas with the caller access and passes them to the console', async () => {
    const { tree, find, user } = await renderPage([
      { slug: 'job-listing', label: 'Job listing' },
      { slug: 'event' },
      { slug: '', label: 'bad' },
      { label: 'no slug' },
    ])
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ collection: '_custom_schemas', where: { status: { equals: 'published' } }, overrideAccess: false, user }),
    )
    const children = React.Children.toArray(tree.props.children) as React.ReactElement<Record<string, unknown>>[]
    const consoleEl = children.find((c) => c.type === MigratorConsoleClient)!
    expect(consoleEl.props.schemas).toEqual([
      { slug: 'job-listing', label: 'Job listing' },
      { slug: 'event', label: 'event' },
    ])
    expect(consoleEl.props.initialJobs).toEqual([])
  })

  it('propagates a guard failure', async () => {
    h.renderAdminCustomView.mockRejectedValueOnce(new Error('Forbidden.'))
    await expect(AdminMigratorPage({})).rejects.toThrow('Forbidden.')
  })
})
