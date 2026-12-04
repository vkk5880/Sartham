import { beforeEach, describe, expect, it, vi } from 'vitest'

const nav = vi.hoisted(() => ({ redirect: vi.fn(), permanentRedirect: vi.fn() }))
vi.mock('next/navigation', () => nav)

import type { Payload } from 'payload'
import { performConfiguredRedirectIfFound, resolveRedirect, sanitizeRedirectTarget } from './resolveRedirect'

function fakePayload(docs: unknown[] | Error) {
  const find = vi.fn(async () => {
    if (docs instanceof Error) throw docs
    return { docs }
  })
  return { payload: { find } as unknown as Payload, find }
}

describe('resolveRedirect', () => {
  beforeEach(() => vi.clearAllMocks())

  it('matches a 301 custom rule', async () => {
    const { payload, find } = fakePayload([{ from: '/old', to: { type: 'custom', url: '/new' }, type: '301' }])
    expect(await resolveRedirect('/old', payload)).toEqual({ to: '/new', statusCode: 301 })
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('matches a 302 rule and an absolute https target', async () => {
    const { payload } = fakePayload([{ to: { type: 'custom', url: 'https://example.com/x' }, type: '302' }])
    expect(await resolveRedirect('/a', payload)).toEqual({ to: 'https://example.com/x', statusCode: 302 })
  })

  it('resolves page and post references', async () => {
    const page = fakePayload([{ to: { type: 'reference', reference: { relationTo: 'pages', value: { slug: 'about' } } }, type: '301' }])
    expect((await resolveRedirect('/o', page.payload))?.to).toBe('/about')
    const post = fakePayload([{ to: { type: 'reference', reference: { relationTo: 'posts', value: { slug: 'hi' } } }, type: '301' }])
    expect((await resolveRedirect('/o', post.payload))?.to).toBe('/blog/hi')
  })

  it('returns null for a self-redirect and a trailing-slash self-redirect', async () => {
    const same = fakePayload([{ from: '/x', to: { type: 'custom', url: '/x' }, type: '301' }])
    expect(await resolveRedirect('/x', same.payload)).toBeNull()
    const slash = fakePayload([{ from: '/x', to: { type: 'custom', url: '/x/' }, type: '301' }])
    expect(await resolveRedirect('/x', slash.payload)).toBeNull()
    const ref = fakePayload([{ to: { type: 'reference', reference: { relationTo: 'pages', value: { slug: 'x' } } }, type: '301' }])
    expect(await resolveRedirect('/x', ref.payload)).toBeNull()
  })

  it('still redirects a normal rule to a different path', async () => {
    const { payload } = fakePayload([{ from: '/x', to: { type: 'custom', url: '/y' }, type: '301' }])
    expect(await resolveRedirect('/x', payload)).toEqual({ to: '/y', statusCode: 301 })
  })

  it('returns null when nothing matches', async () => {
    const { payload } = fakePayload([])
    expect(await resolveRedirect('/none', payload)).toBeNull()
  })

  it('returns null for an unusable path without querying', async () => {
    const { payload, find } = fakePayload([])
    expect(await resolveRedirect('/a/../b', payload)).toBeNull()
    expect(find).not.toHaveBeenCalled()
  })

  it.each(['//evil.com', 'javascript:alert(1)', 'data:text/html,x', '/\\evil.com', 'ftp://x.com/a', ''])(
    'rejects unsafe target %j',
    async (url) => {
      expect(sanitizeRedirectTarget(url)).toBeNull()
      const { payload } = fakePayload([{ to: { type: 'custom', url }, type: '301' }])
      expect(await resolveRedirect('/old', payload)).toBeNull()
    },
  )

  it('falls through when the lookup throws', async () => {
    const { payload } = fakePayload(new Error('db down'))
    expect(await resolveRedirect('/old', payload)).toBeNull()
    await expect(performConfiguredRedirectIfFound('/old', payload)).resolves.toBeUndefined()
    expect(nav.redirect).not.toHaveBeenCalled()
    expect(nav.permanentRedirect).not.toHaveBeenCalled()
  })
})

describe('performConfiguredRedirectIfFound', () => {
  beforeEach(() => vi.clearAllMocks())

  it('uses permanentRedirect for 301 and redirect for 302', async () => {
    await performConfiguredRedirectIfFound('/a', fakePayload([{ to: { type: 'custom', url: '/b' }, type: '301' }]).payload)
    expect(nav.permanentRedirect).toHaveBeenCalledWith('/b')
    await performConfiguredRedirectIfFound('/a', fakePayload([{ to: { type: 'custom', url: '/c' }, type: '302' }]).payload)
    expect(nav.redirect).toHaveBeenCalledWith('/c')
  })

  it('does nothing when no rule matches', async () => {
    await performConfiguredRedirectIfFound('/a', fakePayload([]).payload)
    expect(nav.redirect).not.toHaveBeenCalled()
    expect(nav.permanentRedirect).not.toHaveBeenCalled()
  })
})
