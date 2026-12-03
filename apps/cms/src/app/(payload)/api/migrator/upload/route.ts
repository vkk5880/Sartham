import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { NextResponse } from 'next/server'
import { AdminAuthError, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole'
import { isQuiescing } from '@/lib/lifecycle/quiesce'
import {
  ALLOWED_MIGRATOR_UPLOAD_MIMES,
  DEFAULT_MAX_UPLOAD_BYTES,
  MigratorStagingError,
  ensureMigratorStagingDir,
  resolveContainedStagingFile,
  safeUnlinkStagingFile,
  sanitizeMigratorUploadFilename,
  validateZipArchiveEntries,
} from '@/features/migrator/staging'

export const dynamic = 'force-dynamic'

const HEADERS = { 'Cache-Control': 'private, no-store' } as const
const MAX_PART_HEADER_BYTES = 8 * 1024
const MAX_FILENAME_HEADER_LENGTH = 1024
const MULTIPART_OVERHEAD_ALLOWANCE = 16 * 1024
const XML_SNIFF_BYTES = 1024

class UploadError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'UploadError'
    this.status = status
  }
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } })
}

function maxUploadBytes(): number {
  const raw = process.env.MIGRATOR_MAX_UPLOAD_BYTES?.trim()
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MAX_UPLOAD_BYTES
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed >= 1024 ? parsed : DEFAULT_MAX_UPLOAD_BYTES
}

function isAllowedMime(contentType: string | null | undefined): boolean {
  const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime === '') return true
  return (Array.from(ALLOWED_MIGRATOR_UPLOAD_MIMES as Iterable<string>) as string[]).includes(mime)
}

function decodeHeaderFilename(value: string): string {
  let current = value
  for (let round = 0; round < 2; round += 1) {
    try {
      const next = decodeURIComponent(current)
      if (next === current) break
      current = next
    } catch {
      break
    }
  }
  return current
}

/** Rejects traversal, separators and control characters before the name is reduced to a base name. */
function assertSafeUploadName(name: string): void {
  const hasControl = Array.from(name).some((ch) => {
    const code = ch.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })
  if (hasControl || name.includes('/') || name.includes('\\') || name.split(/[\\/]/).includes('..')) {
    throw new UploadError(400, 'Invalid filename.')
  }
}

/** Counts real bytes and aborts the pipeline as soon as the limit is passed. */
function createLimitTransform(limit: number, onBytes: (n: number) => void): Transform {
  let total = 0
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
      total += chunk.length
      onBytes(total)
      if (total > limit) {
        cb(new UploadError(413, 'File exceeds the maximum upload size.'))
        return
      }
      cb(null, chunk)
    },
  })
}

interface MultipartFile {
  filename: string
  contentType: string | null
  content: AsyncGenerator<Buffer, void, undefined>
}

