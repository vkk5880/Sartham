'use client';

import * as React from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';

export interface DockTarget {
  collection: string;
  id: string | number;
  slug: string;
  isDraft?: boolean;
}

export type DockTargetMetaProps = DockTarget;

export interface FrontendDockProviderProps {
  children?: React.ReactNode;
}

export interface AdminFrontendDockProps {
  initialIsDraft?: boolean;
  className?: string;
}

// ---------------------------------------------------------------------------
// Local pure URL builders. Same path templates as `@/lib/admin/editorLinks`, which this plane may not import.
// ---------------------------------------------------------------------------

function segment(value: string | number): string {
  const text = String(value).trim();
  if (text === '' || text === '.' || text === '..') return '';
  return encodeURIComponent(text);
}

export function buildAdminDocHref(collection: string, id: string | number): string {
  return `/admin/collections/${segment(collection)}/${segment(id)}`;
}

export function buildPuckEditorHref(collection: string, id: string | number): string {
  return `/admin/puck-editor/${segment(collection)}/${segment(id)}`;
}

export function buildInlineEditHref(collection: string, slug: string): string {
  return `/api/draft?collection=${encodeURIComponent(collection)}&slug=${encodeURIComponent(slug)}`;
}

// ---------------------------------------------------------------------------
// Target registry
// ---------------------------------------------------------------------------

interface DockContextValue {
  target: DockTarget | null;
  setTarget: (target: DockTarget | null) => void;
}

const DockContext = React.createContext<DockContextValue | null>(null);

export function FrontendDockProvider({ children }: FrontendDockProviderProps) {
  const [target, setTarget] = React.useState<DockTarget | null>(null);
  const value = React.useMemo(() => ({ target, setTarget }), [target]);
  return <DockContext.Provider value={value}>{children}</DockContext.Provider>;
}

/** Registers the active document for the dock and unregisters it on unmount. Renders nothing. */
export function DockTargetMeta({ collection, id, slug, isDraft }: DockTargetMetaProps): null {
  const ctx = React.useContext(DockContext);
  const setTarget = ctx?.setTarget;
  React.useEffect(() => {
    if (!setTarget) return undefined;
    setTarget({ collection, id, slug, ...(isDraft === undefined ? {} : { isDraft }) });
    return () => setTarget(null);
  }, [setTarget, collection, id, slug, isDraft]);
  return null;
}

// ---------------------------------------------------------------------------
// Dock
// ---------------------------------------------------------------------------

const LINK_CLASS = cn(
  buttonVariants({ variant: 'ghost', size: 'sm' }),
  'text-zinc-50 hover:bg-zinc-800 hover:text-white',
);
const BUTTON_CLASS = 'text-zinc-50 hover:bg-zinc-800 hover:text-white';

function DockInner({ initialIsDraft, className }: AdminFrontendDockProps) {
  const ctx = React.useContext(DockContext);
  const router = useRouter();
  const params = useSearchParams();
  const [suppressed, setSuppressed] = React.useState<boolean | null>(null);
  const [status, setStatus] = React.useState('');

  React.useEffect(() => {
    let framed = true;
    try {
      framed = window.self !== window.top;
    } catch {
      framed = true;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- iframe detection must run after hydration to keep SSR output stable
    setSuppressed(framed);
  }, []);

  if (suppressed !== false) return null;
  if (params.get('themePreview') === '1' || params.get('livePreview') === '1') return null;

  const target = ctx?.target ?? null;
  const isDraft = target?.isDraft ?? initialIsDraft ?? false;

  async function purge() {
    setStatus('Purging cache…');
    try {
      const res = await fetch('/api/admin/purge-cache', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      setStatus(res.ok ? 'Cache purged' : `Purge failed (${res.status})`);
    } catch {
      setStatus('Purge failed');
    }
  }

  async function exitPreview() {
    setStatus('Exiting preview…');
    try {
      const res = await fetch('/api/draft', { method: 'DELETE', credentials: 'same-origin' });
      if (!res.ok) {
        setStatus(`Exit failed (${res.status})`);
        return;
      }
      setStatus('Preview exited');
      router.refresh();
    } catch {
      setStatus('Exit failed');
    }
  }

  return (
    <div
      data-admin-frontend-dock="true"
      role="toolbar"
      aria-label="Admin preview dock"
      className={cn(
        'fixed bottom-4 left-1/2 z-[2147483000] flex max-w-[95vw] -translate-x-1/2 flex-wrap items-center gap-1 rounded-full border border-zinc-800 bg-zinc-950/95 px-3 py-1.5 text-zinc-50 shadow-lg backdrop-blur',
        className,
      )}
    >
      <Badge variant="outline" className="border-zinc-600 text-zinc-50" data-dock-state={isDraft ? 'draft' : 'live'}>
        {isDraft ? 'Draft Preview' : 'Live Preview'}
      </Badge>
      <Separator orientation="vertical" className="mx-1 h-5 bg-zinc-700" />
      {target ? (
        <a className={LINK_CLASS} href={buildAdminDocHref(target.collection, target.id)}>
          Edit in Admin
        </a>
      ) : null}
      {target?.collection === 'pages' ? (
        <a className={LINK_CLASS} href={buildPuckEditorHref(target.collection, target.id)}>
          Edit in Puck
        </a>
      ) : null}
      {target && (target.collection === 'posts' || target.collection === 'custom_entries') ? (
        <a className={LINK_CLASS} href={buildInlineEditHref(target.collection, target.slug)}>
          Inline Edit
        </a>
      ) : null}
      <a className={LINK_CLASS} href="/admin/custom/theme-customizer">
        Customize
      </a>
      <Separator orientation="vertical" className="mx-1 h-5 bg-zinc-700" />
      <Button type="button" variant="ghost" size="sm" className={BUTTON_CLASS} onClick={purge}>
        Purge Cache
      </Button>
      <Button type="button" variant="ghost" size="sm" className={BUTTON_CLASS} onClick={exitPreview}>
        Exit Preview
      </Button>
      <a className={LINK_CLASS} href="/admin">
        Dashboard
      </a>
      <span role="status" aria-live="polite" className="px-1 text-xs text-zinc-300">
        {status}
      </span>
    </div>
  );
}

export function AdminFrontendDock(props: AdminFrontendDockProps) {
  return (
    <React.Suspense fallback={null}>
      <DockInner {...props} />
    </React.Suspense>
  );
}
