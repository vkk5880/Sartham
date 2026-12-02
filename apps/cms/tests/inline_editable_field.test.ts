// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { getEditableFieldProps } from '@/features/inline-editor/editableField'
import { InlineVisualProvider } from '@/features/inline-editor/InlineVisualProvider'

const base = { collection: 'posts', id: '1', field: 'title' }

describe('getEditableFieldProps', () => {
  it('returns {} when enabled is false or omitted', () => {
    expect(Object.keys(getEditableFieldProps({ ...base, enabled: false }))).toHaveLength(0)
    expect(Object.keys(getEditableFieldProps(base))).toHaveLength(0)
  })

  it('returns exact data-pve-* attributes when enabled', () => {
    expect(getEditableFieldProps({ ...base, enabled: true })).toEqual({
      'data-pve-scope': 'collection:posts;id:1',
      'data-pve-field': 'title',
    })
  })

  it('matches the installed @payload-inline-visual-editor/react 1.0.1 output', async () => {
    const { configurePayloadEditable, payloadEditable } = await import(
      '@payload-inline-visual-editor/react'
    )
    configurePayloadEditable({ enabled: true })
    const pkg = {
      ...payloadEditable.scope({ collection: 'posts', id: '1' }),
      ...payloadEditable('title'),
    }
    expect(getEditableFieldProps({ ...base, enabled: true })).toEqual(pkg)
    configurePayloadEditable({ enabled: false })
  })

  it('editableField.ts has no runtime imports', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/features/inline-editor/editableField.ts'),
      'utf8',
    )
    const imports = src.match(/^\s*(import|export)\s[^;]*\sfrom\s+['"][^'"]+['"]/gm) ?? []
    expect(imports).toHaveLength(0)
    expect(src).not.toMatch(/from\s+['"](next\/headers|payload|@payloadcms\/ui|@payload-inline-visual-editor\/react)['"]/)
    expect(src).not.toMatch(/require\(/)
  })
})

describe('InlineVisualProvider', () => {
  it('renders children cleanly when disabled', () => {
    const html = renderToStaticMarkup(
      createElement(InlineVisualProvider, { enabled: false }, createElement('h1', null, 'Static')),
    )
    expect(html).toBe('<h1>Static</h1>')
  })

  it('renders children when enabled', () => {
    const html = renderToStaticMarkup(
      createElement(InlineVisualProvider, { enabled: true }, createElement('h1', null, 'Editable')),
    )
    expect(html).toContain('<h1>Editable</h1>')
  })
})
