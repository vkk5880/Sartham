// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormIsland, HONEYPOT_FIELD_NAMES, HONEYPOT_VISUALLY_HIDDEN_STYLE } from '@/features/forms/client';
import { isSafeFormSubmitEndpoint, resolveSafeClientRedirectUrl } from '@/features/forms/formComponent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const form = {
  id: 'f1',
  title: 'Contact us',
  submitButtonLabel: 'Send it',
  confirmation: { type: 'message', message: 'Thanks, we got it.' },
  fields: [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'age', label: 'Age', type: 'number' },
    { name: 'note', label: 'Note', type: 'textarea' },
    { name: 'plan', label: 'Plan', type: 'select', options: [{ label: 'Free', value: 'free' }, { label: 'Pro', value: 'pro' }] },
    { name: 'topics', label: 'Topics', type: 'multiselect', options: [{ label: 'News', value: 'news' }, { label: 'Tips', value: 'tips' }] },
    { name: 'agree', label: 'I agree', type: 'checkbox' },
  ],
};

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const fill = () => {
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Ada' } });
  fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'ada@example.com' } });
};
const submit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
  });
};
const sentBody = (call = 0) => JSON.parse(fetchMock.mock.calls[call][1].body as string);

describe('FormIsland rendering', () => {
  it('renders all 7 field types with labels and the hidden honeypot', () => {
    const { container } = render(<FormIsland form={form} />);
    for (const label of ['Name', 'Email', 'Age', 'Note']) expect(screen.getByLabelText(new RegExp(`^${label}`))).toBeTruthy();
    expect(screen.getByText('Plan')).toBeTruthy();
    expect(screen.getByText('Topics')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'News' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: /I agree/ })).toBeTruthy();
    const trap = container.querySelector(`input[name="${HONEYPOT_FIELD_NAMES[0]}"]`) as HTMLInputElement;
    expect(trap.tabIndex).toBe(-1);
    expect(trap.getAttribute('autocomplete')).toBe('off');
    expect(trap.parentElement?.getAttribute('aria-hidden')).toBe('true');
    expect(HONEYPOT_VISUALLY_HIDDEN_STYLE.position).toBe('absolute');
    expect(screen.getByText('Contact us')).toBeTruthy();
  });

  it('hides the title on request and accepts a raw Payload document', () => {
    render(<FormIsland hideTitle form={{ id: 3, title: 'Raw', fields: [{ blockType: 'text', name: 'a', label: 'A' }], confirmationType: 'message', emails: [{ emailTo: 'secret@example.com' }] }} />);
    expect(screen.queryByText('Raw')).toBeNull();
    expect(screen.getByLabelText('A')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('secret@example.com');
  });
});

describe('validation', () => {
  it('shows an aria-live summary, aria-invalid, focuses the first invalid field and makes no request', async () => {
    render(<FormIsland form={form} />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'nope' } });
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    const summary = screen.getByTestId('form-status');
    expect(summary.getAttribute('aria-live')).toBe('polite');
    expect(summary.textContent).toMatch(/fix/i);
    const name = screen.getByLabelText(/^Name/);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText(/^Email/).getAttribute('aria-invalid')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(name));
  });
});