function parseBoundary(contentType: string): string {
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType)
  const boundary = match?.[1] ?? match?.[2]
  if (!boundary || !/^[0-9A-Za-z'()+_,\-./:=? ]+$/.test(boundary)) throw new UploadError(400, 'Missing multipart boundary.')
  return boundary
}

/**
 * Streaming multipart reader for exactly one `file` part. Memory is bounded by one source chunk, the
 * delimiter-length carry-over and the 8 KiB part header limit.
 */
async function openMultipartFile(source: AsyncIterable<Buffer>, boundary: string): Promise<MultipartFile> {
  const iterator = source[Symbol.asyncIterator]()
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  let buffer: Buffer = Buffer.from('\r\n') // lets the opening delimiter match like every later one
  let ended = false

  async function pull(): Promise<boolean> {
    if (ended) return false
    const next = await iterator.next()
    if (next.done) {
      ended = true
      return false
    }
    buffer = Buffer.concat([buffer, Buffer.from(next.value)])
    return true
  }

  async function need(length: number, limit: number): Promise<void> {
    while (buffer.length < length) {
      if (buffer.length > limit) throw new UploadError(400, 'Malformed multipart body.')
      if (!(await pull())) throw new UploadError(400, 'Malformed multipart body.')
    }
  }

  await need(delimiter.length + 2, MAX_PART_HEADER_BYTES)
  if (!buffer.subarray(0, delimiter.length).equals(delimiter)) throw new UploadError(400, 'Malformed multipart body.')
  if (buffer[delimiter.length] !== 0x0d || buffer[delimiter.length + 1] !== 0x0a) {
    throw new UploadError(400, 'Multipart body has no file part.')
  }
  buffer = buffer.subarray(delimiter.length + 2)

  let headerEnd = -1
  const headerSep = Buffer.from('\r\n\r\n')
  for (;;) {
    headerEnd = buffer.indexOf(headerSep)
    if (headerEnd >= 0) break
    if (buffer.length > MAX_PART_HEADER_BYTES) throw new UploadError(400, 'Multipart part headers are too large.')
    if (!(await pull())) throw new UploadError(400, 'Malformed multipart body.')
  }
  if (headerEnd > MAX_PART_HEADER_BYTES) throw new UploadError(400, 'Multipart part headers are too large.')
  const headerText = buffer.subarray(0, headerEnd).toString('utf8')
  buffer = buffer.subarray(headerEnd + headerSep.length)

  let disposition = ''
  let partType: string | null = null
  for (const line of headerText.split('\r\n')) {
    const idx = line.indexOf(':')
    if (idx <= 0) throw new UploadError(400, 'Malformed multipart part headers.')
    const name = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (name === 'content-disposition') disposition = value
    else if (name === 'content-type') partType = value
  }
  const fieldName = /;\s*name="([^"]*)"/i.exec(disposition)?.[1]
  if (!/^form-data\b/i.test(disposition) || fieldName !== 'file') {
    throw new UploadError(400, 'The first multipart part must be named "file".')
  }
  const rawFilename = /;\s*filename="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1]
  if (rawFilename === undefined || rawFilename.length === 0) throw new UploadError(400, 'The file part has no filename.')
  const filename = rawFilename.replace(/\\(.)/g, '$1')

  async function* content(): AsyncGenerator<Buffer, void, undefined> {
    for (;;) {
      const at = buffer.indexOf(delimiter)
      if (at >= 0) {
        if (at > 0) yield buffer.subarray(0, at)
        buffer = buffer.subarray(at + delimiter.length)
        await need(2, MAX_PART_HEADER_BYTES)
        if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
          // Closing delimiter. Anything after it is an epilogue and is never read.
          return
        }
        throw new UploadError(400, 'Only one multipart part is allowed.')
      }
      const keep = delimiter.length - 1
      if (buffer.length > keep) {
        yield buffer.subarray(0, buffer.length - keep)
        buffer = buffer.subarray(buffer.length - keep)
      }
      if (!(await pull())) throw new UploadError(400, 'Multipart body ended unexpectedly.')
    }
  }

  return { filename, contentType: partType, content: content() }
}

async function looksLikeXml(filePath: string): Promise<boolean> {
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(XML_SNIFF_BYTES)
    const { bytesRead } = await handle.read(buf, 0, XML_SNIFF_BYTES, 0)
    let text = buf.subarray(0, bytesRead).toString('utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const first = text.trimStart()[0]
    return first === '<'
  } finally {
    await handle.close()
  }
}

function stagingErrorStatus(err: MigratorStagingError, fallback: number): number {
  if (err.code === 'UNSUPPORTED_ARCHIVE') return 415
  if (err.code === 'ZIP_BOMB') return 413
  return err.status === 413 || err.status === 415 ? err.status : fallback
}

