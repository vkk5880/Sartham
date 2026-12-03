// @vitest-environment jsdom
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemberAuthForm } from '@/components/islands/MemberAuthForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn();
const assign = vi.fn();
const reply = (status: number) => new Response('{}', { status });

beforeEach(() => {
  fetchMock.mockReset();
  assign.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('location', { ...window.location, search: '?next=%2Fadmin', assign });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const fill = (email: string, password: string) => {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
};

describe('MemberAuthForm', () => {
  it('signs in through /api/users/login and never navigates to a blocked next path', async () => {
    fetchMock.mockResolvedValueOnce(reply(200));
    render(<MemberAuthForm />);
    fill('a@example.com', 'whatever-pass1');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign in' })));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/users/login');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
  });

  it('honors a safe next path', async () => {
    fetchMock.mockResolvedValueOnce(reply(200));
    render(<MemberAuthForm next="/blog/story" />);
    fill('a@example.com', 'whatever-pass1');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign in' })));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/blog/story'));
  });

  it('signs up through /api/paywalls/register, then signs in', async () => {
    fetchMock.mockResolvedValueOnce(reply(201)).mockResolvedValueOnce(reply(200));
    render(<MemberAuthForm initialMode="signup" />);
    fill('new@example.com', 'Sup3rSecretPass');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create account' })));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/paywalls/register');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ email: 'new@example.com', password: 'Sup3rSecretPass' });
    await waitFor(() => expect(fetchMock.mock.calls[1][0]).toBe('/api/users/login'));
  });

  it('validates locally and reports a failed login without leaking detail', async () => {
    render(<MemberAuthForm initialMode="signup" />);
    fill('bad', 'x');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create account' })));
    expect(screen.getByRole('alert').textContent).toMatch(/valid email/i);
    expect(fetchMock).not.toHaveBeenCalled();
    cleanup();
    fetchMock.mockResolvedValueOnce(reply(401));
    render(<MemberAuthForm />);
    fill('a@example.com', 'wrong-pass-1');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign in' })));
    expect(screen.getByRole('alert').textContent).toBe('Incorrect email or password.');
    expect(assign).not.toHaveBeenCalled();
  });

  it('has no link to the admin panel', () => {
    const { container } = render(<MemberAuthForm />);
    expect(container.innerHTML).not.toContain('/admin');
  });
});
