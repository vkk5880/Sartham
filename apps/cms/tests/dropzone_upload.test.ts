import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  class MigratorJobError extends Error {
    readonly status: number
    readonly code: string
    constructor(status: number, code: string, message: string) {
      super(message)
      this.status = status
      this.code = code
    }
  }
  return {
    MigratorJobError,
    auth: { mode: 'superadmin' as 'anon' | 'member' | 'editor' | 'superadmin' },
    payload: { tag: 'payload' },
    enqueue: vi.fn(),
    run: vi.fn(),
    list: vi.fn(),
    progress: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  }
})

vi.mock('@/lib/admin/requireAdminRole', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin/requireAdminRole')>('@/lib/admin/requireAdminRole')
  return {
    ...actual,
    requireAdminRole: vi.fn(async () => {
      if (h.auth.mode === 'anon') throw new actual.AdminAuthError(401, 'Authentication required.')
      if (h.auth.mode !== 'superadmin') throw new actual.AdminAuthError(403, 'Forbidden.')
      return { payload: h.payload, user: { id: 1, roles: ['superadmin'] }, roles: ['superadmin'] }
    }),
  }
})

vi.mock('@/features/migrator/jobRunner', () => ({
  MigratorJobError: h.MigratorJobError,
  enqueueMigratorJob: h.enqueue,
  runMigratorJobAttempt: h.run,
  listMigratorJobs: h.list,
  getMigratorJobProgress: h.progress,
  resumeMigratorJob: h.resume,
  cancelMigratorJob: h.cancel,
}))

import { POST as uploadPost } from '@/app/(payload)/api/migrator/upload/route'
import { DELETE as jobsDelete, GET as jobsGet, POST as jobsPost } from '@/app/(payload)/api/migrator/jobs/route'
import { GET as eventsGet } from '@/app/(payload)/api/migrator/jobs/[id]/events/route'
import { MigratorStagingError } from '@/features/migrator/staging'
import { setQuiescing } from '@/lib/lifecycle/quiesce'

const ORIGIN = 'http://localhost'
const NO_STORE = 'private, no-store'
let dataDir = ''
let stagingDir = ''

beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrator-upload-'))
  stagingDir = path.join(dataDir, 'uploads', 'migrator-staging')
  process.env.CMS_DATA_DIR = dataDir
})
afterAll(() => {
  delete process.env.CMS_DATA_DIR
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  h.auth.mode = 'superadmin'
  delete process.env.MIGRATOR_MAX_UPLOAD_BYTES
  setQuiescing(false)
  h.enqueue.mockReset().mockResolvedValue({ jobId: 7, status: 'queued' })
  h.run.mockReset().mockResolvedValue({ status: 'completed' })
  h.list.mockReset().mockResolvedValue([])
  h.progress.mockReset()
  h.resume.mockReset().mockResolvedValue({ jobId: '7', status: 'queued' })
  h.cancel.mockReset().mockResolvedValue({ jobId: '7', status: 'cancelled', unlinked: true })
  fs.rmSync(path.join(dataDir, 'uploads'), { recursive: true, force: true })
})
afterEach(() => {
  setQuiescing(false)
  vi.useRealTimers()
})

function stagedFiles(): string[] {
  return fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : []
}

function filesOutsideStaging(): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (full === stagingDir) continue
      if (entry.isDirectory()) walk(full)
      else found.push(full)
    }
  }
  walk(dataDir)
  return found
}

type Init = Omit<RequestInit, 'body'> & { body?: BodyInit | Buffer | null; duplex?: 'half' }

function req(url: string, init: Init = {}, origin: string | null = ORIGIN): Request {
  const headers = new Headers(init.headers)
  if (origin !== null && !headers.has('origin')) headers.set('origin', origin)
  // Buffer is not a BodyInit under the newer lib typings; send the same bytes as a Uint8Array.
  const body = Buffer.isBuffer(init.body) ? new Uint8Array(init.body) : init.body
  return new Request(`${ORIGIN}${url}`, { ...init, body, headers })
}

function chunked(parts: Buffer[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(new Uint8Array(parts[i++]!))
      else controller.close()
    },
  })
}