describe('request ids and statuses', () => {
  it('reuses the request id after a network error or 503 and replaces it after an edit or a 200', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(reply(503, { retryable: true })).mockResolvedValueOnce(reply(200, { success: true }));
    render(<FormIsland form={form} />);
    fill();
    await submit();
    await submit();
    expect(sentBody(0).requestId).toBe(sentBody(1).requestId);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Ada L' } });
    await submit();
    expect(sentBody(2).requestId).not.toBe(sentBody(0).requestId);
    expect(sentBody(2).formId).toBe('f1');
  });

  it.each([
    [403, /blocked/i],
    [409, /conflicts/i],
    [413, /too large/i],
    [429, /too many/i],
    [503, /busy/i],
  ])('status %i gives accessible feedback and focus on the summary', async (status, pattern) => {
    fetchMock.mockResolvedValueOnce(reply(status, {}));
    render(<FormIsland form={form} />);
    fill();
    await submit();
    expect(screen.getByTestId('form-status').textContent).toMatch(pattern);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('form-status')));
  });

  it('400 maps server errors onto fields and focuses the first one', async () => {
    fetchMock.mockResolvedValueOnce(reply(400, { errors: { email: 'Invalid email' } }));
    render(<FormIsland form={form} />);
    fill();
    await submit();
    expect(screen.getByText('Invalid email')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/^Email/)));
  });

  it('a timeout aborts the request and reports it', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))));
    render(<FormIsland form={form} timeoutMs={20} />);
    fill();
    await submit();
    await waitFor(() => expect(screen.getByTestId('form-status').textContent).toMatch(/timed out/i));
  });

  it('shows the confirmation on 200 and sends the honeypot value', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { success: true, submissionId: '9', message: 'All good' }));
    const onSuccess = vi.fn();
    render(<FormIsland form={form} onSuccess={onSuccess} />);
    fill();
    await submit();
    expect(screen.getByTestId('form-status').textContent).toBe('All good');
    expect(onSuccess).toHaveBeenCalledWith({ submissionId: '9' });
    expect(sentBody().data).toMatchObject({ name: 'Ada', email: 'ada@example.com', [HONEYPOT_FIELD_NAMES[0]]: '' });
  });

  it('disables the button while pending', async () => {
    let release!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => (release = r)));
    render(<FormIsland form={form} />);
    fill();
    await submit();
    expect((screen.getByRole('button', { name: /Sending/ }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release(reply(200, { success: true })));
  });
});

describe('redirects and endpoints', () => {
  it('follows only safe same-origin redirects', async () => {
    const redirectForm = { ...form, confirmation: { type: 'redirect', redirectUrl: '/thank-you' } };
    fetchMock.mockResolvedValueOnce(reply(200, { success: true, redirectUrl: '/thank-you' }));
    const onNavigate = vi.fn();
    render(<FormIsland form={redirectForm} onNavigate={onNavigate} />);
    fill();
    await submit();
    expect(onNavigate).toHaveBeenCalledWith('/thank-you');
    for (const bad of ['//evil.com', 'https://evil.com/steal', '/\\evil.com', 'javascript:alert(1)', 'data:text/html,x', '/a\u0000b']) {
      expect(resolveSafeClientRedirectUrl(bad, 'https://acme.test'), bad).toBeNull();
    }
    expect(resolveSafeClientRedirectUrl('/ok?x=1#y', 'https://acme.test')).toBe('/ok?x=1#y');
    expect(resolveSafeClientRedirectUrl('https://acme.test/ok', 'https://acme.test')).toBe('/ok');
  });
  it('only relative /api endpoints are accepted', async () => {
    expect(isSafeFormSubmitEndpoint('/api/forms/submit')).toBe(true);
    for (const bad of ['https://evil.com/api/x', '//evil.com/api/x', '/api/../x', '/x', '/api/a b', '/api/\\x', '']) expect(isSafeFormSubmitEndpoint(bad), bad).toBe(false);
    fetchMock.mockResolvedValueOnce(reply(200, { success: true }));
    render(<FormIsland form={form} submitEndpoint="https://evil.com/steal" />);
    fill();
    await submit();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/forms/submit');
  });
  it('isPreview makes no request', async () => {
    render(<FormIsland form={form} isPreview />);
    fill();
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('form-status').textContent).toMatch(/preview/i);
  });
});

describe('static scan', () => {
  const root = path.resolve(__dirname, '../src/features/forms');
  const FORBIDDEN = /^(payload|@payloadcms\/.*|next\/headers|next\/cookies|@\/db(\/.*)?|node:.*|\.\/plugin|\.\/submissions|\.\/emailNotifier|\.\/csrf|\.\/index|react-hook-form|formik)$/;
  for (const file of ['client.ts', 'formComponent.tsx', 'honeypot.ts']) {
    it(`${file} imports nothing server-side`, () => {
      const src = readFileSync(path.join(root, file), 'utf8');
      for (const m of src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) expect(FORBIDDEN.test(m[1]), `${file}: ${m[1]}`).toBe(false);
    });
  }
  it('the server barrel never exports FormIsland', () => {
    expect(readFileSync(path.join(root, 'index.ts'), 'utf8')).not.toMatch(/FormIsland|formComponent/);
  });
  it('client barrel exports only the island, its props type and honeypot constants', () => {
    const src = readFileSync(path.join(root, 'client.ts'), 'utf8');
    expect(src).toMatch(/FormIsland/);
    expect(src).not.toMatch(/submissions|plugin|csrf|emailNotifier/);
  });
});
