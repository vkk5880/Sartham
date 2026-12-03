'use client';

import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { isPlausibleEmail, isStrongMemberPassword, MIN_MEMBER_PASSWORD_LENGTH, sanitizeMemberNextPath } from './memberAuthUtils';

type Mode = 'signin' | 'signup';

export interface MemberAuthFormProps {
  initialMode?: Mode;
  /** Where to go after sign-in. Read from `?next=` in the browser when omitted. Always sanitized. */
  next?: string;
  className?: string;
}

/** Public member sign-in and sign-up. It never links to the admin panel. */
export function MemberAuthForm({ initialMode = 'signin', next, className }: MemberAuthFormProps): React.ReactElement {
  const uid = React.useId().replace(/:/g, '');
  const [mode, setMode] = React.useState<Mode>(initialMode);
  const [error, setError] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const statusRef = React.useRef<HTMLParagraphElement>(null);

  const destination = () => {
    const fromQuery = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('next') : null;
    return sanitizeMemberNextPath(next ?? fromQuery, '/');
  };

  const fail = (message: string) => {
    setError(message);
    setTimeout(() => statusRef.current?.focus(), 0);
  };

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const name = String(data.get('name') ?? '').trim();
    if (!isPlausibleEmail(email)) return fail('Enter a valid email address.');
    if (mode === 'signup' && !isStrongMemberPassword(password)) {
      return fail(`Use at least ${MIN_MEMBER_PASSWORD_LENGTH} characters with a letter and a number.`);
    }
    if (mode === 'signin' && password === '') return fail('Enter your password.');

    setPending(true);
    setError('');
    try {
      if (mode === 'signup') {
        const created = await fetch('/api/paywalls/register', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, ...(name ? { name } : {}) }),
        });
        if (created.status === 409) return fail('We could not create an account with those details.');
        if (created.status === 429) return fail('Too many attempts. Please wait a moment.');
        if (created.status !== 201) return fail('Sign-up failed. Please check your details and try again.');
      }
      const login = await fetch('/api/users/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      if (login.status !== 200) return fail('Incorrect email or password.');
      window.location.assign(destination());
    } catch {
      fail('Network error. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className={className} data-slot="member-auth">
      <CardHeader>
        <CardTitle>{mode === 'signin' ? 'Sign in' : 'Create your account'}</CardTitle>
        <CardDescription>{mode === 'signin' ? 'Welcome back.' : 'Join to read member stories.'}</CardDescription>
      </CardHeader>
      <CardContent>
        <p ref={statusRef} tabIndex={-1} role="alert" aria-live="polite" className="mb-3 min-h-5 text-sm text-destructive outline-none">
          {error}
        </p>
        <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
          {mode === 'signup' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${uid}-name`} className="text-sm font-medium">
                Name
              </label>
              <Input id={`${uid}-name`} name="name" autoComplete="name" maxLength={120} />
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${uid}-email`} className="text-sm font-medium">
              Email
            </label>
            <Input id={`${uid}-email`} name="email" type="email" autoComplete="email" required />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${uid}-password`} className="text-sm font-medium">
              Password
            </label>
            <Input id={`${uid}-password`} name="password" type="password" autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} required />
          </div>
          <Button type="submit" disabled={pending}>
            {pending ? 'Please wait...' : mode === 'signin' ? 'Sign in' : 'Create account'}
          </Button>
          <Button type="button" variant="link" onClick={() => setMode(mode === 'signin' ? 'signup' : 'signin')}>
            {mode === 'signin' ? 'Need an account? Sign up' : 'Have an account? Sign in'}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
