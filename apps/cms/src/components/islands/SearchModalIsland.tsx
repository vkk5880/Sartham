'use client';

import * as React from 'react';

import { AppIslandShell } from '@/components/islands/AppIslandShell';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

export interface SearchModalResult {
  id: string | number;
  title: string;
  slug: string;
}

export interface SearchModalIslandProps {
  /** Relative `/api/...` collection endpoint. Defaults to `/api/pages`. */
  searchEndpoint?: string;
  /** Same-origin path prefix for result links. Defaults to `''`. */
  resultBasePath?: string;
  placeholder?: string;
  isEditorPreview?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}

const DEFAULT_ENDPOINT = '/api/pages';
/** The native full-text endpoint takes `?q=` and `?limit=` instead of a Payload `where` query. */
const NATIVE_SEARCH_ENDPOINT = '/api/search';
const DEBOUNCE_MS = 250;
const MAX_QUERY_LENGTH = 100;
const RESULT_LIMIT = 10;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const SAFE_ENDPOINT_RE = /^\/api\/[A-Za-z0-9._~/-]+$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/;

/** True only for a relative same-origin `/api/...` path with no scheme, host, query, fragment or traversal. */
export function isSafeSearchEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200) return false;
  if (CONTROL_CHARS_RE.test(value) || value.startsWith('//') || value.includes('\\')) return false;
  if (!SAFE_ENDPOINT_RE.test(value)) return false;
  return value.split('/').every((seg) => seg !== '.' && seg !== '..');
}

/** Returns a normalized same-origin path prefix (no trailing slash), or `''` when the input is unsafe or empty. */
export function sanitizeResultBasePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().replace(/\/+$/, '');
  if (trimmed === '' || trimmed.length > 200) return '';
  if (CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\') || !trimmed.startsWith('/')) return '';
  const segments = trimmed.slice(1).split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg)) return '';
  }
  return trimmed;
}

/** Builds `${base}/${slug}`, or `null` when the slug is not a plain slug. */
export function buildSearchResultHref(resultBasePath: unknown, slug: unknown): string | null {
  if (typeof slug !== 'string' || !SAFE_SLUG_RE.test(slug)) return null;
  return `${sanitizeResultBasePath(resultBasePath)}/${encodeURIComponent(slug)}`;
}

function toResults(body: unknown): SearchModalResult[] {
  const docs = (body as { docs?: unknown } | null)?.docs;
  if (!Array.isArray(docs)) return [];
  const out: SearchModalResult[] = [];
  for (const doc of docs) {
    if (typeof doc !== 'object' || doc === null) continue;
    const d = doc as Record<string, unknown>;
    if (typeof d.slug !== 'string' || typeof d.title !== 'string') continue;
    if (typeof d.id !== 'string' && typeof d.id !== 'number') continue;
    out.push({ id: d.id, title: d.title, slug: d.slug });
  }
  return out;
}

function SearchModalInner({
  searchEndpoint,
  resultBasePath,
  placeholder = 'Search…',
  open: openProp,
  onOpenChange,
  hideTrigger,
}: SearchModalIslandProps): React.ReactElement {
  const endpoint = isSafeSearchEndpoint(searchEndpoint) ? searchEndpoint : DEFAULT_ENDPOINT;
  const basePath = sanitizeResultBasePath(resultBasePath);
  const controlled = openProp !== undefined;
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = controlled ? openProp : internalOpen;
  const [query, setQuery] = React.useState('');
  const [results, setResults] = React.useState<SearchModalResult[]>([]);
  const [status, setStatus] = React.useState<'idle' | 'loading' | 'error'>('idle');

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (!controlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange],
  );

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  React.useEffect(() => {
    const term = query.trim().slice(0, MAX_QUERY_LENGTH);
    if (!open || term === '') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setStatus('loading');
      const url =
        endpoint === NATIVE_SEARCH_ENDPOINT
          ? `${endpoint}?q=${encodeURIComponent(term)}&limit=${RESULT_LIMIT}`
          : `${endpoint}?where[title][like]=${encodeURIComponent(term)}` +
            `&where[_status][equals]=published&limit=${RESULT_LIMIT}&depth=0`;
      fetch(url, { credentials: 'same-origin', signal: controller.signal })
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error('search failed'))))
        .then((body: unknown) => {
          setResults(toResults(body));
          setStatus('idle');
        })
        .catch((error: unknown) => {
          if ((error as { name?: string })?.name === 'AbortError') return;
          setResults([]);
          setStatus('error');
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, open, endpoint]);

  // Derived at render so a closed dialog or an empty query never shows stale results.
  const active = open && query.trim() !== '';
  const shownResults = active ? results : [];
  const shownStatus = active ? status : 'idle';

  return (
    <Dialog open={open} onOpenChange={(next) => setOpen(next)}>
      {hideTrigger ? null : (
        <DialogTrigger render={<Button variant="outline" aria-label="Open search" />}>
          Search
        </DialogTrigger>
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Search</DialogTitle>
          <DialogDescription>Find published pages by title.</DialogDescription>
        </DialogHeader>
        <Input
          type="search"
          aria-label="Search query"
          placeholder={placeholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          autoFocus
        />
        <div aria-live="polite">
          {shownStatus === 'loading' ? <p className="text-muted-foreground text-sm">Searching…</p> : null}
          {shownStatus === 'error' ? <p className="text-sm">Search is unavailable right now.</p> : null}
          {shownStatus === 'idle' && query.trim() !== '' && shownResults.length === 0 ? (
            <p className="text-muted-foreground text-sm">No results.</p>
          ) : null}
        </div>
        <ul className="flex flex-col gap-1">
          {shownResults.map((result) => {
            const href = buildSearchResultHref(basePath, result.slug);
            if (href === null) return null;
            return (
              <li key={result.id}>
                <a href={href} className="hover:bg-muted block rounded-md px-2 py-1 text-sm">
                  {result.title}
                </a>
              </li>
            );
          })}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

export function SearchModalIsland(props: SearchModalIslandProps): React.ReactElement {
  return (
    <AppIslandShell
      islandId="search-modal"
      label="Search"
      isEditorPreview={props.isEditorPreview}
    >
      <SearchModalInner {...props} />
    </AppIslandShell>
  );
}
