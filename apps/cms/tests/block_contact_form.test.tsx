// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Stand-in for the M3 client barrel (V1-M3 task 3.3.4). Test-only.
vi.mock('@/features/forms/client', () => ({
  FormIsland: (props: { form: { id?: string }; submitEndpoint?: string; isPreview?: boolean }) => (
    <div data-testid="form-island" data-endpoint={props.submitEndpoint} data-preview={String(!!props.isPreview)}>
      {props.form.id}
    </div>
  ),
}));

import { ContactFormBlock, validateSubmitEndpointField } from '@/blocks/ContactForm';
import {
  ContactForm,
  isSafeSubmitEndpoint,
  normalizeContactFormEndpoint,
} from '@/components/blocks/ContactForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fill(container: HTMLElement) {
  fireEvent.change(container.querySelector('input[name="name"]')!, { target: { value: 'Ada' } });
  fireEvent.change(container.querySelector('input[name="email"]')!, { target: { value: 'ada@example.com' } });
  fireEvent.change(container.querySelector('textarea[name="message"]')!, { target: { value: 'Hello' } });
}

describe('ContactFormBlock schema', () => {
  it('uses slug contact-form with the expected defaults', () => {
    expect(ContactFormBlock.slug).toBe('contact-form');
    const byName = (n: string) => ContactFormBlock.fields.find((f) => 'name' in f && f.name === n);
    expect(byName('form')).toMatchObject({ type: 'relationship', relationTo: 'forms' });
    expect(byName('submitLabel')).toMatchObject({ defaultValue: 'Send Message' });
    expect(byName('submitEndpoint')).toMatchObject({ defaultValue: '/api/forms/submit' });
  });

  it('validates submitEndpoint as a relative /api/ path only', () => {
    expect(validateSubmitEndpointField('/api/forms/submit')).toBe(true);
    expect(validateSubmitEndpointField('')).toBe(true);
    for (const bad of ['https://evil.test/api/x', '//evil.test/api/x', '/other', '/api/../x', 'api/forms', '/api/\\x']) {
      expect(validateSubmitEndpointField(bad)).not.toBe(true);
      expect(isSafeSubmitEndpoint(bad)).toBe(false);
    }
  });
});

describe('endpoint helpers', () => {
  it('normalizes blank, legacy and unsafe endpoints', () => {
    expect(normalizeContactFormEndpoint()).toBe('/api/forms/submit');
    expect(normalizeContactFormEndpoint('/api/form-submissions')).toBe('/api/forms/submit');
    expect(normalizeContactFormEndpoint('https://evil.test/api/x')).toBe('/api/forms/submit');
    expect(normalizeContactFormEndpoint('/api/custom')).toBe('/api/custom');
  });
});

describe('ContactForm standalone presenter', () => {
  it('renders email input, hidden honeypot and Send Message button', () => {
    const { container } = render(<ContactForm />);
    expect(container.querySelector('input[type="email"][name="email"]')).not.toBeNull();
    const hp = container.querySelector('input[name="_hp_website"]') as HTMLInputElement;
    expect(hp.tabIndex).toBe(-1);
    expect(hp.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Send Message' })).toBeTruthy();
  });

  it('shows accessible errors on empty submit without submitting', () => {
    const onSubmit = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ContactForm onSubmit={onSubmit} />);
    fireEvent.submit(container.querySelector('form')!);
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    expect(container.querySelector('input[name="email"]')!.getAttribute('aria-invalid')).toBe('true');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('calls onSubmit and shows successMessage', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<ContactForm onSubmit={onSubmit} successMessage="Got it!" />);
    fill(container);
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(screen.getByText('Got it!')).toBeTruthy());
    expect(onSubmit).toHaveBeenCalledWith({ name: 'Ada', email: 'ada@example.com', message: 'Hello', _hp_website: '' });
  });

  it('posts to the normalized endpoint with fetch when no onSubmit is given', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ContactForm submitEndpoint="https://evil.test/x" successMessage="Sent" />);
    fill(container);
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(screen.getByText('Sent')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/forms/submit');
  });

  it('does not submit when the honeypot is filled', async () => {
    const onSubmit = vi.fn();
    const { container } = render(<ContactForm onSubmit={onSubmit} />);
    fill(container);
    fireEvent.change(container.querySelector('input[name="_hp_website"]')!, { target: { value: 'bot' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('blocks submission in preview mode', () => {
    const onSubmit = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ContactForm isPreview onSubmit={onSubmit} />);
    fill(container);
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  for (const variant of ['mist', 'dusk', 'veil']) {
    it(`renders the ${variant} variant`, () => {
      const { container } = render(<ContactForm variant={variant} heading="Contact" />);
      expect(container.querySelector('[data-block="contact-form"]')).not.toBeNull();
      expect(screen.getByText('Contact')).toBeTruthy();
    });
  }
});

describe('ContactForm with an attached form', () => {
  it('delegates to FormIsland with the normalized endpoint', () => {
    render(<ContactForm formDefinition={{ id: 'f1' }} submitEndpoint="/api/form-submissions" isPreview />);
    const island = screen.getByTestId('form-island');
    expect(island.getAttribute('data-endpoint')).toBe('/api/forms/submit');
    expect(island.getAttribute('data-preview')).toBe('true');
  });

  it('ignores an unresolved relationship id and renders the standalone form', () => {
    const { container } = render(<ContactForm form="abc123" />);
    expect(screen.queryByTestId('form-island')).toBeNull();
    expect(container.querySelector('form')).not.toBeNull();
  });
});
