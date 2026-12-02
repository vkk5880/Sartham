// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THEME_COLOR_TOKEN_KEYS, type ThemeCustomSettingField, type ThemeTokensPayload } from '@sartham/sdk/themes'

const sendThemePreview = vi.hoisted(() => vi.fn())
vi.mock('@/components/theme-customizer/PreviewBridge', () => ({
  THEME_PREVIEW_MESSAGE_TYPE: 'CMS_THEME_PREVIEW_UPDATE',
  sendThemePreview,
}))

import {
  CustomSettingsControls,
  cloneSafeSettingsMap,
  isSafeCustomSettingKey,
} from '@/components/theme-customizer/CustomSettingsControls'
import { CustomizerShell, CUSTOMIZER_VIEWPORT_WIDTHS } from '@/components/theme-customizer/CustomizerShell'

function colors(l: number) {
  return Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, `oklch(${l} 0.1 250)`]))
}

const tokens = {
  activeThemeSlug: 'editorial-newsroom',
  presetId: 'newsroom-classic',
  lightTokens: colors(0.98),
  darkTokens: colors(0.2),
  radius: 0.625,
  typography: { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  layoutSettings: {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
} as unknown as ThemeTokensPayload

const schema = {
  tickerSpeed: { type: 'range', label: 'Ticker Speed', min: 10, max: 100, default: 40, cssVar: '--ticker-speed', unit: 's' },
  showBreaking: { type: 'boolean', label: 'Breaking Bar', default: true },
  accentNote: { type: 'text', label: 'Note', default: 'Live' },
} as unknown as Record<string, ThemeCustomSettingField>

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  sendThemePreview.mockClear()
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const lastPayload = () => sendThemePreview.mock.calls.at(-1)?.[2] as ThemeTokensPayload

function openSettingsTab() {
  fireEvent.click(screen.getByRole('tab', { name: 'Theme Settings' }))
}

describe('CustomizerShell', () => {
  it('renders the Theme Settings tab controls and previews edits without any fetch', () => {
    render(<CustomizerShell initialTokens={tokens} manifestCustomSettings={schema} />)
    openSettingsTab()
    expect(screen.getByText('Ticker Speed')).toBeTruthy()
    expect(screen.getByText('Breaking Bar')).toBeTruthy()
    expect(screen.getByText('Note')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Breaking' } })
    expect(lastPayload().customSettings).toMatchObject({ accentNote: 'Breaking' })

    fireEvent.click(screen.getByRole('switch', { name: 'Breaking Bar' }))
    expect(lastPayload().customSettings).toMatchObject({ accentNote: 'Breaking', showBreaking: false })

    const calls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/globals/theme-tokens'))
    expect(calls).toHaveLength(0)
  })

  it('omits the Theme Settings tab when the manifest has no custom settings', () => {
    render(<CustomizerShell initialTokens={tokens} />)
    expect(screen.queryByRole('tab', { name: 'Theme Settings' })).toBeNull()
  })

  it('resizes the iframe wrapper for the 375, 768 and 1280 px toggles', () => {
    render(<CustomizerShell initialTokens={tokens} />)
    const wrapper = screen.getByTestId('preview-frame-wrapper')
    expect(wrapper.style.width).toBe(`${CUSTOMIZER_VIEWPORT_WIDTHS.desktop}px`)
    fireEvent.click(screen.getByRole('button', { name: /Mobile/ }))
    expect(wrapper.style.width).toBe('375px')
    fireEvent.click(screen.getByRole('button', { name: /Tablet/ }))
    expect(wrapper.style.width).toBe('768px')
    fireEvent.click(screen.getByRole('button', { name: /Desktop/ }))
    expect(wrapper.style.width).toBe('1280px')
  })

  it('Reset Draft restores the initial state and re-sends the preview', () => {
    render(<CustomizerShell initialTokens={tokens} manifestCustomSettings={schema} />)
    openSettingsTab()
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Changed' } })
    expect(lastPayload().customSettings).toMatchObject({ accentNote: 'Changed' })
    sendThemePreview.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Reset Draft' }))
    expect(sendThemePreview).toHaveBeenCalled()
    expect(lastPayload()).toEqual(tokens)
  })

  it('Publish is the only call that persists, with POST and the full draft', async () => {
    render(<CustomizerShell initialTokens={tokens} manifestCustomSettings={schema} />)
    openSettingsTab()
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Saved' } })
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/globals/theme-tokens')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body)).customSettings).toMatchObject({ accentNote: 'Saved' })
  })
})

describe('CustomSettingsControls', () => {
  it('marks unsafe text invalid and does not fire onChange', () => {
    const onChange = vi.fn()
    render(<CustomSettingsControls schema={schema} values={{}} onChange={onChange} />)
    const input = screen.getByLabelText('Note')
    fireEvent.change(input, { target: { value: 'a;\u0000b' } })
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('refuses __proto__, constructor and prototype keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) expect(isSafeCustomSettingKey(key)).toBe(false)
    const polluted = JSON.parse('{"__proto__":1,"constructor":2,"prototype":3,"ok":4}')
    const clean = cloneSafeSettingsMap(polluted)
    expect(Object.keys(clean)).toEqual(['ok'])
    expect(({} as Record<string, unknown>).ok).toBeUndefined()

    const onChange = vi.fn()
    const evil = JSON.parse('{"__proto__":{"type":"text","label":"Evil","default":"x"}}')
    render(<CustomSettingsControls schema={evil} values={{}} onChange={onChange} />)
    expect(screen.queryByText('Evil')).toBeNull()
  })
})
