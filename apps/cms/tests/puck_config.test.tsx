// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { puckConfig } from '@/features/puck/puckConfig'
import {
  createCmsPuckAccess,
  createCmsPuckPlugin,
  getPuckAccessStatus,
} from '@/features/puck/plugin'

afterEach(cleanup)

const KEYS = [
  'Hero',
  'FeatureGrid',
  'FeatureSplit',
  'PricingTable',
  'StatsBand',
  'LogoCloud',
  'FAQAccordion',
  'ContactForm',
  'CollectionQuery',
]

describe('puckConfig', () => {
  it('registers the 9 universal blocks', () => {
    expect(Object.keys(puckConfig.components).sort()).toEqual([...KEYS].sort())
  })

  it.each(KEYS)('%s has mist|dusk|veil variants, valid defaults and renders', (key) => {
    const component = puckConfig.components[key] as unknown as {
      fields: Record<string, { options?: { value: unknown }[] }>
      defaultProps: Record<string, unknown>
      render: (props: Record<string, unknown>) => React.ReactElement
    }
    expect(component.fields.variant.options?.map((o) => o.value)).toEqual(['mist', 'dusk', 'veil'])
    expect(['mist', 'dusk', 'veil']).toContain(component.defaultProps.variant)
    expect(() => render(component.render({ ...component.defaultProps, id: `${key}-1` }))).not.toThrow()
  })
})

describe('createCmsPuckPlugin', () => {
  const req = (user: unknown) => ({ req: { user } }) as never

  it('returns a plugin function', () => {
    expect(typeof createCmsPuckPlugin({ editorStylesheets: ['/a.css'] })).toBe('function')
  })

  it('denies anonymous and member in every access callback', async () => {
    for (const access of Object.values(createCmsPuckAccess())) {
      expect(await access(req(null))).toBe(false)
      expect(await access(req({ roles: ['member'] }))).toBe(false)
      expect(await access(req({ roles: ['editor'] }))).toBe(true)
      expect(await access(req({ roles: ['superadmin'] }))).toBe(true)
    }
  })

  it('maps anonymous to 401 and member to 403', () => {
    expect(getPuckAccessStatus(null)).toBe(401)
    expect(getPuckAccessStatus({ roles: ['member'] })).toBe(403)
    expect(getPuckAccessStatus({ roles: ['editor'] })).toBeNull()
  })
})