function rawUpload(name: string, body: Buffer | ReadableStream<Uint8Array>, type = 'text/xml', extra: Record<string, string> = {}): Request {
  return req('/api/migrator/upload', {
    method: 'POST',
    body: body as BodyInit,
    duplex: 'half',
    headers: { 'x-migrator-filename': encodeURIComponent(name), 'content-type': type, ...extra },
  })
}

const XML = Buffer.from('<?xml version="1.0"?><rss><channel></channel></rss>')

function multipartBody(boundary: string, parts: Array<{ name: string; filename?: string; type?: string; data: Buffer }>): Buffer {
  const out: Buffer[] = []
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`
    if (p.filename !== undefined) head += `; filename="${p.filename}"`
    head += '\r\n'
    if (p.type) head += `Content-Type: ${p.type}\r\n`
    out.push(Buffer.from(`${head}\r\n`), p.data, Buffer.from('\r\n'))
  }
  out.push(Buffer.from(`--${boundary}--\r\n`))
  return Buffer.concat(out)
}

function multipartReq(body: Buffer | ReadableStream<Uint8Array>, boundary = 'XBOUNDARYX'): Request {
  return req('/api/migrator/upload', {
    method: 'POST',
    body: body as BodyInit,
    duplex: 'half',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  })
}

function makeZip(entries: Array<{ name: string; data?: Buffer; symlink?: boolean }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const data = e.data ?? Buffer.alloc(0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // host byte 3 = Unix, so the external attributes carry the mode
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>
}

describe('RBAC and CSRF matrix', () => {
  const calls: Array<[string, (origin: string | null) => Promise<Response>]> = [
    ['upload', (o) => uploadPost(req('/api/migrator/upload', { method: 'POST', body: XML, headers: { 'x-migrator-filename': 'a.xml', 'content-type': 'text/xml' } }, o))],
    ['jobs GET', async () => jobsGet(req('/api/migrator/jobs', {}, null))],
    ['jobs POST', (o) => jobsPost(req('/api/migrator/jobs', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }, o))],
    ['jobs DELETE', (o) => jobsDelete(req('/api/migrator/jobs?id=7', { method: 'DELETE' }, o))],
    ['events', async () => eventsGet(req('/api/migrator/jobs/7/events', {}, null), { params: Promise.resolve({ id: '7' }) })],
  ]

  for (const [name, call] of calls) {
    it(`${name}: anon 401, member 403, editor 403, always private no-store`, async () => {
      for (const [mode, status] of [['anon', 401], ['member', 403], ['editor', 403]] as const) {
        h.auth.mode = mode
        const res = await call(ORIGIN)
        expect(res.status).toBe(status)
        expect(res.headers.get('cache-control')).toBe(NO_STORE)
      }
    })
  }

  for (const [name, call] of calls.filter(([n]) => n !== 'jobs GET' && n !== 'events')) {
    it(`${name}: mismatched Origin is 403`, async () => {
      const res = await call('https://evil.example')
      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe(NO_STORE)
      expect(stagedFiles()).toEqual([])
    })
  }

  it('does not read the upload body for unauthorised callers', async () => {
    h.auth.mode = 'member'
    let pulled = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulled = true
          c.close()
        },
      },
      { highWaterMark: 0 },
    )
    const res = await uploadPost(rawUpload('a.xml', stream))
    expect(res.status).toBe(403)
    expect(pulled).toBe(false)
  })
})

describe('POST /api/migrator/upload', () => {
  it('streams a raw .xml to staging and returns a relative path', async () => {
    const res = await uploadPost(rawUpload('My Export.xml', XML))
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
    const out = await body(res)
    expect(out).toMatchObject({ ok: true, bytes: XML.length })
    const stagingPath = out.stagingPath as string
    expect(path.isAbsolute(stagingPath)).toBe(false)
    expect(stagingPath).not.toContain('/')
    expect(stagingPath.startsWith(`${out.stagingId as string}-`)).toBe(true)
    expect(stagingPath.endsWith('.xml')).toBe(true)
    expect(out.filename as string).toMatch(/\.xml$/)
    expect(fs.readFileSync(path.join(stagingDir, stagingPath))).toEqual(XML)
    expect(filesOutsideStaging()).toEqual([])
  })

  it('accepts a raw header filename that is not URI-encoded', async () => {
    const res = await uploadPost(
      req('/api/migrator/upload', { method: 'POST', body: XML, headers: { 'x-migrator-filename': 'plain.xml', 'content-type': 'application/xml' } }),
    )
    expect(res.status).toBe(201)
  })

  it('accepts a valid .zip', async () => {
    const zip = makeZip([{ name: 'export.xml', data: XML }])
    const res = await uploadPost(rawUpload('export.zip', zip, 'application/zip'))
    expect(res.status).toBe(201)
    const out = await body(res)
    expect(fs.readFileSync(path.join(stagingDir, out.stagingPath as string))).toEqual(zip)
  })

  it('accepts a single multipart file, including a chunked body with boundary look-alikes', async () => {
    const data = Buffer.concat([XML, Buffer.from('\r\n--XBOUNDAR not a boundary\r\n-- still data')])
    const payload = multipartBody('XBOUNDARYX', [{ name: 'file', filename: 'wp.xml', type: 'text/xml', data }])
    const pieces: Buffer[] = []
    for (let i = 0; i < payload.length; i += 7) pieces.push(payload.subarray(i, i + 7))
    const res = await uploadPost(multipartReq(chunked(pieces)))
    expect(res.status).toBe(201)
    const out = await body(res)
    expect(out.bytes).toBe(data.length)
    expect(fs.readFileSync(path.join(stagingDir, out.stagingPath as string))).toEqual(data)
  })

  it('rejects multipart with extra parts, a wrong first part, no boundary, or oversized part headers', async () => {
    const extra = multipartBody('B1', [
      { name: 'file', filename: 'a.xml', data: XML },
      { name: 'other', data: Buffer.from('x') },
    ])
    expect((await uploadPost(multipartReq(extra, 'B1'))).status).toBe(400)

    const wrong = multipartBody('B1', [{ name: 'notfile', filename: 'a.xml', data: XML }])
    expect((await uploadPost(multipartReq(wrong, 'B1'))).status).toBe(400)

    const noBoundary = req('/api/migrator/upload', { method: 'POST', body: extra, headers: { 'content-type': 'multipart/form-data' } })
    expect((await uploadPost(noBoundary)).status).toBe(400)

    const bloat = Buffer.concat([
      Buffer.from(`--B1\r\nContent-Disposition: form-data; name="file"; filename="a.xml"\r\nX-Pad: ${'a'.repeat(9000)}\r\n\r\n`),
      XML,
      Buffer.from('\r\n--B1--\r\n'),
    ])
    expect((await uploadPost(multipartReq(bloat, 'B1'))).status).toBe(400)
    expect(stagedFiles()).toEqual([])
  })

  it('rejects traversal, NUL, and bad-extension filenames without writing', async () => {
    for (const name of ['../../evil.xml', '..\\..\\evil.xml', 'a\0b.xml']) {
      const res = await uploadPost(rawUpload(name, XML))
      expect([400, 415]).toContain(res.status)
    }
    const encoded = req('/api/migrator/upload', {
      method: 'POST',
      body: XML,
      headers: { 'x-migrator-filename': '..%2F..%2Fevil.xml', 'content-type': 'text/xml' },
    })
    expect((await uploadPost(encoded)).status).toBe(400)
    expect((await uploadPost(rawUpload('shell.js', Buffer.from('alert(1)'), 'application/javascript'))).status).toBe(415)
    expect((await uploadPost(rawUpload('shell.js', Buffer.from('alert(1)'), 'text/xml'))).status).toBe(415)
    expect((await uploadPost(rawUpload('a.xml', XML, 'text/xml', { 'x-migrator-filename': '' }))).status).toBe(400)
    expect(stagedFiles()).toEqual([])
    expect(filesOutsideStaging()).toEqual([])
  })

  it('rejects double-encoded and raw traversal names', async () => {
    for (const header of ['..%252F..%252Fevil.xml', '..\\..\\evil.xml', '%2e%2e%2fevil.xml', '..']) {
      const res = await uploadPost(
        req('/api/migrator/upload', { method: 'POST', body: XML, headers: { 'x-migrator-filename': header, 'content-type': 'text/xml' } }),
      )
      expect([400, 415]).toContain(res.status)
    }
    expect(stagedFiles()).toEqual([])
    expect(filesOutsideStaging()).toEqual([])
  })

  it('accepts legitimate names, plain or percent-encoded', async () => {
    const plain = await uploadPost(
      req('/api/migrator/upload', { method: 'POST', body: XML, headers: { 'x-migrator-filename': 'my site export (1).xml', 'content-type': 'text/xml' } }),
    )
    expect(plain.status).toBe(201)
    expect((await uploadPost(rawUpload('100% café export.xml', XML))).status).toBe(201)
  })

  it('rejects a multipart filename with traversal', async () => {
    const payload = multipartBody('B2', [{ name: 'file', filename: '../../evil.xml', data: XML }])
    const res = await uploadPost(multipartReq(payload, 'B2'))
    expect(res.status).toBe(400)
    expect(stagedFiles()).toEqual([])
  })

  it('rejects a disallowed MIME type', async () => {
    const res = await uploadPost(rawUpload('a.xml', XML, 'text/html'))
    expect(res.status).toBe(415)
    expect(stagedFiles()).toEqual([])
  })

  it('rejects by content-length before reading the body', async () => {
    process.env.MIGRATOR_MAX_UPLOAD_BYTES = '2048'
    const res = await uploadPost(rawUpload('a.xml', Buffer.concat([XML, Buffer.alloc(4000, 0x20)])))
    expect(res.status).toBe(413)
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
    expect(stagedFiles()).toEqual([])
  })

  it('aborts at the limit while streaming without content-length and deletes the partial file', async () => {
    process.env.MIGRATOR_MAX_UPLOAD_BYTES = '2048'
    const chunks = [Buffer.from('<a>'), ...Array.from({ length: 6 }, () => Buffer.alloc(600, 0x20))]
    const res = await uploadPost(rawUpload('big.xml', chunked(chunks)))
    expect(res.status).toBe(413)
    expect(stagedFiles()).toEqual([])
  })

  it('accepts exactly the limit and falls back to the default for limits below 1024', async () => {
    process.env.MIGRATOR_MAX_UPLOAD_BYTES = '1024'
    const exact = Buffer.concat([Buffer.from('<a>'), Buffer.alloc(1021, 0x20)])
    expect((await uploadPost(rawUpload('ok.xml', chunked([exact])))).status).toBe(201)
    process.env.MIGRATOR_MAX_UPLOAD_BYTES = '10'
    expect((await uploadPost(rawUpload('ok2.xml', XML))).status).toBe(201)
    process.env.MIGRATOR_MAX_UPLOAD_BYTES = 'abc'
    expect((await uploadPost(rawUpload('ok3.xml', XML))).status).toBe(201)
  })

  it('rejects zips with a Zip-Slip entry, a symlink entry, no .xml entry, or that are not zips', async () => {
    const slip = makeZip([{ name: '../escape.xml', data: XML }])
    expect((await uploadPost(rawUpload('slip.zip', slip, 'application/zip'))).status).toBe(400)
    const link = makeZip([{ name: 'export.xml', data: XML }, { name: 'link.xml', data: Buffer.from('/etc/passwd'), symlink: true }])
    expect((await uploadPost(rawUpload('link.zip', link, 'application/zip'))).status).toBe(400)
    const noXml = makeZip([{ name: 'readme.txt', data: Buffer.from('hi') }])
    expect((await uploadPost(rawUpload('none.zip', noXml, 'application/zip'))).status).toBe(415)
    expect((await uploadPost(rawUpload('fake.zip', Buffer.from('not a zip at all'), 'application/zip'))).status).toBe(415)
    expect(stagedFiles()).toEqual([])
    expect(filesOutsideStaging()).toEqual([])
  })

  it('rejects an .xml that is not XML text and accepts a BOM-prefixed one', async () => {
    expect((await uploadPost(rawUpload('a.xml', Buffer.from('MZ\x90\x00binary')))).status).toBe(400)
    expect(stagedFiles()).toEqual([])
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('  \n<rss/>')])
    expect((await uploadPost(rawUpload('b.xml', bom))).status).toBe(201)
  })

  it('leaves no file behind when the client aborts mid-stream', async () => {
    const ac = new AbortController()
    let sent = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(new Uint8Array(Buffer.from('<rss>')))
          return undefined
        }
        return new Promise<void>(() => undefined) // hangs until aborted
      },
    })
    const request = req('/api/migrator/upload', {
      method: 'POST',
      body: stream,
      duplex: 'half',
      signal: ac.signal,
      headers: { 'x-migrator-filename': 'abort.xml', 'content-type': 'text/xml' },
    })
    const pending = uploadPost(request)
    await new Promise((r) => setTimeout(r, 50))
    ac.abort()
    const res = await pending
    expect(res.status).toBe(400)
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
    expect(stagedFiles()).toEqual([])
  })

  it('answers 503 with Retry-After while quiescing and writes nothing', async () => {
    setQuiescing(true)
    const res = await uploadPost(rawUpload('a.xml', XML))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('1')
    expect(stagedFiles()).toEqual([])
  })

  it('works in every CMS_MODE', async () => {
    for (const mode of ['headless', 'studio', 'visual']) {
      process.env.CMS_MODE = mode
      expect((await uploadPost(rawUpload(`${mode}.xml`, XML))).status).toBe(201)
    }
    delete process.env.CMS_MODE
  })

  it('does not expose absolute paths or internals in errors', async () => {
    const slip = makeZip([{ name: '../escape.xml', data: XML }])
    const res = await uploadPost(rawUpload('slip.zip', slip, 'application/zip'))
    const text = JSON.stringify(await body(res))
    expect(text).not.toContain(dataDir)
    expect(text).not.toContain('escape.xml')
  })
})

function jsonReq(method: string, url: string, payload: unknown, origin: string | null = ORIGIN): Request {
  return req(url, { method, body: typeof payload === 'string' ? payload : JSON.stringify(payload), headers: { 'content-type': 'application/json' } }, origin)
}

const WXR = { sourceType: 'wxr', stagingFilePath: 'abc-export.xml' }

describe('/api/migrator/jobs', () => {
  it('GET lists jobs and clamps the limit', async () => {
    h.list.mockResolvedValue([{ id: '1', type: 'import', status: 'queued' }])
    const res = await jobsGet(req('/api/migrator/jobs?limit=5', {}, null))
    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({ ok: true, jobs: [{ id: '1', type: 'import', status: 'queued' }] })
    expect(h.list).toHaveBeenCalledWith(h.payload, { limit: 5 })
    await jobsGet(req('/api/migrator/jobs?limit=99999', {}, null))
    expect(h.list).toHaveBeenLastCalledWith(h.payload, { limit: 200 })
    await jobsGet(req('/api/migrator/jobs?limit=abc', {}, null))
    expect(h.list).toHaveBeenLastCalledWith(h.payload, { limit: 50 })
  })

  it('POST starts a job from a bare config and from {action:start,config}', async () => {
    const bare = await jobsPost(jsonReq('POST', '/api/migrator/jobs', WXR))
    expect(bare.status).toBe(202)
    expect(bare.headers.get('cache-control')).toBe(NO_STORE)
    expect(await body(bare)).toEqual({ ok: true, jobId: '7', status: 'queued' })
    const wrapped = await jobsPost(jsonReq('POST', '/api/migrator/jobs', { action: 'start', config: { sourceType: 'rest', siteUrl: 'https://example.com' } }))
    expect(wrapped.status).toBe(202)
    expect(h.enqueue).toHaveBeenCalledTimes(2)
    expect(h.enqueue.mock.calls[0]![0]).toBe(h.payload)
    expect(h.enqueue.mock.calls[0]![1]).toMatchObject({ sourceType: 'wxr', stagingFilePath: 'abc-export.xml', downloadMedia: true })
    expect(h.run).not.toHaveBeenCalled()
  })

  it('POST with executeNow starts the runner once without awaiting it', async () => {
    let release: (v: unknown) => void = () => undefined
    h.run.mockImplementation(() => new Promise((r) => (release = r)))
    const res = await jobsPost(jsonReq('POST', '/api/migrator/jobs', { action: 'start', config: WXR, executeNow: true }))
    expect(res.status).toBe(202)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.run.mock.calls[0]![0]).toMatchObject({ payload: h.payload })
    release({ status: 'completed' })
  })

  it('POST executeNow swallows runner failures without leaking them', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    h.run.mockRejectedValue(new Error('secret /var/data/path'))
    const res = await jobsPost(jsonReq('POST', '/api/migrator/jobs', { config: WXR, executeNow: true }))
    expect(res.status).toBe(202)
    await new Promise((r) => setTimeout(r, 0))
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret')
    spy.mockRestore()
  })

  it('POST rejects invalid configs and unknown keys with 400 and no value echo', async () => {
    const bad: unknown[] = [
      { sourceType: 'wxr', stagingFilePath: '../../etc/passwd' },
      { sourceType: 'wxr', stagingFilePath: '%2e%2e/x.xml' },
      { sourceType: 'wxr' },
      JSON.parse('{"sourceType":"wxr","stagingFilePath":"a.xml","__proto__":{"polluted":true}}'),
      { sourceType: 'wxr', stagingFilePath: 'a.xml', cptMappings: JSON.parse('{"__proto__":"posts"}') },
      { sourceType: 'wxr', stagingFilePath: 'a.xml', extra: 1 },
      { action: 'start', config: WXR, extra: 1 },
      { action: 'resume', jobId: '7; DROP TABLE', executeNow: false },
      { action: 'resume', jobId: 7, other: true },
      { action: 'explode', config: WXR },
      [],
    ]
    for (const payload of bad) {
      const res = await jobsPost(jsonReq('POST', '/api/migrator/jobs', payload))
      expect(res.status).toBe(400)
      expect(JSON.stringify(await body(res))).not.toContain('passwd')
    }
    expect((await jobsPost(jsonReq('POST', '/api/migrator/jobs', '{not json'))).status).toBe(400)
    expect(h.enqueue).not.toHaveBeenCalled()
  })

  it('POST answers 415 for a non-JSON body', async () => {
    const res = await jobsPost(req('/api/migrator/jobs', { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } }))
    expect(res.status).toBe(415)
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
  })

  it('POST maps staging errors from enqueue to 400/404', async () => {
    h.enqueue.mockRejectedValueOnce(new MigratorStagingError('NOT_FOUND', 'x', 404))
    expect((await jobsPost(jsonReq('POST', '/api/migrator/jobs', WXR))).status).toBe(404)
    h.enqueue.mockRejectedValueOnce(new MigratorStagingError('PATH_TRAVERSAL', 'x', 403))
    expect((await jobsPost(jsonReq('POST', '/api/migrator/jobs', WXR))).status).toBe(400)
  })

  it('POST resumes a job, maps 404/409, and honours executeNow', async () => {
    const ok = await jobsPost(jsonReq('POST', '/api/migrator/jobs', { action: 'resume', jobId: 7, executeNow: true }))
    expect(ok.status).toBe(202)
    expect(await body(ok)).toEqual({ ok: true, jobId: '7', status: 'queued' })
    expect(h.resume).toHaveBeenCalledWith(h.payload, '7')
    await new Promise((r) => setTimeout(r, 0))
    expect(h.run).toHaveBeenCalledTimes(1)
    h.resume.mockRejectedValueOnce(new h.MigratorJobError(404, 'NOT_FOUND', 'x'))
    expect((await jobsPost(jsonReq('POST', '/api/migrator/jobs', { action: 'resume', jobId: '99' }))).status).toBe(404)
    h.resume.mockRejectedValueOnce(new h.MigratorJobError(409, 'CONFLICT', 'x'))
    expect((await jobsPost(jsonReq('POST', '/api/migrator/jobs', { action: 'resume', jobId: '8' }))).status).toBe(409)
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('POST and DELETE answer 503 with Retry-After during quiesce', async () => {
    setQuiescing(true)
    const post = await jobsPost(jsonReq('POST', '/api/migrator/jobs', WXR))
    expect(post.status).toBe(503)
    expect(post.headers.get('retry-after')).toBe('1')
    expect(post.headers.get('cache-control')).toBe(NO_STORE)
    const del = await jobsDelete(req('/api/migrator/jobs?id=7', { method: 'DELETE' }))
    expect(del.status).toBe(503)
    expect(h.enqueue).not.toHaveBeenCalled()
    expect(h.cancel).not.toHaveBeenCalled()
  })

  it('DELETE cancels via query and via JSON body', async () => {
    const q = await jobsDelete(req('/api/migrator/jobs?id=7', { method: 'DELETE' }))
    expect(q.status).toBe(200)
    expect(await body(q)).toEqual({ ok: true, jobId: '7', status: 'cancelled' })
    expect(h.cancel).toHaveBeenCalledWith(h.payload, '7')
    const b = await jobsDelete(jsonReq('DELETE', '/api/migrator/jobs', { jobId: 12 }))
    expect(b.status).toBe(200)
    expect(h.cancel).toHaveBeenLastCalledWith(h.payload, '12')
  })

  it('DELETE validates the id and maps 404', async () => {
    for (const id of ['abc', '0', '-1', '1;DROP', '../x', '']) {
      expect((await jobsDelete(req(`/api/migrator/jobs?id=${encodeURIComponent(id)}`, { method: 'DELETE' }))).status).toBe(400)
    }
    expect((await jobsDelete(req('/api/migrator/jobs', { method: 'DELETE' }))).status).toBe(400)
    expect(h.cancel).not.toHaveBeenCalled()
    h.cancel.mockRejectedValueOnce(new h.MigratorJobError(404, 'NOT_FOUND', 'x'))
    expect((await jobsDelete(req('/api/migrator/jobs?id=55', { method: 'DELETE' }))).status).toBe(404)
  })

  it('returns a generic 500 for unexpected errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    h.list.mockRejectedValueOnce(new Error('db at /secret/path'))
    const res = await jobsGet(req('/api/migrator/jobs', {}, null))
    expect(res.status).toBe(500)
    expect(JSON.stringify(await body(res))).not.toContain('secret')
    spy.mockRestore()
  })
})

describe('GET /api/migrator/jobs/[id]/events', () => {
  interface Row {
    status: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'
    processed: number
    updatedAt: string
  }
  const db = new Map<string, Row>()
  const toEvent = (id: string, r: Row) => ({
    jobId: id,
    status: r.status,
    processedCount: r.processed,
    skippedCount: 0,
    mediaCount: 0,
    redirectCount: 0,
    updatedAt: r.updatedAt,
  })
  const writeProgress = (id: string, patch: Partial<Row>) => {
    const cur = db.get(id) ?? { status: 'processing', processed: 0, updatedAt: '2025-01-01T00:00:00.000Z' }
    db.set(id, { ...cur, ...patch })
  }

  beforeEach(() => {
    db.clear()
    h.progress.mockImplementation(async (_p: unknown, id: string) => (db.has(id) ? toEvent(id, db.get(id)!) : null))
  })

  const open = (id: string, query = '', signal?: AbortSignal) =>
    eventsGet(req(`/api/migrator/jobs/${id}/events${query}`, { signal }, null), { params: Promise.resolve({ id }) })

  const readFrame = async (reader: ReadableStreamDefaultReader<Uint8Array>, advanceMs = 0): Promise<string | null> => {
    const pending = reader.read()
    if (advanceMs > 0) await vi.advanceTimersByTimeAsync(advanceMs)
    const { value, done } = await pending
    return done ? null : new TextDecoder().decode(value)
  }

  it('sets SSE headers and emits the first progress frame', async () => {
    writeProgress('7', { processed: 3 })
    const res = await open('7')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('connection')).toBe('keep-alive')
    const reader = res.body!.getReader()
    const first = (await readFrame(reader))!
    expect(first).toBe(`event: progress\ndata: ${JSON.stringify(toEvent('7', db.get('7')!))}\n\n`)
    await reader.cancel()
  })

  it('reads progress written by another instance (no in-process emitter) and emits change, heartbeat, terminal and end', async () => {
    vi.useFakeTimers()
    writeProgress('7', { status: 'processing', processed: 1 })
    const res = await open('7')
    const reader = res.body!.getReader()
    expect((await readFrame(reader))!).toContain('"processedCount":1')

    // "Worker A" writes progress; this handler (worker B) only sees the database row.
    writeProgress('7', { processed: 5, updatedAt: '2025-01-01T00:00:05.000Z' })
    const change = (await readFrame(reader, 1000))!
    expect(change).toMatch(/^event: progress\ndata: /)
    expect(change).toContain('"processedCount":5')

    expect(await readFrame(reader, 1000)).toBe(': ping\n\n')

    writeProgress('7', { status: 'completed', processed: 9, updatedAt: '2025-01-01T00:00:09.000Z' })
    const last = (await readFrame(reader, 1000))!
    expect(last).toContain('event: progress')
    expect(last).toContain('"status":"completed"')
    expect(last.endsWith('event: end\ndata: {}\n\n')).toBe(true)
    expect(await readFrame(reader)).toBeNull()
  })

  it('two concurrent streams each see the shared row', async () => {
    vi.useFakeTimers()
    writeProgress('3', { processed: 1 })
    const a = (await open('3')).body!.getReader()
    const b = (await open('3')).body!.getReader()
    expect(await readFrame(a)).toContain('"processedCount":1')
    expect(await readFrame(b)).toContain('"processedCount":1')
    writeProgress('3', { status: 'failed', processed: 2, updatedAt: '2025-01-01T00:01:00.000Z' })
    expect(await readFrame(a, 1000)).toContain('"status":"failed"')
    expect(await readFrame(b, 0)).toContain('"status":"failed"')
  })

  it('?once=1 emits one progress frame and closes', async () => {
    writeProgress('7', { processed: 2 })
    const reader = (await open('7', '?once=1')).body!.getReader()
    const frame = (await readFrame(reader))!
    expect(frame.match(/event: progress/g)).toHaveLength(1)
    expect(frame).not.toContain('event: end')
    expect(await readFrame(reader)).toBeNull()
    expect(h.progress).toHaveBeenCalledTimes(1)
  })

  it('emits end immediately for a terminal job', async () => {
    writeProgress('7', { status: 'cancelled' })
    const reader = (await open('7')).body!.getReader()
    const frame = (await readFrame(reader))!
    expect(frame).toContain('"status":"cancelled"')
    expect(frame.endsWith('event: end\ndata: {}\n\n')).toBe(true)
    expect(await readFrame(reader)).toBeNull()
  })

  it('clamps pollMs to 250..5000', async () => {
    vi.useFakeTimers()
    writeProgress('7', {})
    const fast = (await open('7', '?pollMs=1')).body!.getReader()
    await readFrame(fast)
    const pending = fast.read()
    await vi.advanceTimersByTimeAsync(249)
    expect(h.progress).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.progress).toHaveBeenCalledTimes(2)
    await pending
    await fast.cancel()

    h.progress.mockClear()
    const slow = (await open('7', '?pollMs=999999')).body!.getReader()
    await readFrame(slow)
    const p2 = slow.read()
    await vi.advanceTimersByTimeAsync(4999)
    expect(h.progress).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.progress).toHaveBeenCalledTimes(2)
    await p2
    await slow.cancel()
  })

  it('stops polling when the client aborts', async () => {
    vi.useFakeTimers()
    writeProgress('7', {})
    const ac = new AbortController()
    const reader = (await open('7', '', ac.signal)).body!.getReader()
    await readFrame(reader)
    const pending = reader.read()
    await vi.advanceTimersByTimeAsync(500)
    ac.abort()
    expect((await pending).done).toBe(true)
    const calls = h.progress.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.progress.mock.calls.length).toBe(calls)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops polling when the reader cancels the stream', async () => {
    vi.useFakeTimers()
    writeProgress('7', {})
    const reader = (await open('7')).body!.getReader()
    await readFrame(reader)
    const pending = reader.read()
    await vi.advanceTimersByTimeAsync(300)
    await reader.cancel()
    await pending
    const calls = h.progress.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.progress.mock.calls.length).toBe(calls)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('answers 404 for an unknown job and 400 for an unsafe id', async () => {
    const res = await open('404')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe(NO_STORE)
    expect((await open('abc')).status).toBe(400)
    expect((await open('1;DROP')).status).toBe(400)
  })

  it('replaces a malformed progress row with a minimal safe event', async () => {
    h.progress.mockResolvedValueOnce({ jobId: '7', status: 'bogus', processedCount: -1 })
    const reader = (await open('7', '?once=1')).body!.getReader()
    const frame = (await readFrame(reader))!
    const data = JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as Record<string, unknown>
    expect(data).toMatchObject({ jobId: '7', status: 'processing', processedCount: 0 })
  })
})