function genericMessage(status: number): string {
  if (status === 413) return 'Upload is too large.'
  if (status === 415) return 'Unsupported file type.'
  if (status === 404) return 'Not found.'
  return 'Invalid upload.'
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return json({ error: error.message }, error.status)
  if (error instanceof UploadError) return json({ error: error.message }, error.status)
  if (error instanceof MigratorStagingError) {
    const status = stagingErrorStatus(error, 400)
    return json({ error: genericMessage(status), code: error.code }, status)
  }
  if (error instanceof SyntaxError) return json({ error: 'Malformed request.' }, 400)
  console.error(JSON.stringify({ level: 'error', event: 'migrator_upload_failed', name: (error as Error)?.name }))
  return json({ error: 'Internal server error.' }, 500)
}

export async function POST(req: Request): Promise<NextResponse> {
  let relativeName: string | null = null
  try {
    await requireAdminRole(['superadmin'], { json: true })
    assertSameOriginMutation(req)
    if (isQuiescing()) return json({ error: 'The system is busy. Try again shortly.' }, 503, { 'Retry-After': '1' })

    const limit = maxUploadBytes()
    const requestType = req.headers.get('content-type') ?? ''
    const mediaType = requestType.split(';')[0]?.trim().toLowerCase() ?? ''
    const isMultipart = mediaType === 'multipart/form-data'

    const declared = Number.parseInt(req.headers.get('content-length') ?? '', 10)
    if (Number.isFinite(declared) && declared > limit + (isMultipart ? MULTIPART_OVERHEAD_ALLOWANCE : 0)) {
      return json({ error: genericMessage(413) }, 413)
    }
    if (!req.body) throw new UploadError(400, 'Empty upload body.')
    const source = Readable.fromWeb(req.body as unknown as NodeWebReadableStream<Uint8Array>)

    let rawFilename: string
    let partMime: string | null
    let content: AsyncIterable<Buffer> | Readable
    if (isMultipart) {
      const boundary = parseBoundary(requestType)
      const file = await openMultipartFile(source as AsyncIterable<Buffer>, boundary)
      rawFilename = decodeHeaderFilename(file.filename)
      partMime = file.contentType
      content = file.content
    } else {
      const header = req.headers.get('x-migrator-filename')
      if (!header || header.length > MAX_FILENAME_HEADER_LENGTH) throw new UploadError(400, 'Missing x-migrator-filename header.')
      rawFilename = decodeHeaderFilename(header)
      partMime = requestType
      content = source
    }

    // Everything below this line may touch the disk: validate the name and the type first.
    assertSafeUploadName(rawFilename)
    const { sanitizedFilename, extension } = sanitizeMigratorUploadFilename(rawFilename)
    if (!isAllowedMime(partMime)) throw new UploadError(415, genericMessage(415))

    const ext = extension.startsWith('.') ? extension : `.${extension}`
    const lowerName = sanitizedFilename.toLowerCase()
    const base = lowerName.endsWith(ext) ? sanitizedFilename.slice(0, sanitizedFilename.length - ext.length) : sanitizedFilename
    const stagingId = randomUUID()
    relativeName = `${stagingId}-${base}${ext}`

    await ensureMigratorStagingDir()
    const { filePath } = await resolveContainedStagingFile(relativeName, undefined, { allowMissing: true })

    let bytes = 0
    const abort = req.signal
    await pipeline(
      content as AsyncIterable<Buffer>,
      createLimitTransform(limit, (n) => {
        bytes = n
      }),
      fs.createWriteStream(filePath, { flags: 'wx', mode: 0o640 }),
      { signal: abort },
    )

    await resolveContainedStagingFile(relativeName)
    if (ext === '.zip') {
      await validateZipArchiveEntries(filePath)
    } else if (!(await looksLikeXml(filePath))) {
      throw new UploadError(400, 'The file is not valid XML.')
    }

    return json({ ok: true, stagingId, stagingPath: relativeName, filename: sanitizedFilename, bytes }, 201)
  } catch (error) {
    if (relativeName !== null) {
      try {
        await safeUnlinkStagingFile(relativeName)
      } catch {
        // cleanup is best effort
      }
    }
    if (req.signal.aborted) return json({ error: 'Upload aborted.' }, 400)
    return errorResponse(error)
  }
}
