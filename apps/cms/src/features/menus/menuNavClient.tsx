'use client';

import * as React from 'react';
import type { ResolvedMenuItem } from '@sartham/sdk/features/menus';
import { cn } from '@/lib/utils';

export interface MenuNavClientProps {
  items: readonly ResolvedMenuItem[];
  /** Stable id prefix. Defaults to a React-generated id so desktop and mobile trees never collide. */
  idPrefix?: string;
  className?: string;
}

const linkRel = (newTab: boolean) => (newTab ? 'noopener noreferrer' : undefined);

/**
 * Disclosure navigation. Parents get a `<button aria-expanded aria-controls>` toggle next to their link.
 * It is not an ARIA menu: no `role="menu"` and no `aria-haspopup`.
 */
export function MenuNavClient({ items, idPrefix, className }: MenuNavClientProps): React.ReactElement {
  const generated = React.useId();
  const prefix = idPrefix ?? `menu-${generated.replace(/:/g, '')}`;
  const [open, setOpen] = React.useState<ReadonlySet<string>>(() => new Set());
  const rootRef = React.useRef<HTMLUListElement>(null);

  const toggle = React.useCallback((id: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (open.size === 0) return;
    const onPointerDown = (event: Event) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) {
        setOpen(new Set());
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [open]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>, id: string, toggleId: string) => {
    if (event.key !== 'Escape' || !open.has(id)) return;
    event.stopPropagation();
    setOpen((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    document.getElementById(toggleId)?.focus();
  };

  const renderList = (list: readonly ResolvedMenuItem[], listId: string | undefined, hidden: boolean, depth: number) => (
    <ul
      id={listId}
      hidden={hidden || undefined}
      ref={depth === 1 ? rootRef : undefined}
      className={cn(depth === 1 ? 'flex flex-wrap items-center gap-4' : 'flex flex-col gap-1 pl-3', depth === 1 && className)}
    >
      {list.map((item) => {
        const key = `${prefix}-${item.id}`;
        const hasChildren = item.children.length > 0;
        const panelId = `${key}-panel`;
        const toggleId = `${key}-toggle`;
        const isOpen = open.has(key);
        return (
          <li
            key={key}
            className="relative"
            onKeyDown={hasChildren ? (event) => onKeyDown(event, key, toggleId) : undefined}
          >
            <a
              href={item.href}
              target={item.newTab ? '_blank' : undefined}
              rel={linkRel(item.newTab)}
              className="text-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {item.label}
            </a>
            {hasChildren ? (
              <>
                <button
                  type="button"
                  id={toggleId}
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  aria-label={`${item.label} submenu`}
                  onClick={() => toggle(key)}
                  className="ml-1 inline-flex size-6 items-center justify-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span aria-hidden="true">{isOpen ? '\u25B4' : '\u25BE'}</span>
                </button>
                {depth < 3 ? renderList(item.children, panelId, !isOpen, depth + 1) : null}
              </>
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  return renderList(items, undefined, false, 1);
}
