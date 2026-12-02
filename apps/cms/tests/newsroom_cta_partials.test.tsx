// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { NewsletterCallout } from '@/themes/editorial-newsroom/partials/NewsletterCallout'
import { PaywallCTA } from '@/themes/editorial-newsroom/partials/PaywallCTA'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('NewsletterCallout', () => {
  it('without actionHref is unavailable with no success message', () => {
    render(<NewsletterCallout />)
    expect((screen.getByLabelText(/email/i) as HTMLInputElement).disabled).toBe(true)
    const button = screen.getByRole('button', { name: 'Unavailable' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('Newsletter signup is currently unavailable.')
    expect(screen.queryByText(/thank|subscribed|success/i)).toBeNull()
  })

  it('fails closed for javascript: actionHref', () => {
    render(<NewsletterCallout actionHref="javascript:alert(1)" />)
    expect((screen.getByLabelText(/email/i) as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('currently unavailable')
  })

  it('announces an invalid email and does not post', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    render(<NewsletterCallout actionHref="/api/forms/submit" />)
    const input = screen.getByLabelText(/email/i) as HTMLInputElement
    expect(input.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'nope' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    const status = screen.getByRole('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toMatch(/valid email/i)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('posts JSON { email } for a valid email', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchSpy)
    render(<NewsletterCallout actionHref="/api/forms/submit" />)
    const input = screen.getByLabelText(/email/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'a@b.co' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('/api/forms/submit')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ email: 'a@b.co' })
  })
})

describe('PaywallCTA', () => {
  it('renders null when isPaid is false', () => {
    const { container } = render(<PaywallCTA isPaid={false} />)
    expect(container.innerHTML).toBe('')
  })

  it('shows badge and disabled controls without hrefs, no default links', () => {
    const { container } = render(<PaywallCTA articleTitle="Deep Investigation" />)
    expect(screen.getByText('Subscriber Exclusive')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Subscriptions unavailable' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Sign in unavailable' }) as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelectorAll('a').length).toBe(0)
    expect(container.innerHTML).not.toContain('/subscribe')
    expect(container.innerHTML).not.toContain('/login')
  })

  it('renders anchors only for safe URLs', () => {
    const { container } = render(<PaywallCTA subscribeHref="/plans" signInHref="https://example.com/in" />)
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['/plans', 'https://example.com/in'])
  })

  it('rejects mailto:, #fragment and javascript:', () => {
    const { container } = render(<PaywallCTA subscribeHref="mailto:a@b.co" signInHref="#top" />)
    expect(container.querySelectorAll('a').length).toBe(0)
    cleanup()
    const r = render(<PaywallCTA subscribeHref="javascript:alert(1)" signInHref="//evil.com" />)
    expect(r.container.querySelectorAll('a').length).toBe(0)
    expect(screen.getByRole('status')).toBeTruthy()
  })
})
