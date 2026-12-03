'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { cn } from '@/lib/utils'

/** 250 MiB. Mirrors the server default; the server enforces the real limit. */
export const DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES = 262_144_000

const DEFAULT_UPLOAD_ENDPOINT = '/api/migrator/upload'
const ALLOWED_MIME = new Set([
  'application/xml',
  'text/xml',
  'application/zip',
  'application/x-zip-compressed',
  'application/octet-stream',
])

export type MigratorUploadFileLike = { name: string; size: number; type?: string }

export type MigratorFileValidationResult =
  | { ok: true; extension: '.xml' | '.zip' }
  | { ok: false; error: string }

export type MigratorUploadResult = {
  ok: true
  stagingId: string
  stagingPath: string
  filename: string
  bytes: number
}

export type MigratorDropzoneProps = {
  uploadEndpoint?: string
  maxBytes?: number
  disabled?: boolean
  onUploadComplete: (res: MigratorUploadResult) => void
  onError?: (msg: string) => void
  className?: string
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * Client-side UX check only. The server re-validates everything.
 * Never throws.
 */
export function validateMigratorUploadFile(
  file: MigratorUploadFileLike | null | undefined,
  maxBytes: number = DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES,
): MigratorFileValidationResult {
  try {
    if (!file || typeof file.name !== 'string' || typeof file.size !== 'number') {
      return { ok: false, error: 'No file selected.' }
    }
    const name = file.name
    if (name.length === 0 || /[/\\\0]/.test(name)) {
      return { ok: false, error: 'The file name is not valid.' }
    }
    const lower = name.toLowerCase()
    const extension = lower.endsWith('.xml') ? '.xml' : lower.endsWith('.zip') ? '.zip' : null
    if (!extension) return { ok: false, error: 'Only .xml (WordPress export) or .zip files are accepted.' }
    if (lower.length === extension.length) return { ok: false, error: 'The file name is not valid.' }
    const mime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : ''
    if (mime !== '' && !ALLOWED_MIME.has(mime)) {
      return { ok: false, error: 'This file type is not supported. Use .xml or .zip.' }
    }
    if (!Number.isFinite(file.size) || file.size < 1) return { ok: false, error: 'The file is empty.' }
    const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES
    if (file.size > limit) {
      return { ok: false, error: `The file is too large (maximum ${formatBytes(limit)}).` }
    }
    return { ok: true, extension }
  } catch {
    return { ok: false, error: 'The file could not be checked.' }
  }
}

function headerFilename(name: string): string {
  // Plain ASCII names are sent as-is; anything else (including "%") is percent-encoded.
  // The upload route decodes the value with decodeURIComponent.
  return /^[A-Za-z0-9._ -]+$/.test(name) ? name : encodeURIComponent(name)
}

function statusMessage(status: number): string {
  switch (status) {
    case 400:
      return 'The server rejected this file.'
    case 401:
      return 'Your session has expired. Sign in again and retry.'
    case 403:
      return 'You do not have permission to import content.'
    case 413:
      return 'The file is too large for the server.'
    case 415:
      return 'The server does not accept this file type.'
    default:
      return 'The upload failed. Try again.'
  }
}

function parseResult(text: string): MigratorUploadResult | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null
    if (
      v &&
      v.ok === true &&
      typeof v.stagingId === 'string' &&
      typeof v.stagingPath === 'string' &&
      typeof v.filename === 'string' &&
      typeof v.bytes === 'number'
    ) {
      return { ok: true, stagingId: v.stagingId, stagingPath: v.stagingPath, filename: v.filename, bytes: v.bytes }
    }
  } catch {
    // fall through
  }
  return null
}

type Phase = 'idle' | 'selected' | 'uploading' | 'success' | 'error'

