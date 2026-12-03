// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES,
  MigratorDropzone,
  validateMigratorUploadFile,
  type MigratorDropzoneProps,
} from '@/components/kibo/Dropzone'

class FakeXHR {
  static instances: FakeXHR[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = undefined
  withCredentials = false
  status = 0
  responseText = ''
  aborted = false
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  ontimeout: (() => void) | null = null
  upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null }
  constructor() {
    FakeXHR.instances.push(this)
  }
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v
  }
  send(body: unknown) {
    this.body = body
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total })
  }
  respond(status: number, body: string) {
    this.status = status
    this.responseText = body
    this.onload?.()
  }
}

beforeEach(() => {
  FakeXHR.instances = []
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const OK_BODY = { ok: true, stagingId: 'abc', stagingPath: 'abc-export.xml', filename: 'export.xml', bytes: 5 }

function mkFile(name: string, content = 'hello', type = 'text/xml'): File {
  return new File([content], name, { type })
}

function setup(props: Partial<MigratorDropzoneProps> = {}) {
  const onUploadComplete = vi.fn()
  const onError = vi.fn()
  const utils = render(
    <div className="cms-admin-surface" data-testid="surface">
      <MigratorDropzone onUploadComplete={onUploadComplete} onError={onError} {...props} />
    </div>,
  )
  const input = screen.getByTestId('migrator-file-input') as HTMLInputElement
  const card = () => document.querySelector('[data-slot="migrator-dropzone"]') as HTMLElement
  const area = () => screen.getByRole('group')
  const pick = (f: File) => fireEvent.change(input, { target: { files: [f] } })
  return { ...utils, onUploadComplete, onError, input, card, area, pick }
}

describe('validateMigratorUploadFile', () => {
  const ok = (name: string, size = 10, type?: string) => validateMigratorUploadFile({ name, size, type })

  it('accepts .xml and .zip case-insensitively', () => {
    expect(ok('a.xml')).toEqual({ ok: true, extension: '.xml' })
    expect(ok('A.ZIP')).toEqual({ ok: true, extension: '.zip' })
  })
  it('handles null and undefined', () => {
    expect(validateMigratorUploadFile(null).ok).toBe(false)
    expect(validateMigratorUploadFile(undefined).ok).toBe(false)
    expect(validateMigratorUploadFile({} as never).ok).toBe(false)
  })
  it.each(['a.exe', 'a.js', 'a.xml.exe', 'a', '.xml', '.zip', 'dir/a.xml', 'dir\\a.xml', 'a\0.xml', ''])(
    'rejects name %j',
    (name) => {
      const r = ok(name)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.length).toBeGreaterThan(0)
    },
  )
  it('checks MIME allowlist and allows empty MIME', () => {
    for (const t of ['application/xml', 'text/xml', 'application/zip', 'application/x-zip-compressed', 'application/octet-stream', '', undefined]) {
      expect(ok('a.xml', 10, t).ok).toBe(true)
    }
    expect(ok('a.xml', 10, 'text/html').ok).toBe(false)
    expect(ok('a.zip', 10, 'application/x-msdownload').ok).toBe(false)
  })
  it('enforces size boundaries', () => {
    expect(ok('a.xml', 0).ok).toBe(false)
    expect(ok('a.xml', 1).ok).toBe(true)
    expect(validateMigratorUploadFile({ name: 'a.xml', size: 100 }, 100).ok).toBe(true)
    expect(validateMigratorUploadFile({ name: 'a.xml', size: 101 }, 100).ok).toBe(false)
    expect(ok('a.xml', DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES).ok).toBe(true)
    expect(ok('a.xml', DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES + 1).ok).toBe(false)
    expect(ok('a.xml', Number.NaN).ok).toBe(false)
    expect(DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES).toBe(262_144_000)
  })
})

describe('MigratorDropzone', () => {
  it('renders inside .cms-admin-surface with a hidden accessible input', () => {
    const { input, card } = setup()
    expect(screen.getByTestId('surface').classList.contains('cms-admin-surface')).toBe(true)
    expect(card().closest('.cms-admin-surface')).not.toBeNull()
    expect(input.type).toBe('file')
    expect(input.accept).toBe('.xml,.zip,application/xml,text/xml,application/zip')
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeTruthy()
    expect(card().getAttribute('data-state')).toBe('idle')
  })

  it('toggles drag-active on dragenter, dragleave and drop', () => {
    const { area, card } = setup()
    fireEvent.dragEnter(area())
    expect(card().getAttribute('data-drag-active')).toBe('true')
    fireEvent.dragLeave(area())
    expect(card().getAttribute('data-drag-active')).toBe('false')
    fireEvent.dragOver(area())
    expect(card().getAttribute('data-drag-active')).toBe('true')
    fireEvent.drop(area(), { dataTransfer: { files: [] } })
    expect(card().getAttribute('data-drag-active')).toBe('false')
  })

  it.each(['export.xml', 'site.ZIP'])('accepts %s and starts an upload', (name) => {
    const { pick, card } = setup()
    pick(mkFile(name, 'x', ''))
    expect(FakeXHR.instances).toHaveLength(1)
    expect(card().getAttribute('data-state')).toBe('uploading')
    expect(screen.getByTestId('migrator-file-name').textContent).toBe(name)
  })

  it('accepts a dropped file and uses only the first of several', () => {
    const { area } = setup()
    const a = mkFile('a.xml')
    const b = mkFile('b.xml')
    fireEvent.drop(area(), { dataTransfer: { files: [a, b] } })
    expect(FakeXHR.instances).toHaveLength(1)
    expect(FakeXHR.instances[0].body).toBe(a)
    expect(screen.getByTestId('migrator-status').textContent).toContain('Only the first file is used')
  })

  it.each([
    ['evil.exe'],
    ['evil.js'],
    ['a.xml.exe'],
  ])('rejects %s without starting an upload', (name) => {
    const { pick, onError, onUploadComplete } = setup()
    pick(mkFile(name))
    expect(FakeXHR.instances).toHaveLength(0)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onUploadComplete).not.toHaveBeenCalled()
    expect(screen.getByTestId('migrator-error').textContent!.length).toBeGreaterThan(0)
  })

  it('rejects empty and oversized files', () => {
    const { pick, onError } = setup({ maxBytes: 4 })
    pick(mkFile('a.xml', ''))
    pick(mkFile('a.xml', '12345'))
    expect(FakeXHR.instances).toHaveLength(0)
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it('sends the raw file with the expected request details', () => {
    const { pick } = setup()
    const f = mkFile('export.xml', 'data', 'text/xml')
    pick(f)
    const x = FakeXHR.instances[0]
    expect(x.method).toBe('POST')
    expect(x.url).toBe('/api/migrator/upload')
    expect(x.headers['x-migrator-filename']).toBe('export.xml')
    expect(x.headers['content-type']).toBe('text/xml')
    expect(x.withCredentials).toBe(true)
    expect(x.body).toBe(f)
    expect(x.body).not.toBeInstanceOf(FormData)
  })

  it('uses a custom endpoint, octet-stream fallback and encodes non-ASCII names', () => {
    const { pick } = setup({ uploadEndpoint: '/custom/up' })
    pick(mkFile('é 100%.xml', 'x', ''))
    const x = FakeXHR.instances[0]
    expect(x.url).toBe('/custom/up')
    expect(x.headers['content-type']).toBe('application/octet-stream')
    expect(x.headers['x-migrator-filename']).toBe(encodeURIComponent('é 100%.xml'))
  })

  it('renders progress with aria values', () => {
    const { pick } = setup()
    pick(mkFile('a.xml'))
    const bar = screen.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuemin')).toBe('0')
    expect(bar.getAttribute('aria-valuemax')).toBe('100')
    expect(bar.getAttribute('aria-valuenow')).toBe('0')
    act(() => FakeXHR.instances[0].progress(50, 100))
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50')
    expect((screen.getByRole('progressbar') as HTMLElement).style.width).toBe('50%')
    expect(screen.getByTestId('migrator-status').textContent).toContain('50%')
  })

  it('calls onUploadComplete with the parsed 201 body', () => {
    const { pick, onUploadComplete, onError, card } = setup()
    pick(mkFile('export.xml'))
    act(() => FakeXHR.instances[0].respond(201, JSON.stringify(OK_BODY)))
    expect(onUploadComplete).toHaveBeenCalledWith(OK_BODY)
    expect(onError).not.toHaveBeenCalled()
    expect(card().getAttribute('data-state')).toBe('success')
    expect(screen.getByTestId('migrator-status').textContent).toContain('Upload complete')
  })

  it.each([400, 401, 403, 413, 415, 500])('status %i calls onError only', (status) => {
    const { pick, onUploadComplete, onError } = setup()
    pick(mkFile('export.xml'))
    act(() => FakeXHR.instances[0].respond(status, JSON.stringify({ error: 'stack at /srv/secret' })))
    expect(onUploadComplete).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    const msg = onError.mock.calls[0][0] as string
    expect(msg.length).toBeGreaterThan(0)
    expect(msg).not.toContain('secret')
    expect(screen.getByTestId('migrator-error').textContent).toBe(msg)
  })

  it('treats network error, timeout and invalid JSON as failures', () => {
    const a = setup()
    a.pick(mkFile('a.xml'))
    act(() => FakeXHR.instances[0].onerror?.())
    expect(a.onError).toHaveBeenCalledTimes(1)
    expect(a.onUploadComplete).not.toHaveBeenCalled()
    cleanup()

    const b = setup()
    b.pick(mkFile('a.xml'))
    act(() => FakeXHR.instances[1].ontimeout?.())
    expect(b.onError).toHaveBeenCalledTimes(1)
    cleanup()

    const c = setup()
    c.pick(mkFile('a.xml'))
    act(() => FakeXHR.instances[2].respond(201, 'not json'))
    expect(c.onError).toHaveBeenCalledTimes(1)
    expect(c.onUploadComplete).not.toHaveBeenCalled()
  })

  it('announces selection, errors and success in an aria-live region', () => {
    const { pick } = setup()
    const live = screen.getByTestId('migrator-status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    pick(mkFile('export.xml'))
    expect(live.textContent).toContain('export.xml')
    act(() => FakeXHR.instances[0].respond(413, '{}'))
    expect(live.textContent).toContain('Error')
  })

  it('cancels an upload without reporting an error', () => {
    const { pick, onError, onUploadComplete, card } = setup()
    pick(mkFile('a.xml'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }))
    expect(FakeXHR.instances[0].aborted).toBe(true)
    expect(card().getAttribute('data-state')).toBe('idle')
    expect(onError).not.toHaveBeenCalled()
    expect(onUploadComplete).not.toHaveBeenCalled()
    expect(screen.getByTestId('migrator-status').textContent).toContain('cancelled')
  })

  it('lets the user reset after an error and choose another file', () => {
    const { pick, card } = setup()
    pick(mkFile('a.exe'))
    fireEvent.click(screen.getByRole('button', { name: 'Choose another file' }))
    expect(card().getAttribute('data-state')).toBe('idle')
    pick(mkFile('a.xml'))
    expect(FakeXHR.instances).toHaveLength(1)
  })

  it('aborts the request on unmount without callbacks', () => {
    const { pick, unmount, onError } = setup()
    pick(mkFile('a.xml'))
    unmount()
    expect(FakeXHR.instances[0].aborted).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('opens the picker with the button, Enter and Space', () => {
    const { input, area } = setup()
    const click = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Choose file' }))
    fireEvent.keyDown(area(), { key: 'Enter' })
    fireEvent.keyDown(area(), { key: ' ' })
    fireEvent.keyDown(area(), { key: 'a' })
    expect(click).toHaveBeenCalledTimes(3)
    expect(area().tabIndex).toBe(0)
  })

  it('blocks input and drop when disabled', () => {
    const { input, area, card, onError } = setup({ disabled: true })
    const click = vi.spyOn(input, 'click')
    expect(input.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Choose file' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(area(), { key: 'Enter' })
    fireEvent.dragEnter(area())
    fireEvent.drop(area(), { dataTransfer: { files: [mkFile('a.xml')] } })
    expect(click).not.toHaveBeenCalled()
    expect(card().getAttribute('data-drag-active')).toBe('false')
    expect(card().getAttribute('data-disabled')).toBe('true')
    expect(FakeXHR.instances).toHaveLength(0)
    expect(onError).not.toHaveBeenCalled()
  })

  it('renders file names as text only', () => {
    const { pick } = setup()
    pick(mkFile('<img src=x onerror=alert(1)>.xml'))
    expect(document.querySelector('img')).toBeNull()
  })
})

describe('static boundaries', () => {
  const root = path.join(__dirname, '..')
  const src = fs.readFileSync(path.join(root, 'src/components/kibo/Dropzone.tsx'), 'utf8')

  it('Dropzone.tsx is admin-only', () => {
    expect(src.startsWith("'use client'")).toBe(true)
    const imports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    expect(imports.length).toBeGreaterThan(0)
    for (const spec of imports) {
      expect(spec).not.toMatch(/\(frontend\)|globals\.css|^@\/themes|^@payloadcms|^payload($|\/)|^@\/features\/migrator/)
    }
    expect(src).not.toMatch(/export\s+\*/)
    expect(src).not.toContain('dangerouslySetInnerHTML')
    expect(src).not.toMatch(/FormData/)
  })

  function walk(dir: string): string[] {
    if (!fs.existsSync(dir)) return []
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name)
      return e.isDirectory() ? walk(p) : /\.(tsx?|css|mjs|jsx?)$/.test(e.name) ? [p] : []
    })
  }

  it('no frontend, theme or ui file imports components/kibo', () => {
    const files = ['src/app/(frontend)', 'src/themes', 'src/components/ui'].flatMap((d) => walk(path.join(root, d)))
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.filter((f) => /components\/kibo/.test(fs.readFileSync(f, 'utf8')))
    expect(offenders).toEqual([])
  })
})
