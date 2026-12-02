'use client';

import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';

const DEFAULT_LOGIN = '/login';
// eslint-disable-next-line no-control-regex
const BAD = /[\u0000-\u001f\u007f\\]/;

/** A single-slash relative path. `/admin` targets, `//host`, backslashes and schemes fall back to `/login`. */
export function resolveSafeLoginHref(href: unknown): string {
  if (typeof href !== 'string') return DEFAULT_LOGIN;
  const value = href.trim();
  if (value === '' || BAD.test(value) || !value.startsWith('/') || value.startsWith('//')) return DEFAULT_LOGIN;
  if (/^\/admin(\/|\?|#|$)/i.test(value)) return DEFAULT_LOGIN;
  return value;
}

export interface PaywallTier {
  id?: string | number;
  name?: string;
  description?: string | null;
  amount?: number;
  currency?: string;
  interval?: string;
  features?: unknown;
}

export interface PaywallBarrierIslandProps {
  articleSlug: string;
  articleTitle?: string;
  tiers?: readonly PaywallTier[];
  loginHref?: string;
  isPreview?: boolean;
  renderUnlockedContent?: (content: unknown) => React.ReactNode;
  className?: string;
}

type View = 'loading' | 'unlocked' | 'unauthenticated' | 'forbidden' | 'error';

function plainText(node: unknown, depth = 0): string {
  if (depth > 12 || node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map((n) => plainText(n, depth + 1)).join('\n');
  if (typeof node !== 'object') return '';
  const rec = node as Record<string, unknown>;
  if (typeof rec.text === 'string') return rec.text;
  if (rec.root) return plainText((rec.root as Record<string, unknown>).children, depth + 1);
  return Array.isArray(rec.children) ? rec.children.map((n) => plainText(n, depth + 1)).join(rec.type === 'paragraph' ? '' : '\n') : '';
}

const money = (tier: PaywallTier): string | null =>
  typeof tier.amount === 'number' && Number.isFinite(tier.amount)
    ? `${(tier.amount / 100).toFixed(2)} ${String(tier.currency ?? 'USD').toUpperCase()}${tier.interval && tier.interval !== 'one_time' ? ` / ${tier.interval}` : ''}`
    : null;

const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
};

export function PaywallBarrierIsland({
  articleSlug,
  articleTitle,
  tiers = [],
  loginHref,
  isPreview = false,
  renderUnlockedContent,
  className,
}: PaywallBarrierIslandProps): React.ReactElement {
  const [view, setView] = React.useState<View>(isPreview ? 'forbidden' : 'loading');
  const [content, setContent] = React.useState<unknown>(null);
  const [message, setMessage] = React.useState('');
  const login = resolveSafeLoginHref(loginHref);

  React.useEffect(() => {
    if (isPreview) return;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetch(`/api/paywalls/content?slug=${encodeURIComponent(articleSlug)}`, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (response.status === 200) {
          const body = (await response.json()) as { content?: unknown };
          setContent(body.content ?? null);
          setView('unlocked');
        } else if (response.status === 401) setView('unauthenticated');
        else if (response.status === 403) setView('forbidden');
        else setView('error');
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) setView('error');
      }
    })();
    return () => controller.abort();
  }, [articleSlug, isPreview]);

  const go = async (path: string, tier?: PaywallTier) => {
    if (isPreview) return;
    setMessage('');
    try {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(path.endsWith('checkout') ? { tierId: tier?.id } : {}),
      });
      const body = (await response.json().catch(() => ({}))) as { url?: unknown; portal?: unknown };
      if (response.status === 200 && isHttpUrl(body.url)) {
        window.location.assign(body.url);
      } else if (response.status === 409) {
        setMessage('You already have a subscription. Use Manage Billing.');
      } else if (response.status === 401) {
        setView('unauthenticated');
      } else {
        setMessage('That did not work. Please try again later.');
      }
    } catch {
      setMessage('Network error. Please try again.');
    }
  };

  if (view === 'unlocked') {
    return (
      <div className={className} data-paywall-content data-state="unlocked">
        {renderUnlockedContent ? (
          renderUnlockedContent(content)
        ) : (
          plainText(content)
            .split(/\n+/)
            .filter(Boolean)
            .map((line, i) => <p key={i}>{line}</p>)
        )}
      </div>
    );
  }

  const showTiers = view === 'unauthenticated' || view === 'forbidden';
  return (
    <Card data-slot="paywall-barrier" data-state={view} className={cn('bg-card text-card-foreground border-border', className)}>
      <CardHeader>
        <Badge className="w-fit">Subscriber Exclusive</Badge>
        <CardTitle>{articleTitle ? `Continue reading \u201C${articleTitle}\u201D` : 'Continue reading'}</CardTitle>
        <CardDescription>
          {view === 'loading' ? 'Checking your access...' : view === 'error' ? 'We could not check your access right now.' : 'This story is available to subscribers.'}
        </CardDescription>
      </CardHeader>
      {showTiers ? (
        <CardContent className="flex flex-col gap-4">
          {tiers.map((tier, index) => (
            <div key={String(tier.id ?? index)} className="flex flex-col gap-1 rounded-md border border-border p-3" data-tier>
              <p className="font-medium">{tier.name}</p>
              {money(tier) ? <p className="text-sm text-muted-foreground">{money(tier)}</p> : null}
              {tier.description ? <p className="text-sm">{tier.description}</p> : null}
              {view === 'forbidden' ? (
                <Button type="button" disabled={isPreview} onClick={() => go('/api/paywalls/checkout', tier)}>
                  Subscribe
                </Button>
              ) : null}
            </div>
          ))}
          <Separator />
          <p role="status" className="text-sm" aria-live="polite">
            {message}
          </p>
        </CardContent>
      ) : null}
      <CardFooter className="flex flex-wrap gap-3">
        {view === 'unauthenticated' ? (
          <a href={login} className="inline-flex h-9 items-center rounded-md border border-border px-4 text-sm font-medium">
            Sign in
          </a>
        ) : null}
        {view === 'forbidden' ? (
          <Button type="button" variant="outline" disabled={isPreview} onClick={() => go('/api/paywalls/portal')}>
            Manage Billing
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  );
}

export const PaywallCTA = PaywallBarrierIsland;