export function MigratorDropzone({
  uploadEndpoint,
  maxBytes = DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES,
  disabled = false,
  onUploadComplete,
  onError,
  className,
}: MigratorDropzoneProps) {
  const inputRef = React.useRef<HTMLInputElement>(null)
  const xhrRef = React.useRef<XMLHttpRequest | null>(null)
  const [dragActive, setDragActive] = React.useState(false)
  const [phase, setPhase] = React.useState<Phase>('idle')
  const [fileInfo, setFileInfo] = React.useState<{ name: string; size: number } | null>(null)
  const [percent, setPercent] = React.useState(0)
  const [message, setMessage] = React.useState('')
  const [announce, setAnnounce] = React.useState('')
  const lastMilestone = React.useRef(0)

  const detach = React.useCallback(() => {
    const xhr = xhrRef.current
    xhrRef.current = null
    if (xhr) {
      xhr.onload = null
      xhr.onerror = null
      xhr.onabort = null
      xhr.ontimeout = null
      if (xhr.upload) xhr.upload.onprogress = null
      xhr.abort()
    }
  }, [])

  React.useEffect(() => detach, [detach])

  const fail = React.useCallback(
    (msg: string) => {
      setPhase('error')
      setMessage(msg)
      setAnnounce(`Error: ${msg}`)
      onError?.(msg)
    },
    [onError],
  )

  const upload = (file: File, extra = '') => {
    const xhr = new XMLHttpRequest()
    xhrRef.current = xhr
    lastMilestone.current = 0
    setPercent(0)
    setPhase('uploading')
    setMessage(extra)
    setAnnounce(`Uploading ${file.name}${extra ? `. ${extra}` : ''}`)

    const finish = () => {
      if (xhrRef.current === xhr) xhrRef.current = null
    }

    xhr.upload.onprogress = (e: ProgressEvent) => {
      if (!e.lengthComputable || e.total <= 0) return
      const p = Math.max(0, Math.min(100, Math.floor((e.loaded / e.total) * 100)))
      setPercent(p)
      const milestone = Math.floor(p / 25) * 25
      if (milestone > lastMilestone.current) {
        lastMilestone.current = milestone
        setAnnounce(`Upload ${milestone}% complete`)
      }
    }
    xhr.onload = () => {
      finish()
      if (xhr.status === 201) {
        const res = parseResult(xhr.responseText)
        if (res) {
          setPercent(100)
          setPhase('success')
          setMessage('Upload complete.')
          setAnnounce(`Upload complete: ${file.name}`)
          onUploadComplete(res)
          return
        }
        fail('The server sent an unexpected response.')
        return
      }
      fail(statusMessage(xhr.status))
    }
    xhr.onerror = () => {
      finish()
      fail('Network error. Check your connection and try again.')
    }
    xhr.ontimeout = () => {
      finish()
      fail('The upload timed out. Try again.')
    }
    xhr.onabort = () => {
      finish()
      setPhase('idle')
      setFileInfo(null)
      setPercent(0)
      setMessage('Upload cancelled.')
      setAnnounce('Upload cancelled')
    }

    xhr.open('POST', uploadEndpoint ?? DEFAULT_UPLOAD_ENDPOINT)
    xhr.setRequestHeader('x-migrator-filename', headerFilename(file.name))
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.withCredentials = true
    xhr.send(file)
  }

  const handleFiles = (files: FileList | File[] | null | undefined) => {
    if (disabled || phase === 'uploading') return
    const list = files ? Array.from(files) : []
    const file = list[0]
    const check = validateMigratorUploadFile(file, maxBytes)
    if (!file || !check.ok) {
      setFileInfo(file ? { name: file.name, size: file.size } : null)
      fail(check.ok ? 'No file selected.' : check.error)
      return
    }
    setFileInfo({ name: file.name, size: file.size })
    setPhase('selected')
    setAnnounce(
      list.length > 1
        ? `Selected ${file.name}. Only the first file is used.`
        : `Selected ${file.name} (${formatBytes(file.size)})`,
    )
    upload(file, list.length > 1 ? 'Only the first file is used.' : '')
  }

  const openPicker = () => {
    if (disabled || phase === 'uploading') return
    inputRef.current?.click()
  }

  const reset = () => {
    detach()
    setPhase('idle')
    setFileInfo(null)
    setPercent(0)
    setMessage('')
    setAnnounce('Ready for a new file')
  }

  const blocked = disabled || phase === 'uploading'

  return (
    <Card
      data-slot="migrator-dropzone"
      data-state={phase}
      data-drag-active={dragActive ? 'true' : 'false'}
      data-disabled={disabled ? 'true' : 'false'}
      className={cn(
        'border-dashed border-[var(--admin-border)] bg-[var(--admin-card)] text-[var(--admin-card-foreground)] transition-colors',
        dragActive && 'border-[var(--admin-primary)] bg-[var(--admin-muted)]',
        phase === 'error' && 'border-[var(--admin-destructive)]',
        disabled && 'opacity-60',
        className,
      )}
    >
      <CardContent
        role="group"
        aria-label="WordPress export upload"
        tabIndex={disabled ? -1 : 0}
        className="flex flex-col items-center gap-3 text-center outline-none focus-visible:ring-2 focus-visible:ring-[var(--admin-ring)]"
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            openPicker()
          }
        }}
        onDragEnter={(e) => {
          e.preventDefault()
          if (!blocked) setDragActive(true)
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (!blocked) setDragActive(true)
        }}
        onDragLeave={(e) => {
          e.preventDefault()
          setDragActive(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDragActive(false)
          if (blocked) return
          handleFiles(e.dataTransfer?.files)
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".xml,.zip,application/xml,text/xml,application/zip"
          className="sr-only"
          tabIndex={-1}
          aria-label="Choose WordPress export file"
          data-testid="migrator-file-input"
          disabled={disabled}
          onChange={(e) => {
            const input = e.currentTarget
            handleFiles(input.files)
            input.value = ''
          }}
        />

        <p className="text-sm font-medium">
          {dragActive ? 'Drop the file to upload' : 'Drag a WordPress export (.xml or .zip) here'}
        </p>
        <p className="text-xs text-[var(--admin-muted-foreground)]">
          Maximum {formatBytes(maxBytes)}. Only the first file is used.
        </p>

        {fileInfo ? (
          <div className="flex max-w-full items-center gap-2 text-sm">
            <span className="truncate" data-testid="migrator-file-name">
              {fileInfo.name}
            </span>
            <Badge variant="secondary">{formatBytes(fileInfo.size)}</Badge>
          </div>
        ) : null}

        {phase === 'uploading' ? (
          <div className="w-full">
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--admin-muted)]">
              <div
                role="progressbar"
                aria-label="Upload progress"
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-full bg-[var(--admin-primary)] transition-[width]"
                style={{ width: `${percent}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-[var(--admin-muted-foreground)]">{percent}%</p>
          </div>
        ) : null}

        {phase === 'error' ? (
          <p className="text-sm text-[var(--admin-destructive)]" data-testid="migrator-error">
            {message}
          </p>
        ) : message ? (
          <p className="text-xs text-[var(--admin-muted-foreground)]">{message}</p>
        ) : null}

        <div className="flex gap-2">
          {phase === 'uploading' ? (
            <Button type="button" variant="outline" onClick={() => xhrRef.current?.abort()}>
              Cancel upload
            </Button>
          ) : phase === 'success' || phase === 'error' ? (
            <Button type="button" variant="outline" disabled={disabled} onClick={reset}>
              Choose another file
            </Button>
          ) : (
            <Button type="button" disabled={blocked} onClick={openPicker}>
              Choose file
            </Button>
          )}
        </div>

        <div aria-live="polite" role="status" className="sr-only" data-testid="migrator-status">
          {announce}
        </div>
      </CardContent>
    </Card>
  )
}
