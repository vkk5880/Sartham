'use client';

import * as React from 'react';

import { AppIslandShell } from '@/components/islands/AppIslandShell';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface AuthIslandUser {
  id: string;
  name?: string | null;
  email?: string | null;
}

export interface AuthIslandProps {
  /** `undefined` means "look it up client-side"; `null` means signed out. */
  user?: AuthIslandUser | null;
  loginHref?: string;
  accountHref?: string;
  isEditorPreview?: boolean;
}

const DEFAULT_LOGIN_HREF = '/login';
const DEFAULT_ACCOUNT_HREF = '/account';

function initialsOf(user: AuthIslandUser): string {
  const source = (user.name ?? user.email ?? '').trim();
  return source ? source.charAt(0).toUpperCase() : '?';
}

function AuthIslandInner({
  user: userProp,
  loginHref = DEFAULT_LOGIN_HREF,
  accountHref = DEFAULT_ACCOUNT_HREF,
}: AuthIslandProps): React.ReactElement | null {
  const [user, setUser] = React.useState<AuthIslandUser | null | undefined>(userProp);

  const [seenUserProp, setSeenUserProp] = React.useState(userProp);
  if (seenUserProp !== userProp) {
    setSeenUserProp(userProp);
    setUser(userProp);
  }

  React.useEffect(() => {
    if (userProp !== undefined) return;
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/users/me', {
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!res.ok) {
          setUser(null);
          return;
        }
        const data = (await res.json()) as { user?: AuthIslandUser | null };
        setUser(data.user ?? null);
      } catch {
        if (!controller.signal.aborted) setUser(null);
      }
    })();
    return () => controller.abort();
  }, [userProp]);

  const signOut = React.useCallback(async () => {
    try {
      await fetch('/api/users/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // Ignore network failure; fall through to the signed-out UI state below.
    }
    setUser(null);
  }, []);

  if (user === undefined) {
    return <span data-auth-state="loading" aria-hidden="true" className="inline-block size-8" />;
  }

  if (user === null) {
    return (
      <a
        href={loginHref}
        className="text-primary text-sm font-medium underline-offset-4 hover:underline"
      >
        Sign In
      </a>
    );
  }

  const label = user.name ?? user.email ?? 'Account';
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Account menu for ${label}`}
        className="focus-visible:ring-ring rounded-full outline-none focus-visible:ring-2"
      >
        <Avatar>
          <AvatarFallback>{initialsOf(user)}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem render={<a href={accountHref} />}>Account</DropdownMenuItem>
        <DropdownMenuItem onClick={() => void signOut()}>Sign Out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AuthIsland(props: AuthIslandProps): React.ReactElement {
  return (
    <AppIslandShell
      islandId="auth"
      label="Account"
      isEditorPreview={props.isEditorPreview}
    >
      <AuthIslandInner {...props} />
    </AppIslandShell>
  );
}
